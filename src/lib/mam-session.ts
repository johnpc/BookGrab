import { getMamSeedboxUrl } from "./env";
import { getMamToken, persistMamToken } from "./mam-token";
import { recordMamSession, timedFetch } from "./metrics";

export interface KeepaliveResult {
  success: boolean;
  message: string;
  rotated: boolean;
  hint?: string;
  /** Public IP MAM saw the request come from, when it reports one. */
  ip?: string;
}

export interface KeepaliveRecord {
  at: string;
  success: boolean;
  message: string;
}

interface SeedboxResponse {
  Success?: boolean;
  msg?: string;
  ip?: string;
  ASN?: number;
}

/**
 * Turn MAM's terse failure into something a user can act on. MAM's messages
 * are not documented; these are the ones seen in production.
 */
export const explainSeedboxFailure = (
  text: string,
  ip?: string,
): string | undefined => {
  const seenFrom = ip ? ` MAM saw this request come from ${ip}.` : "";
  if (/incorrect session type/i.test(text)) {
    return "Session is not a dynamic seedbox type. Recreate it in MAM security preferences with 'allow session to set dynamic seedbox IP' enabled.";
  }
  if (/ip mismatch/i.test(text)) {
    return `The session is locked to a different IP, so the server's address has changed.${seenFrom} Create a new ASN-locked session on MAM (Preferences → Security, 'allow dynamic seedbox' = Yes) and update the server token.`;
  }
  if (/asn mismatch/i.test(text)) {
    return `The session is locked to a different provider (ASN).${seenFrom} Add this ASN to the session on MAM ('manage session') or create a new one.`;
  }
  if (/invalid session/i.test(text)) {
    return `MAM no longer recognises this session; it was probably deleted or expired.${seenFrom} Create a new session on MAM and update the token.`;
  }
  return undefined;
};

/** Last server-side keepalive outcome, exposed via /api/status. */
let lastKeepalive: KeepaliveRecord | null = null;
export const getLastKeepalive = (): KeepaliveRecord | null => lastKeepalive;

/**
 * MAM returns the refreshed cookie in Set-Cookie on every call, even when the
 * IP is unchanged ("No change"). Dropping it is what lets the stored token go
 * stale, so we always capture and persist it.
 */
const extractRotatedToken = (response: Response): string | undefined => {
  const cookies = response.headers.getSetCookie();
  for (const cookie of cookies) {
    const match = cookie.match(/(?:^|;\s*)mam_id=([^;]+)/);
    if (match?.[1]) return match[1];
  }
  return undefined;
};

export const refreshMamSession = async (
  overrideToken?: string,
): Promise<KeepaliveResult> => {
  const token = overrideToken || getMamToken();
  if (!token) {
    return {
      success: false,
      message: "No MAM token configured",
      rotated: false,
    };
  }

  let response: Response;
  try {
    response = await timedFetch("mam", getMamSeedboxUrl(), {
      method: "GET",
      headers: {
        Cookie: `mam_id=${token}`,
        "User-Agent": "BookGrab/1.0",
      },
      cache: "no-store",
    });
  } catch (error) {
    // Unreachable MAM is a failed check of the server's session too.
    if (!overrideToken) recordMamSession(false);
    throw error;
  }

  const text = await response.text();
  let parsed: SeedboxResponse = {};
  try {
    parsed = JSON.parse(text) as SeedboxResponse;
  } catch {
    // MAM occasionally returns bare text; fall through to the text checks.
  }

  const message = parsed.msg ?? text.slice(0, 200);
  // "Completed" = re-bound to a new IP, "No change" = already correct.
  const success =
    parsed.Success === true || /completed|no change/i.test(text);

  const record = (result: KeepaliveResult): KeepaliveResult => {
    // Only the server's own token is tracked; a user-supplied override is
    // their session, not the server's.
    if (!overrideToken) {
      lastKeepalive = {
        at: new Date().toISOString(),
        success: result.success,
        message: result.message,
      };
      // bookgrab_mam_session_ok flips to 0 on IP mismatch / invalid session and back to 1 on success.
      recordMamSession(result.success);
    }
    return result;
  };

  if (!success) {
    const ip = typeof parsed.ip === "string" ? parsed.ip : undefined;
    return record({
      success: false,
      message,
      rotated: false,
      hint: explainSeedboxFailure(text, ip),
      ...(ip ? { ip } : {}),
    });
  }

  const rotatedToken = extractRotatedToken(response);
  // Never persist a rotation of a user-supplied token over the server's own.
  const rotated =
    !overrideToken &&
    rotatedToken !== undefined &&
    rotatedToken !== token &&
    persistMamToken(rotatedToken);

  return record({ success: true, message, rotated });
};
