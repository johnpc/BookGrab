import type { ApiError } from "@/types";

/**
 * Read a `/api/*` response without ever throwing on the body.
 *
 * Every BookGrab route answers JSON, but the browser does not always talk to
 * BookGrab: a proxy or tunnel in front of it (Cloudflare in production) can
 * answer with a plain-text error page such as "error code: 502". Calling
 * `response.json()` on that throws a SyntaxError whose message in Safari is
 * the unhelpful "The string did not match the expected pattern". This turns
 * any non-JSON body into a normal {@link ApiError} that says what happened.
 */
export async function readApiResponse<T>(response: Response): Promise<T | ApiError> {
  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    return {
      error: describeNonJsonResponse(response.status, text),
      code: "UNREACHABLE",
      hint: "The request did not reach BookGrab. Check that the server and its tunnel or proxy are running, then try again.",
    };
  }
}

/** Human-readable summary of a response that was not BookGrab JSON. */
export function describeNonJsonResponse(status: number, text: string): string {
  const snippet = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  const where = status === 502 || status === 503 || status === 504 ? "the proxy in front of BookGrab" : "the server";
  const detail = snippet ? ` (“${snippet}”)` : "";
  return `Unexpected HTTP ${status} response from ${where}${detail}.`;
}

/** True when the body is BookGrab's `{ error, code }` shape. */
export const isApiError = (data: unknown): data is ApiError =>
  typeof data === "object" && data !== null && "error" in data && typeof (data as ApiError).error === "string";
