import { getProwlarrConfig } from "./env";
import { AppError } from "./api-error";
import { timedFetch } from "./metrics";
import type { Book, BookCategory } from "@/types";

/**
 * Usenet search through Prowlarr. Prowlarr already aggregates every Usenet
 * indexer the user configured (NZBgeek, Nzb.su, ...), so BookGrab talks to one
 * API and gets one merged list back.
 *
 * Newznab categories: 3030 = Audio/Audiobook, 7020 = Books/EBook.
 */
const CATEGORY_IDS: Record<BookCategory, number> = { audiobook: 3030, ebook: 7020 };

/** Shape of one release in Prowlarr's /api/v1/search response (fields we read). */
export interface ProwlarrRelease {
  guid?: string;
  title?: string;
  size?: number;
  grabs?: number | null;
  indexerId?: number;
  indexer?: string;
  publishDate?: string;
  downloadUrl?: string;
  infoUrl?: string;
  protocol?: string;
  categories?: { id?: number }[];
  fileName?: string;
}

interface ProwlarrIndexer {
  id: number;
  name?: string;
  protocol?: string;
  enable?: boolean;
}

export const parseUsenetCategories = (raw?: string | null): number[] => {
  const key = raw?.trim().toLowerCase() as BookCategory | undefined;
  if (key && key in CATEGORY_IDS) return [CATEGORY_IDS[key]];
  return [CATEGORY_IDS.audiobook, CATEGORY_IDS.ebook];
};

/** FNV-1a so release ids are short and URL-safe while staying stable per guid. */
export function hashId(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) h = Math.imul(h ^ input.charCodeAt(i), 16777619) >>> 0;
  return h.toString(36);
}

export function formatBytes(bytes: number | undefined): string | null {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return null;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

const FORMAT_WORDS = ["m4b", "m4a", "mp3", "flac", "epub", "mobi", "azw3", "pdf", "cbz", "cbr"];

/** Format named in the release title, if any. Most Usenet audiobook posts do not say. */
export function detectFormat(title: string): string {
  const lower = title.toLowerCase();
  for (const f of FORMAT_WORDS) {
    if (new RegExp(`(^|[^a-z0-9])${f}([^a-z0-9]|$)`).test(lower)) return f;
  }
  return "";
}

/**
 * Release-name noise that is not part of a title or author: bitrates, scene
 * tags, bracketed years, "Unabridged", format words, group suffixes.
 */
const NOISE =
  /\b(unabr(idged)?|abridged|audiobook|audio ?book|web|dl|retail|repack|proper|xpost|true|complete|m4b|m4a|mp3|aac|flac|epub|mobi|azw3|pdf|\d{2,3}\s?k(bps)?|\d+\s?hz|[0-9]+ of [0-9]+|part ?\d+|cd ?\d+|\d+(cd|mp3cd))\b/gi;

/** Make "Pierce.Brown-Red.Rising.04-Iron.Gold.Unabr-64k.[2017]" readable. */
export function cleanReleaseName(raw: string): string {
  let s = raw.trim();
  // Scene group suffix: "...-CRAViNGS" / "...-FKKAuDiOBooK" (last dash-group, no spaces, mixed case or caps).
  s = s.replace(/-[A-Za-z0-9]{3,20}$/u, (m) => (/[a-z]/.test(m) && /[A-Z]/.test(m) ? "" : /^-[A-Z0-9]+$/.test(m) ? "" : m));
  // Dotted scene names: dots are spaces when there are no real spaces.
  if (!s.includes(" ")) s = s.replace(/\./g, " ");
  // Bracketed groups, innermost first so "(Unabr - 64k [2018])" goes in one piece.
  for (let i = 0; i < 5; i++) {
    const next = s.replace(/[\[\(\{][^\[\(\{\]\)\}]*[\]\)\}]/g, " ");
    if (next === s) break;
    s = next;
  }
  s = s.replace(/[_]+/g, " ");
  // Upper-case two-letter country/language codes between separators ("-DK-", "-DE-").
  s = s.replace(/(^|[\s-])[A-Z]{2}(?=$|[\s-])/g, "$1");
  s = s.replace(NOISE, " ");
  s = s.replace(/\s*-\s*/g, " - ").replace(/\s+/g, " ").trim();
  s = s.replace(/(\s*-\s*){2,}/g, " - ").replace(/^- /, "").replace(/ -$/, "").trim();
  // A segment that is only a year ("… - 2023") is release metadata, not title,
  // unless it is all that is left of the title ("George Orwell - 1984").
  const segments = s.split(" - ");
  const withoutYears = segments.filter((segment) => !/^(19|20)\d{2}$/.test(segment.trim()));
  return (withoutYears.length >= 2 ? withoutYears : segments).join(" - ");
}

const isNamey = (s: string): boolean => {
  const words = s.trim().split(/\s+/);
  return words.length >= 1 && words.length <= 4 && !/\d/.test(s) && words.every((w) => /^[\p{L}'.’-]+$/u.test(w));
};

/**
 * Best-effort "Author - Title" split. Scene releases are usually
 * "Author - Series NN - Title" or "Title by Author". When unsure the whole
 * cleaned name is the title and the author is unknown.
 */
export function parseReleaseName(raw: string): { title: string; author?: string } {
  const cleaned = cleanReleaseName(raw);
  const by = cleaned.match(/^(.*?)\s+by\s+([^-]+?)$/i);
  if (by && isNamey(by[2])) return { title: by[1].trim(), author: by[2].trim() };
  const parts = cleaned.split(/\s+-\s+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2 && isNamey(parts[0])) {
    const rest = parts.slice(1);
    // Drop a middle "Series 04" / "Book 1" segment from the title but keep it readable.
    const title = rest.length > 1 && /\d/.test(rest[0]) ? `${rest[rest.length - 1]} (${rest.slice(0, -1).join(" - ")})` : rest.join(" - ");
    return { title, author: parts[0] };
  }
  return { title: cleaned || raw };
}

/** Releases that are plainly not English when the user asked for English only. */
const NON_ENGLISH = /\b(german|deutsch|ungek(ü|u)rzt|h(ö|o)rbuch|french|fran(ç|c)ais|spanish|espa(ñ|n)ol|italian|italiano|dutch|nederlands|polish|polski|russian|portugu(ê|e)s|swedish|svenska|danish|dansk|norwegian|norsk|finnish|suomi|japanese|chinese|korean)\b|-(DE|FR|ES|IT|NL|PL|RU|PT|SE|DK|NO|FI|JP|CN|KR)-/i;

export const looksNonEnglish = (title: string): boolean => NON_ENGLISH.test(title);

/** Drop the Prowlarr API key: the browser must never see it. It is re-added server-side on grab. */
export function stripApiKey(url: string | undefined): string {
  if (!url) return "";
  try {
    const u = new URL(url);
    u.searchParams.delete("apikey");
    return u.toString();
  } catch {
    return "";
  }
}

/** Map one Prowlarr release to our Book shape. Pure, so it is unit-testable. */
export function mapProwlarrRelease(release: ProwlarrRelease): Book | null {
  if (release.protocol && release.protocol !== "usenet") return null;
  const raw = release.title?.trim() || release.fileName?.replace(/\.nzb$/i, "") || "";
  if (!raw) return null;
  const categoryIds = (release.categories ?? []).map((c) => c.id ?? 0);
  const category: BookCategory = categoryIds.some((id) => id >= 7000 && id < 8000) && !categoryIds.some((id) => id >= 3000 && id < 4000)
    ? "ebook"
    : "audiobook";
  const { title, author } = parseReleaseName(raw);
  const grabs = Number(release.grabs ?? 0) || 0;
  const downloadUrl = stripApiKey(release.downloadUrl);
  if (!downloadUrl) return null;
  const guid = release.guid || downloadUrl;
  return {
    id: `nzb-${release.indexerId ?? 0}-${hashId(guid)}`,
    source: "usenet",
    indexer: release.indexer,
    releaseTitle: raw,
    infoUrl: release.infoUrl || undefined,
    title,
    author: author ?? "Unknown Author",
    format: detectFormat(raw) || "nzb",
    downloadUrl,
    category,
    size: formatBytes(release.size),
    seeders: grabs,
    leechers: 0,
    added: release.publishDate ?? null,
    tags: null,
    completed: grabs,
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/** Enabled Usenet indexer ids, cached briefly so every search does not re-list them. */
const shared = globalThis as { __bookgrabIndexers?: { at: number; ids: number[] } };
const INDEXER_CACHE_MS = 5 * 60 * 1000;

async function prowlarrFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const config = getProwlarrConfig();
  if (!config) throw new AppError("USENET_NOT_CONFIGURED", "Usenet search is not configured.");
  let response: Response;
  try {
    response = await timedFetch("prowlarr", `${config.url}${path}`, {
      ...init,
      headers: { ...(init.headers ?? {}), "X-Api-Key": config.apiKey, Accept: "application/json" },
      cache: "no-store",
      signal: init.signal ?? AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new AppError("USENET_UPSTREAM", "Could not reach Prowlarr.", {
      cause: error,
      hint: "Check PROWLARR_URL and that Prowlarr is running.",
    });
  }
  if (response.status === 401) {
    throw new AppError("USENET_UPSTREAM", "Prowlarr rejected the API key.", {
      hint: "Check PROWLARR_API_KEY (Prowlarr → Settings → General).",
    });
  }
  if (!response.ok) {
    throw new AppError("USENET_UPSTREAM", `Prowlarr returned ${response.status} ${response.statusText}`.trim());
  }
  return response;
}

export async function getUsenetIndexerIds(): Promise<number[]> {
  const override = process.env.PROWLARR_INDEXER_IDS;
  if (override) {
    return override.split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isFinite(n));
  }
  const cached = shared.__bookgrabIndexers;
  if (cached && Date.now() - cached.at < INDEXER_CACHE_MS) return cached.ids;
  const indexers = (await (await prowlarrFetch("/api/v1/indexer")).json()) as ProwlarrIndexer[];
  const ids = indexers.filter((i) => i.protocol === "usenet" && i.enable !== false).map((i) => i.id);
  shared.__bookgrabIndexers = { at: Date.now(), ids };
  return ids;
}

export interface UsenetSearchOptions {
  query: string;
  category?: BookCategory | null;
  englishOnly?: boolean;
  limit?: number;
}

export async function searchUsenet(options: UsenetSearchOptions): Promise<Book[]> {
  const ids = await getUsenetIndexerIds();
  if (ids.length === 0) {
    throw new AppError("USENET_UPSTREAM", "Prowlarr has no enabled Usenet indexers.", {
      hint: "Add a Usenet indexer in Prowlarr, or set PROWLARR_INDEXER_IDS.",
    });
  }
  const params = new URLSearchParams({ query: options.query, type: "search", limit: String(options.limit ?? 100) });
  for (const id of ids) params.append("indexerIds", String(id));
  for (const cat of parseUsenetCategories(options.category)) params.append("categories", String(cat));
  const response = await prowlarrFetch(`/api/v1/search?${params.toString()}`);
  let releases: ProwlarrRelease[];
  try {
    releases = (await response.json()) as ProwlarrRelease[];
  } catch (error) {
    throw new AppError("USENET_UPSTREAM", "Prowlarr returned an unreadable response.", { cause: error });
  }
  if (!Array.isArray(releases)) return [];
  const books: Book[] = [];
  for (const release of releases) {
    const book = mapProwlarrRelease(release);
    if (!book) continue;
    if (options.englishOnly && looksNonEnglish(book.releaseTitle ?? book.title)) continue;
    books.push(book);
  }
  return books;
}

/** Only Prowlarr download links may be fetched, so the server cannot be used as a generic NZB proxy. */
export function isAllowedNzbUrl(url: string, prowlarrUrl: string): boolean {
  try {
    const target = new URL(url);
    const base = new URL(prowlarrUrl);
    return target.origin === base.origin && /^\/\d+\/download$/.test(target.pathname);
  } catch {
    return false;
  }
}

/** Download an NZB from Prowlarr (which proxies the indexer), re-adding the API key server-side. */
export async function fetchNzb(downloadUrl: string): Promise<{ filename: string; body: Buffer }> {
  const config = getProwlarrConfig();
  if (!config) throw new AppError("USENET_NOT_CONFIGURED", "Usenet downloads are not configured.");
  if (!isAllowedNzbUrl(downloadUrl, config.url)) {
    throw new AppError("BAD_REQUEST", "Only Prowlarr download links can be sent to SABnzbd.");
  }
  const url = new URL(downloadUrl);
  url.searchParams.set("apikey", config.apiKey);
  let response: Response;
  try {
    response = await timedFetch("prowlarr", url, { redirect: "follow", cache: "no-store", signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    throw new AppError("USENET_UPSTREAM", "Could not download the NZB from Prowlarr.", { cause: error });
  }
  if (!response.ok) {
    throw new AppError("USENET_UPSTREAM", `The indexer refused the NZB download (HTTP ${response.status}).`, {
      hint: "The indexer may be rate-limiting or the release may have been removed.",
    });
  }
  const body = Buffer.from(await response.arrayBuffer());
  if (!body.toString("utf8", 0, Math.min(body.length, 2000)).includes("<nzb")) {
    throw new AppError("USENET_UPSTREAM", "The indexer did not return an NZB file.");
  }
  const disposition = response.headers.get("content-disposition") ?? "";
  const nameMatch = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
  const filename = nameMatch ? decodeURIComponent(nameMatch[1]) : "download.nzb";
  return { filename: filename.endsWith(".nzb") ? filename : `${filename}.nzb`, body };
}
