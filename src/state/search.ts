import type { ApiErrorCode, BackendStatus, Book, BookSource } from "@/types";

/**
 * Explicit state machine for a search.
 *
 *   idle ──SEARCH_STARTED──▶ searching ──PAGE_RECEIVED(hasMore)──▶ streaming ──PAGE_RECEIVED…
 *                                │                                     │
 *                                └──PAGE_RECEIVED(!hasMore)/COMPLETED──┴──▶ ready
 *                                │                                     │
 *                                └──────────────SEARCH_FAILED──────────┴──▶ error (keeps partial books)
 *
 * Every event carries the requestId of the search that produced it. Events from
 * a superseded search are ignored, so a slow old search can never overwrite a
 * newer one.
 */

export type SortKey = "seeds" | "date" | "size" | "name" | "times_completed";
export type TypeFilter = "all" | "ebook" | "audiobook";
export type LanguageFilter = "en" | "all";

export const SORT_KEYS: readonly SortKey[] = [
  "seeds",
  "date",
  "size",
  "name",
  "times_completed",
];
export const TYPE_FILTERS: readonly TypeFilter[] = ["all", "ebook", "audiobook"];
export const LANGUAGE_FILTERS: readonly LanguageFilter[] = ["en", "all"];

export const SORT_LABELS: Record<SortKey, string> = {
  seeds: "Most seeders",
  date: "Newest",
  size: "Largest",
  name: "Title A–Z",
  times_completed: "Most downloaded",
};

export const isSortKey = (v: unknown): v is SortKey =>
  typeof v === "string" && (SORT_KEYS as readonly string[]).includes(v);
export const isTypeFilter = (v: unknown): v is TypeFilter =>
  typeof v === "string" && (TYPE_FILTERS as readonly string[]).includes(v);
export const isLanguageFilter = (v: unknown): v is LanguageFilter =>
  typeof v === "string" && (LANGUAGE_FILTERS as readonly string[]).includes(v);

/**
 * A backend (MAM or Usenet) that failed while the other answered. The search
 * still succeeds; the UI shows a warning and the degraded result list.
 */
export interface BackendWarning {
  source: BookSource;
  message: string;
  code?: ApiErrorCode;
  hint?: string;
}

export type SearchState =
  | { status: "idle" }
  | { status: "searching"; query: string; requestId: number }
  | {
      status: "streaming";
      query: string;
      requestId: number;
      books: Book[];
      total: number;
      warnings: BackendWarning[];
    }
  | {
      status: "ready";
      query: string;
      requestId: number;
      books: Book[];
      total: number;
      /** True when the result cap stopped us before fetching every page. */
      truncated: boolean;
      warnings: BackendWarning[];
    }
  | {
      status: "error";
      query: string;
      requestId: number;
      message: string;
      code?: string;
      /** Server-supplied recovery hint, when there is one. */
      hint?: string;
      /** Pages that arrived before the failure. */
      books: Book[];
      total: number;
      warnings: BackendWarning[];
    };

export type SearchEvent =
  | { type: "SEARCH_STARTED"; query: string; requestId: number }
  | {
      type: "PAGE_RECEIVED";
      requestId: number;
      books: Book[];
      total: number;
      hasMore: boolean;
      /** Per-backend outcome for this page; failures become warnings. */
      backends?: { mam: BackendStatus; usenet: BackendStatus };
    }
  | { type: "SEARCH_COMPLETED"; requestId: number; truncated: boolean }
  | {
      type: "SEARCH_FAILED";
      requestId: number;
      message: string;
      code?: string;
      hint?: string;
    }
  | { type: "RESET" };

export const initialSearchState: SearchState = { status: "idle" };

const isCurrent = (state: SearchState, requestId: number): boolean =>
  state.status !== "idle" && state.requestId === requestId;

export function searchReducer(
  state: SearchState,
  event: SearchEvent,
): SearchState {
  switch (event.type) {
    case "RESET":
      return initialSearchState;

    case "SEARCH_STARTED":
      return {
        status: "searching",
        query: event.query,
        requestId: event.requestId,
      };

    case "PAGE_RECEIVED": {
      if (!isCurrent(state, event.requestId)) return state;
      if (state.status !== "searching" && state.status !== "streaming") {
        return state;
      }
      const previous = state.status === "streaming" ? state.books : [];
      const books = dedupeById([...previous, ...event.books]);
      const warnings = mergeWarnings(state.status === "streaming" ? state.warnings : [], event.backends);
      if (event.hasMore) {
        return {
          status: "streaming",
          query: state.query,
          requestId: state.requestId,
          books,
          total: event.total,
          warnings,
        };
      }
      return {
        status: "ready",
        query: state.query,
        requestId: state.requestId,
        books,
        total: event.total,
        truncated: false,
        warnings,
      };
    }

    case "SEARCH_COMPLETED": {
      if (!isCurrent(state, event.requestId)) return state;
      if (state.status === "streaming") {
        return {
          status: "ready",
          query: state.query,
          requestId: state.requestId,
          books: state.books,
          total: state.total,
          truncated: event.truncated,
          warnings: state.warnings,
        };
      }
      if (state.status === "searching") {
        // Completed without a single page: nothing found.
        return {
          status: "ready",
          query: state.query,
          requestId: state.requestId,
          books: [],
          total: 0,
          truncated: false,
          warnings: [],
        };
      }
      return state;
    }

    case "SEARCH_FAILED": {
      if (state.status === "idle" || state.requestId !== event.requestId) return state;
      const books = "books" in state ? state.books : [];
      const total = "total" in state ? state.total : 0;
      return {
        status: "error",
        query: state.query,
        requestId: state.requestId,
        message: event.message,
        code: event.code,
        hint: event.hint,
        books,
        total,
        warnings: "warnings" in state ? state.warnings : [],
      };
    }
  }
}

/** Failed backends from a page become warnings; one per source, latest wins. */
export function warningsFromBackends(
  backends: { mam: BackendStatus; usenet: BackendStatus } | undefined,
): BackendWarning[] {
  if (!backends) return [];
  const out: BackendWarning[] = [];
  for (const source of ["mam", "usenet"] as const) {
    const status = backends[source];
    if (status.configured && !status.ok) {
      out.push({ source, message: status.error ?? "Unavailable", code: status.code, hint: status.hint });
    }
  }
  return out;
}

function mergeWarnings(
  previous: BackendWarning[],
  backends: { mam: BackendStatus; usenet: BackendStatus } | undefined,
): BackendWarning[] {
  const fresh = warningsFromBackends(backends);
  if (fresh.length === 0) return previous;
  const bySource = new Map(previous.map((w) => [w.source, w]));
  for (const w of fresh) bySource.set(w.source, w);
  return [...bySource.values()];
}

/** Warnings for the current search, regardless of status. */
export const selectWarnings = (state: SearchState): BackendWarning[] =>
  "warnings" in state ? state.warnings : [];

function dedupeById(books: Book[]): Book[] {
  const seen = new Set<string>();
  const out: Book[] = [];
  for (const book of books) {
    if (seen.has(book.id)) continue;
    seen.add(book.id);
    out.push(book);
  }
  return out;
}

/** Books currently known to the state, regardless of status. */
export const selectBooks = (state: SearchState): Book[] =>
  "books" in state ? state.books : [];

export const selectIsFetching = (state: SearchState): boolean =>
  state.status === "searching" || state.status === "streaming";

export const selectQuery = (state: SearchState): string =>
  state.status === "idle" ? "" : state.query;
