import { getSabnzbdConfig } from "./env";
import { AppError } from "./api-error";
import { timedFetch } from "./metrics";

/**
 * SABnzbd JSON API. BookGrab downloads the NZB itself (through Prowlarr) and
 * hands the file to SABnzbd with `addfile`, so SABnzbd never needs to reach
 * Prowlarr and the Prowlarr API key never leaves this process.
 */

export interface SabAddResult {
  nzoId: string;
}

export type SabJobState = "queued" | "completed" | "failed" | "missing";

export interface SabJobStatus {
  nzoId: string;
  state: SabJobState;
  name: string;
  /** Completed only: the final folder as SABnzbd sees it. */
  storage?: string;
  failMessage?: string;
}

interface SabHistorySlot {
  nzo_id?: string;
  name?: string;
  status?: string;
  storage?: string;
  path?: string;
  fail_message?: string;
}

interface SabQueueSlot {
  nzo_id?: string;
  filename?: string;
  status?: string;
}

async function sabRequest(params: Record<string, string>, init: RequestInit = {}): Promise<unknown> {
  const config = getSabnzbdConfig();
  if (!config) throw new AppError("SABNZBD_UPSTREAM", "SABnzbd is not configured.", { status: 503 });
  const search = new URLSearchParams({ ...params, apikey: config.apiKey, output: "json" });
  let response: Response;
  try {
    response = await timedFetch("sabnzbd", `${config.url}/api?${search.toString()}`, {
      ...init,
      cache: "no-store",
      signal: init.signal ?? AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new AppError("SABNZBD_UPSTREAM", "Could not reach SABnzbd.", {
      cause: error,
      hint: "Check SABNZBD_URL and that SABnzbd is running.",
    });
  }
  if (!response.ok) {
    throw new AppError("SABNZBD_UPSTREAM", `SABnzbd returned ${response.status} ${response.statusText}`.trim());
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new AppError("SABNZBD_UPSTREAM", "SABnzbd returned an unreadable response.", { cause: error });
  }
  if (body && typeof body === "object" && "error" in body && typeof (body as { error: unknown }).error === "string") {
    const message = (body as { error: string }).error;
    throw new AppError("SABNZBD_UPSTREAM", `SABnzbd refused the request: ${message}`, {
      hint: /api key/i.test(message) ? "Check SABNZBD_API_KEY (SABnzbd → Config → General)." : undefined,
    });
  }
  return body;
}

/** Interpret an addfile/addurl response. Pure, so it is unit-testable. */
export function interpretSabAdd(body: unknown): SabAddResult {
  const b = (body ?? {}) as { status?: boolean; nzo_ids?: unknown; error?: string };
  const ids = Array.isArray(b.nzo_ids) ? b.nzo_ids.filter((x): x is string => typeof x === "string") : [];
  if (b.status === false || ids.length === 0) {
    throw new AppError("SABNZBD_UPSTREAM", `SABnzbd did not accept the NZB${b.error ? `: ${b.error}` : "."}`);
  }
  return { nzoId: ids[0] };
}

/** Send an NZB file to SABnzbd. Category defaults to SABNZBD_CATEGORY (`books`). */
export async function addNzb(filename: string, nzb: Buffer, jobName: string): Promise<SabAddResult> {
  const config = getSabnzbdConfig();
  if (!config) throw new AppError("SABNZBD_UPSTREAM", "SABnzbd is not configured.");
  const form = new FormData();
  form.append("name", new Blob([new Uint8Array(nzb)], { type: "application/x-nzb" }), filename);
  const body = await sabRequest(
    { mode: "addfile", cat: config.category, nzbname: jobName.slice(0, 200), priority: "0" },
    { method: "POST", body: form },
  );
  return interpretSabAdd(body);
}

/** Interpret queue + history answers for the given ids. Pure, so it is unit-testable. */
export function interpretSabStatus(
  nzoIds: string[],
  queue: SabQueueSlot[],
  history: SabHistorySlot[],
): SabJobStatus[] {
  return nzoIds.map((nzoId) => {
    const done = history.find((h) => h.nzo_id === nzoId);
    if (done) {
      const status = (done.status ?? "").toLowerCase();
      if (status === "completed") {
        return { nzoId, state: "completed", name: done.name ?? "", storage: done.storage || done.path || undefined };
      }
      if (status === "failed") {
        return { nzoId, state: "failed", name: done.name ?? "", failMessage: done.fail_message || "SABnzbd reported a failure" };
      }
      // Still post-processing (Extracting, Verifying, Moving, ...).
      return { nzoId, state: "queued", name: done.name ?? "" };
    }
    const queued = queue.find((q) => q.nzo_id === nzoId);
    if (queued) return { nzoId, state: "queued", name: queued.filename ?? "" };
    return { nzoId, state: "missing", name: "" };
  });
}

/** Where each job stands. Ids SABnzbd no longer knows report `missing`. */
export async function getJobStatus(nzoIds: string[]): Promise<SabJobStatus[]> {
  if (nzoIds.length === 0) return [];
  const ids = nzoIds.join(",");
  const [queueBody, historyBody] = await Promise.all([
    sabRequest({ mode: "queue", nzo_ids: ids, limit: "200" }),
    sabRequest({ mode: "history", nzo_ids: ids, limit: "200" }),
  ]);
  const queue = ((queueBody as { queue?: { slots?: SabQueueSlot[] } }).queue?.slots ?? []) as SabQueueSlot[];
  const history = ((historyBody as { history?: { slots?: SabHistorySlot[] } }).history?.slots ?? []) as SabHistorySlot[];
  return interpretSabStatus(nzoIds, queue, history);
}

/** Remove a finished job from history, deleting its files when asked. */
export async function deleteHistory(nzoId: string, deleteFiles: boolean): Promise<void> {
  await sabRequest({ mode: "history", name: "delete", value: nzoId, del_files: deleteFiles ? "1" : "0" });
}

export async function sabVersion(): Promise<string> {
  const body = (await sabRequest({ mode: "version" })) as { version?: string };
  return body.version ?? "unknown";
}
