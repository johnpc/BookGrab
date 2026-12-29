import { NextRequest, NextResponse } from "next/server";
import { parseCategory, parseLanguages, searchBooks, type MamPage } from "@/lib/mam-api";
import { searchUsenet } from "@/lib/prowlarr-api";
import { getProwlarrConfig } from "@/lib/env";
import { getMamToken } from "@/lib/mam-token";
import { AppError, errorResponse, toAppError } from "@/lib/api-error";
import { recordSearch } from "@/lib/metrics";
import { isSortKey } from "@/state/search";
import type { BackendStatus, Book, BookCategory, SearchResponse } from "@/types";

export const dynamic = "force-dynamic";

const NOT_ASKED: BackendStatus = { configured: false, ok: true };

const failed = (error: unknown, fallback: "MAM_UPSTREAM" | "USENET_UPSTREAM"): BackendStatus => {
  const appError = toAppError(error, fallback);
  return { configured: true, ok: false, error: appError.message, code: appError.code, hint: appError.hint };
};

/**
 * GET /api/search?q=...&start=0&sort=seeds&lang=en&category=audiobook
 *
 * One MAM page stitched with the Usenet results (Prowlarr) on the first page:
 * { books, hasMore, totalResults, backends }. Paging continues through MAM
 * only; Usenet returns its whole list at once.
 *
 * A backend that fails while the other answers is reported in `backends`
 * with HTTP 200, so the UI can warn and still show what it has. Only when
 * every configured backend fails is the response an error:
 * { error, code, hint? } with codes BAD_REQUEST | MAM_NOT_CONFIGURED | MAM_AUTH |
 * MAM_UPSTREAM | USENET_UPSTREAM.
 */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const query = params.get("q")?.trim() ?? "";
  const rawStart = params.get("start") ?? "0";
  const sort = params.get("sort") ?? "seeds";

  try {
    if (!query) {
      throw new AppError("BAD_REQUEST", "Search query is required");
    }
    if (!/^\d+$/.test(rawStart)) {
      throw new AppError("BAD_REQUEST", "start must be a non-negative integer");
    }
    if (!isSortKey(sort)) {
      throw new AppError("BAD_REQUEST", `Unknown sort: ${sort}`);
    }
    const start = parseInt(rawStart, 10);
    const languages = parseLanguages(params.get("lang"));
    const mainCategories = parseCategory(params.get("category"));
    const category = (params.get("category")?.trim().toLowerCase() || null) as BookCategory | null;

    const userToken = request.headers.get("x-mam-token") || undefined;
    const mamConfigured = Boolean(userToken || getMamToken());
    const usenetConfigured = Boolean(getProwlarrConfig());

    if (!mamConfigured && !usenetConfigured) {
      throw new AppError("MAM_NOT_CONFIGURED", "No search backend is configured.", {
        hint: "Add your MAM token in Settings, set MAM_TOKEN on the server, or configure PROWLARR_URL and PROWLARR_API_KEY.",
      });
    }

    const [mamResult, usenetResult] = await Promise.allSettled([
      mamConfigured
        ? searchBooks({ query, mamToken: userToken, startNumber: start, sortType: sort, languages, mainCategories })
        : Promise.resolve<MamPage>({ books: [], hasMore: false, totalResults: 0 }),
      usenetConfigured && start === 0
        ? searchUsenet({ query, category, englishOnly: languages.includes("1") })
        : Promise.resolve<Book[]>([]),
    ]);

    const mam: BackendStatus = !mamConfigured
      ? NOT_ASKED
      : mamResult.status === "fulfilled"
        ? { configured: true, ok: true }
        : failed(mamResult.reason, "MAM_UPSTREAM");
    const usenet: BackendStatus = !usenetConfigured
      ? NOT_ASKED
      : usenetResult.status === "fulfilled"
        ? { configured: true, ok: true }
        : failed(usenetResult.reason, "USENET_UPSTREAM");

    if (mamResult.status === "rejected" && !(mamResult.reason instanceof AppError)) {
      console.error("MAM search error:", mamResult.reason);
    }
    if (usenetResult.status === "rejected" && !(usenetResult.reason instanceof AppError)) {
      console.error("Usenet search error:", usenetResult.reason);
    }

    // Every backend we asked failed: that is an error, not a degraded answer.
    const everyBackendFailed = (!mam.ok && (!usenet.configured || !usenet.ok)) || (!usenet.ok && !mam.configured);
    // Per-source outcome: a failure the user still got results around is "degraded".
    if (mamConfigured) recordSearch("mam", mam.ok ? "ok" : everyBackendFailed ? "error" : "degraded");
    if (usenetConfigured && start === 0) recordSearch("usenet", usenet.ok ? "ok" : everyBackendFailed ? "error" : "degraded");

    if (!mam.ok && (!usenet.configured || !usenet.ok)) {
      const primary = toAppError(mamResult.status === "rejected" ? mamResult.reason : undefined, "MAM_UPSTREAM");
      if (usenet.configured && !usenet.ok) {
        throw new AppError(primary.code, primary.message, {
          hint: [primary.hint, `Usenet also failed: ${usenet.error}`].filter(Boolean).join(" "),
        });
      }
      throw primary;
    }
    if (!usenet.ok && !mam.configured) {
      throw usenetResult.status === "rejected" ? usenetResult.reason : new AppError("USENET_UPSTREAM", "Usenet search failed.");
    }

    const mamPage: MamPage = mamResult.status === "fulfilled" ? mamResult.value : { books: [], hasMore: false, totalResults: 0 };
    const usenetBooks: Book[] = usenetResult.status === "fulfilled" ? usenetResult.value : [];

    const result: SearchResponse = {
      books: [...mamPage.books, ...usenetBooks],
      hasMore: mamPage.hasMore,
      totalResults: mamPage.totalResults + usenetBooks.length,
      backends: { mam, usenet },
    };

    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (!(error instanceof AppError) || error.code === "INTERNAL") {
      console.error("Search API error:", error);
    }
    return errorResponse(error, "MAM_UPSTREAM");
  }
}
