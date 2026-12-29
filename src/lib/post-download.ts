import { cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { getOptionalEnvVariable, getSabnzbdConfig, getServerEnvVariables, isFinalizeM4bEnabled } from "./env";
import { deleteHistory, getJobStatus } from "./sabnzbd-api";
import { lookupBook, type BookMetadata } from "./hardcover";
import { assembleM4b, hasFfmpeg } from "./m4b/assemble";
import { safeName } from "./m4b/plan";
import { parsePathMap, toLocalPath } from "./copy-completed";
import { cleanReleaseName } from "./prowlarr-api";
import { recordDownloadCompleted, setQueueDepth } from "./metrics";
import type { BookCategory } from "@/types";

/**
 * What happens after SABnzbd finishes a BookGrab download.
 *
 *   audiobook → one tagged m4b in AUDIOBOOK_DESTINATION_PATH/<Author - Title>/
 *               (chapters, cover, Hardcover metadata), SABnzbd job deleted
 *   ebook     → files moved to EBOOK_DESTINATION_PATH/<job name>/
 *
 * Jobs persist in DOWNLOAD_QUEUE_FILE (route handlers and the instrumentation
 * poller do not share module state) and are polled until SABnzbd reports
 * Completed or Failed. A job that keeps failing to assemble is moved as-is
 * after MAX_ATTEMPTS so the download is never lost.
 */

const MAX_ATTEMPTS = 3;

export interface PendingDownload {
  nzoId: string;
  category: BookCategory;
  /** Best-known book identity for tagging and naming. */
  title: string;
  author?: string;
  releaseTitle?: string;
  /** Stable key for duplicate detection (the Prowlarr download link). */
  key: string;
  attempts: number;
  queuedAt: string;
}

interface DownloadQueue {
  pending: PendingDownload[];
  finalized: number;
  failed: number;
  lastError: string | null;
  /** Recently finished keys, so the same release is reported as a duplicate. */
  done: string[];
}

export interface DownloadsStatus {
  pending: number;
  finalized: number;
  failed: number;
  lastError: string | null;
}

const MAX_DONE = 500;

const queueFile = (): string =>
  getOptionalEnvVariable("DOWNLOAD_QUEUE_FILE") ?? join(tmpdir(), "bookgrab-download-queue.json");

const emptyQueue = (): DownloadQueue => ({ pending: [], finalized: 0, failed: 0, lastError: null, done: [] });

async function readQueue(): Promise<DownloadQueue> {
  let queue: DownloadQueue;
  try {
    const parsed = JSON.parse(await readFile(queueFile(), "utf-8")) as Partial<DownloadQueue>;
    queue = {
      pending: Array.isArray(parsed.pending) ? parsed.pending : [],
      finalized: parsed.finalized ?? 0,
      failed: parsed.failed ?? 0,
      lastError: parsed.lastError ?? null,
      done: Array.isArray(parsed.done) ? parsed.done : [],
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("Download queue unreadable, starting empty:", error);
    }
    queue = emptyQueue();
  }
  setQueueDepth("download", queue.pending.length);
  return queue;
}

const shared = globalThis as { __bookgrabDownloadLock?: Promise<unknown>; __bookgrabDownloadBusy?: boolean };

function updateQueue(change: (queue: DownloadQueue) => void): Promise<void> {
  const run = async () => {
    const queue = await readQueue();
    change(queue);
    const file = queueFile();
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, JSON.stringify(queue));
    await rename(tmp, file);
    setQueueDepth("download", queue.pending.length);
  };
  const next = (shared.__bookgrabDownloadLock ?? Promise.resolve()).catch(() => undefined).then(run);
  shared.__bookgrabDownloadLock = next;
  return next;
}

/** True when this release was already grabbed (queued or finished) through BookGrab. */
export async function isKnownDownload(key: string): Promise<boolean> {
  const queue = await readQueue();
  return queue.pending.some((p) => p.key === key) || queue.done.includes(key);
}

export async function enqueueDownload(item: Omit<PendingDownload, "attempts" | "queuedAt">): Promise<void> {
  await updateQueue((queue) => {
    if (!queue.pending.some((p) => p.nzoId === item.nzoId)) {
      queue.pending.push({ ...item, attempts: 0, queuedAt: new Date().toISOString() });
    }
  });
}

export async function getDownloadsStatus(): Promise<DownloadsStatus> {
  const queue = await readQueue();
  return { pending: queue.pending.length, finalized: queue.finalized, failed: queue.failed, lastError: queue.lastError };
}

export const isPostDownloadEnabled = (): boolean => Boolean(getSabnzbdConfig());

/** Whether finished audiobooks will be assembled (configured on, ffmpeg present). Cached per process. */
let finalizeAvailable: Promise<boolean> | undefined;
export const canFinalizeM4b = (): Promise<boolean> => {
  if (!isFinalizeM4bEnabled()) return Promise.resolve(false);
  finalizeAvailable ??= hasFfmpeg();
  return finalizeAvailable;
};

// ---------------------------------------------------------------------------
// Processing
// ---------------------------------------------------------------------------

const localStoragePath = (storage: string): string =>
  toLocalPath(storage, parsePathMap(process.env.SABNZBD_PATH_MAP));

/** Destination dirs are Transmission's paths; BookGrab writes to them through TRANSMISSION_PATH_MAP. */
const localDestination = (category: BookCategory): string => {
  const { AUDIOBOOK_DESTINATION_PATH, EBOOK_DESTINATION_PATH } = getServerEnvVariables();
  const remote = category === "audiobook" ? AUDIOBOOK_DESTINATION_PATH : EBOOK_DESTINATION_PATH;
  return toLocalPath(remote, parsePathMap(process.env.TRANSMISSION_PATH_MAP));
};

/** Hardcover lookup from the release name first, then the parsed title/author. */
async function findMetadata(item: PendingDownload): Promise<BookMetadata | undefined> {
  const queries = [item.releaseTitle ? cleanReleaseName(item.releaseTitle) : "", [item.title, item.author].filter(Boolean).join(" ")]
    .map((q) => q.trim())
    .filter((q, i, all) => q && all.indexOf(q) === i);
  for (const query of queries) {
    try {
      const meta = await lookupBook(query, item.author);
      if (meta) return meta;
    } catch (error) {
      console.warn(`Downloads: Hardcover lookup failed for "${query}":`, (error as Error).message);
    }
  }
  return undefined;
}

async function moveAsIs(source: string, destinationRoot: string, name: string): Promise<string> {
  await mkdir(destinationRoot, { recursive: true });
  let target = join(destinationRoot, safeName(name));
  for (let i = 2; i < 100; i++) {
    try {
      await stat(target);
      target = join(destinationRoot, `${safeName(name)} (${i})`);
    } catch {
      break;
    }
  }
  try {
    await rename(source, target);
  } catch {
    // Different filesystems: copy then delete.
    await cp(source, target, { recursive: true, force: false, errorOnExist: false });
    await rm(source, { recursive: true, force: true });
  }
  return target;
}

/**
 * SABnzbd's `storage` is the job folder for multi-file jobs but the file
 * itself for single-file jobs. Work on the job folder either way, unless the
 * file sits directly in the category folder (SABnzbd "no job folders" mode).
 */
export async function resolveJobDir(storage: string, category: string): Promise<{ jobDir: string; jobName: string }> {
  const source = localStoragePath(storage);
  const info = await stat(source); // throws when the path map is wrong
  if (info.isDirectory()) return { jobDir: source, jobName: basename(storage) };
  const parent = dirname(source);
  if (basename(parent).toLowerCase() === category.toLowerCase()) {
    return { jobDir: source, jobName: basename(storage).replace(/\.[^.]+$/, "") };
  }
  return { jobDir: parent, jobName: basename(parent) };
}

async function finishOne(item: PendingDownload, storage: string): Promise<string> {
  const sabCategory = getSabnzbdConfig()?.category ?? "books";
  const { jobDir, jobName } = await resolveJobDir(storage, sabCategory);

  if (item.category === "audiobook" && (await canFinalizeM4b())) {
    const meta = await findMetadata(item);
    const result = await assembleM4b({
      sourceDir: jobDir,
      destinationDir: localDestination("audiobook"),
      meta,
      fallback: { title: item.title, author: item.author },
    });
    console.log(
      `Downloads: assembled "${basename(result.output)}" (${result.plan.strategy}, ${result.plan.chapters.length} chapters, metadata from ${result.metadataSource})`,
    );
    await rm(jobDir, { recursive: true, force: true });
    return result.output;
  }

  const target = await moveAsIs(jobDir, localDestination(item.category), jobName);
  console.log(`Downloads: moved "${jobName}" to ${target}`);
  return target;
}

/** One polling pass: finish every queued SABnzbd job that has completed. */
export async function processDownloadQueue(): Promise<void> {
  if (shared.__bookgrabDownloadBusy) return;
  shared.__bookgrabDownloadBusy = true;
  try {
    const { pending } = await readQueue();
    if (pending.length === 0) return;

    const statuses = new Map((await getJobStatus(pending.map((p) => p.nzoId))).map((s) => [s.nzoId, s]));
    const finished = new Set<string>();
    const dropped = new Set<string>();
    const retried = new Map<string, number>();
    let lastError: string | null = null;

    for (const item of pending) {
      const status = statuses.get(item.nzoId);
      if (!status || status.state === "missing") {
        console.error(`Downloads: SABnzbd no longer knows job ${item.nzoId} ("${item.title}"), dropping it`);
        lastError = `SABnzbd lost "${item.title}"`;
        dropped.add(item.nzoId);
        continue;
      }
      if (status.state === "failed") {
        console.error(`Downloads: SABnzbd failed "${item.title}": ${status.failMessage}`);
        lastError = `"${item.title}": ${status.failMessage}`;
        dropped.add(item.nzoId);
        continue;
      }
      if (status.state !== "completed" || !status.storage) continue;

      try {
        await finishOne(item, status.storage);
        finished.add(item.nzoId);
        recordDownloadCompleted("usenet", item.category);
        await deleteHistory(item.nzoId, false).catch((error) =>
          console.warn(`Downloads: could not remove ${item.nzoId} from SABnzbd history:`, (error as Error).message),
        );
      } catch (error) {
        const attempts = item.attempts + 1;
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Downloads: "${item.title}" failed (attempt ${attempts}/${MAX_ATTEMPTS}): ${message}`);
        lastError = `"${item.title}": ${message}`;
        if (attempts >= MAX_ATTEMPTS) {
          // Last resort: keep the files where the user can find them.
          try {
            const { jobDir, jobName } = await resolveJobDir(status.storage, getSabnzbdConfig()?.category ?? "books");
            const target = await moveAsIs(jobDir, localDestination(item.category), jobName);
            console.error(`Downloads: gave up assembling "${item.title}", moved the raw files to ${target}`);
          } catch (moveError) {
            console.error(`Downloads: could not even move "${item.title}":`, moveError);
          }
          dropped.add(item.nzoId);
        } else {
          retried.set(item.nzoId, attempts);
        }
      }
    }

    await updateQueue((queue) => {
      const doneKeys = queue.pending.filter((p) => finished.has(p.nzoId)).map((p) => p.key);
      queue.pending = queue.pending.filter((p) => !finished.has(p.nzoId) && !dropped.has(p.nzoId));
      for (const p of queue.pending) p.attempts = retried.get(p.nzoId) ?? p.attempts;
      queue.finalized += finished.size;
      queue.failed += dropped.size;
      if (lastError) queue.lastError = lastError;
      queue.done = [...queue.done, ...doneKeys].slice(-MAX_DONE);
    });
  } finally {
    shared.__bookgrabDownloadBusy = false;
  }
}
