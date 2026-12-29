export type BookCategory = "audiobook" | "ebook";

/** Where a result came from: MyAnonyMouse (torrent) or a Usenet indexer via Prowlarr (NZB). */
export type BookSource = "mam" | "usenet";

export interface Book {
  id: string;
  source: BookSource;
  /** Usenet only: the indexer that listed the release, e.g. "NZBgeek". */
  indexer?: string;
  /** Usenet only: the raw release name the title/author were parsed from. */
  releaseTitle?: string;
  /** Usenet only: the indexer's details page. */
  infoUrl?: string;
  title: string;
  author: string;
  /** Audiobooks only. */
  narrator?: string;
  /** File type(s) as reported by MAM, e.g. "epub mobi" or "m4b". */
  format: string;
  /** Audiobooks only, parsed from the description when present. */
  length?: string;
  /** MAM: torrent download link. Usenet: Prowlarr NZB link (without the API key). */
  downloadUrl: string;
  category: BookCategory;
  /** Human-readable size as reported by MAM, e.g. "881.8 MiB". */
  size: string | null;
  /** MAM: seeders. Usenet: grabs (always available, so popularity stands in for availability). */
  seeders: number;
  /** MAM only; 0 for Usenet. */
  leechers: number;
  /** MAM "added" timestamp, "YYYY-MM-DD HH:mm:ss" (UTC). */
  added: string | null;
  tags: string | null;
  /** Times snatched. */
  completed: number;
  /** MAM language id (1 = English). */
  language?: number;
  /** MAM language code, e.g. "ENG". */
  langCode?: string;
}

/** Health of one search backend for a response. `configured: false` means it was never asked. */
export interface BackendStatus {
  configured: boolean;
  ok: boolean;
  error?: string;
  code?: ApiErrorCode;
  hint?: string;
}

export interface SearchResponse {
  books: Book[];
  hasMore: boolean;
  totalResults: number;
  /** Per-backend outcome, so the UI can warn about a dead backend while showing the other's results. */
  backends: { mam: BackendStatus; usenet: BackendStatus };
}

/** Stable machine-readable error codes returned by /api/* routes. */
export type ApiErrorCode =
  | "BAD_REQUEST"
  | "MAM_NOT_CONFIGURED"
  | "MAM_AUTH"
  | "MAM_UPSTREAM"
  | "TRANSMISSION_UPSTREAM"
  | "USENET_NOT_CONFIGURED"
  | "USENET_UPSTREAM"
  | "SABNZBD_UPSTREAM"
  | "INTERNAL"
  /** /api/metrics only: the endpoint is disabled (404) or the bearer token is wrong (401). */
  | "NOT_FOUND"
  | "UNAUTHORIZED"
  /** Synthesised by the browser when the response was not BookGrab JSON (proxy/tunnel error page). */
  | "UNREACHABLE";

export interface ApiError {
  error: string;
  code: ApiErrorCode;
  hint?: string;
}

export interface GrabResponse {
  success: true;
  message: string;
  /** True when the download client already had this item. */
  duplicate: boolean;
  /** Which client took the download. */
  client: "transmission" | "sabnzbd";
}

/** POST /api/grab body. `torrentUrl` is the pre-Usenet name of `downloadUrl`, still accepted. */
export interface GrabRequest {
  downloadUrl?: string;
  torrentUrl?: string;
  source?: BookSource;
  category: BookCategory;
  /** Best-known title/author, used to look the book up for tagging. */
  title?: string;
  author?: string;
  releaseTitle?: string;
}

export interface KeepaliveResponse {
  success: boolean;
  message: string;
  rotated: boolean;
  hint?: string;
  timestamp: string;
}

export interface StatusResponse {
  ok: true;
  version: string;
  mamTokenConfigured: boolean;
  transmissionConfigured: boolean;
  /** Usenet search (Prowlarr) and download (SABnzbd) configured. */
  usenetConfigured: boolean;
  sabnzbdConfigured: boolean;
  /** Finished Usenet audiobooks are assembled into a tagged m4b (needs ffmpeg). */
  finalizeM4b: boolean;
  keepalive: {
    at: string;
    success: boolean;
    message: string;
  } | null;
  /** Copy-on-complete: pending/copied/failed are torrents, `enabled` means a copy dir is set. */
  copy: {
    enabled: boolean;
    pending: number;
    copied: number;
    failed: number;
  };
  /** Post-download jobs for SABnzbd grabs (move/assemble m4b). */
  downloads: {
    pending: number;
    finalized: number;
    failed: number;
    lastError: string | null;
  };
}
