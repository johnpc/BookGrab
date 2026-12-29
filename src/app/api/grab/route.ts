import { NextRequest, NextResponse } from "next/server";
import { addTorrent } from "@/lib/transmission-api";
import { enqueueCopy } from "@/lib/copy-completed";
import { fetchNzb } from "@/lib/prowlarr-api";
import { addNzb } from "@/lib/sabnzbd-api";
import { enqueueDownload, isKnownDownload } from "@/lib/post-download";
import { getSabnzbdConfig } from "@/lib/env";
import { safeName } from "@/lib/m4b/plan";
import { AppError, errorResponse } from "@/lib/api-error";
import { recordGrab } from "@/lib/metrics";
import type { BookCategory, BookSource, GrabRequest, GrabResponse } from "@/types";

export const dynamic = "force-dynamic";

/**
 * POST /api/grab  { downloadUrl, source: "mam" | "usenet", category, title?, author?, releaseTitle? }
 * (`torrentUrl` is accepted as the old name of `downloadUrl`; source defaults to "mam".)
 *
 * MAM links go to Transmission; Usenet links are fetched from Prowlarr and
 * handed to SABnzbd, then tracked until the finished download is assembled.
 * Returns { success: true, message, duplicate, client }.
 * Errors: { error, code, hint? } with codes BAD_REQUEST | TRANSMISSION_UPSTREAM |
 * USENET_NOT_CONFIGURED | USENET_UPSTREAM | SABNZBD_UPSTREAM.
 */
export async function POST(request: NextRequest) {
  let fallback: "TRANSMISSION_UPSTREAM" | "SABNZBD_UPSTREAM" = "TRANSMISSION_UPSTREAM";
  // Known once the request validated; a malformed request is not a grab attempt.
  let grab: { source: BookSource; kind: BookCategory } | undefined;
  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new AppError("BAD_REQUEST", "Request body must be JSON");
    }

    const { downloadUrl: rawUrl, torrentUrl, source = "mam", category, title, author, releaseTitle } = (body ??
      {}) as Partial<GrabRequest>;
    const downloadUrl = typeof rawUrl === "string" && rawUrl ? rawUrl : torrentUrl;

    if (typeof downloadUrl !== "string" || downloadUrl.length === 0) {
      throw new AppError("BAD_REQUEST", "Download URL is required");
    }
    if (category !== "audiobook" && category !== "ebook") {
      throw new AppError("BAD_REQUEST", "Valid category (audiobook or ebook) is required");
    }
    if (source !== "mam" && source !== "usenet") {
      throw new AppError("BAD_REQUEST", "source must be mam or usenet");
    }
    grab = { source, kind: category };

    let response: GrabResponse;
    if (source === "usenet") {
      fallback = "SABNZBD_UPSTREAM";
      if (!getSabnzbdConfig()) {
        throw new AppError("SABNZBD_UPSTREAM", "SABnzbd is not configured, so Usenet results cannot be downloaded.", {
          hint: "Set SABNZBD_URL and SABNZBD_API_KEY on the server.",
        });
      }
      if (await isKnownDownload(downloadUrl)) {
        response = { success: true, duplicate: true, message: "Already sent to SABnzbd", client: "sabnzbd" };
      } else {
        const bookTitle = typeof title === "string" && title.trim() ? title.trim() : "Unknown Title";
        const bookAuthor = typeof author === "string" && author.trim() && author.trim() !== "Unknown Author" ? author.trim() : undefined;
        const nzb = await fetchNzb(downloadUrl);
        const jobName = safeName(bookAuthor ? `${bookAuthor} - ${bookTitle}` : bookTitle, 120);
        const { nzoId } = await addNzb(nzb.filename, nzb.body, jobName);
        await enqueueDownload({
          nzoId,
          category,
          title: bookTitle,
          author: bookAuthor,
          releaseTitle: typeof releaseTitle === "string" ? releaseTitle : undefined,
          key: downloadUrl,
        });
        response = { success: true, duplicate: false, message: "Sent to SABnzbd", client: "sabnzbd" };
      }
    } else {
      const result = await addTorrent(downloadUrl, category);
      if (!result.duplicate) {
        // The torrent is already in Transmission, so a queue failure must not fail the grab.
        await enqueueCopy(result.hash, category).catch((error) =>
          console.error("Could not queue copy:", error),
        );
      }
      response = {
        success: true,
        duplicate: result.duplicate,
        message: result.duplicate ? "Already in Transmission" : "Added to Transmission",
        client: "transmission",
      };
    }
    recordGrab(grab.source, grab.kind, response.duplicate ? "duplicate" : "ok");
    return NextResponse.json(response);
  } catch (error) {
    if (grab) recordGrab(grab.source, grab.kind, "error");
    if (!(error instanceof AppError) || error.code === "INTERNAL") {
      console.error("Grab API error:", error);
    }
    return errorResponse(error, fallback);
  }
}
