/**
 * Keeps the server's MAM session bound to the current IP for as long as the
 * process runs. MAM cookies carry a 15 day Max-Age and rotate on each refresh,
 * so a twice-daily ping stays well inside that window without hammering them.
 *
 * Disable with MAM_KEEPALIVE_DISABLED=true (tests do this).
 */
const REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;
const STARTUP_DELAY_MS = 30 * 1000;
const COPY_POLL_INTERVAL_MS = 30 * 1000;

export async function register() {
  // Only the Node.js server runtime should schedule work.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  await startCopyPoller();
  await startDownloadPoller();

  if (process.env.MAM_KEEPALIVE_DISABLED === "true") return;

  const { refreshMamSession } = await import("./lib/mam-session");

  const runRefresh = async () => {
    try {
      const result = await refreshMamSession();
      if (result.success) {
        console.log(
          `MAM keepalive: ${result.message}${result.rotated ? " (token rotated and persisted)" : ""}`,
        );
      } else {
        console.error(
          `MAM keepalive failed: ${result.message}${result.hint ? ` - ${result.hint}` : ""}`,
        );
      }
    } catch (error) {
      console.error("MAM keepalive threw:", error);
    }
  };

  // Delay the first run so it cannot slow container startup.
  setTimeout(runRefresh, STARTUP_DELAY_MS).unref?.();
  setInterval(runRefresh, REFRESH_INTERVAL_MS).unref?.();
}

/** Finishes SABnzbd downloads (m4b assembly / move) when SABnzbd is configured. */
async function startDownloadPoller() {
  const { isPostDownloadEnabled, processDownloadQueue, canFinalizeM4b } = await import("./lib/post-download");
  if (!isPostDownloadEnabled()) return;
  if (!(await canFinalizeM4b())) {
    console.warn("Downloads: ffmpeg not found or FINALIZE_M4B=false; Usenet audiobooks will be moved as-is, not assembled into m4b");
  }

  const interval = Number(process.env.DOWNLOAD_POLL_INTERVAL_MS) || Number(process.env.COPY_POLL_INTERVAL_MS) || COPY_POLL_INTERVAL_MS;
  const tick = async () => {
    try {
      await processDownloadQueue();
    } catch (error) {
      console.error("Download poll failed:", error);
    }
  };
  setInterval(tick, interval).unref?.();
}

/** Copies finished downloads to AUDIOBOOK_COPY_PATH / EBOOK_COPY_PATH when set. */
async function startCopyPoller() {
  const { isCopyEnabled, processCopyQueue } = await import("./lib/copy-completed");
  if (!isCopyEnabled()) return;

  const interval = Number(process.env.COPY_POLL_INTERVAL_MS) || COPY_POLL_INTERVAL_MS;
  const tick = async () => {
    try {
      await processCopyQueue();
    } catch (error) {
      console.error("Copy poll failed:", error);
    }
  };
  setInterval(tick, interval).unref?.();
}
