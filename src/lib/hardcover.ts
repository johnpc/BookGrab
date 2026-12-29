import { getHardcoverApiKey } from "./env";
import { recordHardcoverLookup, timedFetch } from "./metrics";

/**
 * Book metadata from Hardcover (https://hardcover.app) for tagging finished
 * audiobooks. Read-only, catalogue data; a failed lookup just means the m4b is
 * tagged from the release name instead.
 */
const HARDCOVER_URL = "https://api.hardcover.app/v1/graphql";

export interface BookMetadata {
  title: string;
  subtitle?: string;
  authors: string[];
  narrators: string[];
  series?: { name: string; position?: number };
  year?: number;
  description?: string;
  genres: string[];
  publisher?: string;
  asin?: string;
  language?: string;
  coverUrl?: string;
  /** Where the data came from, for the comment tag. */
  sourceUrl?: string;
}

interface SearchHit {
  id?: number | string;
  title?: string;
  subtitle?: string;
  author_names?: string[];
  users_count?: number;
  release_year?: number;
  has_audiobook?: boolean;
}

interface BookDetail {
  id: number;
  title?: string;
  subtitle?: string | null;
  slug?: string | null;
  release_year?: number | null;
  description?: string | null;
  image?: { url?: string | null } | null;
  cached_tags?: Record<string, { tag?: string }[]> | null;
  book_series?: { position?: number | null; series?: { name?: string | null } | null }[];
  contributions?: { author?: { name?: string | null } | null; contribution?: string | null }[];
  editions?: {
    asin?: string | null;
    language?: { language?: string | null } | null;
    publisher?: { name?: string | null } | null;
    users_count?: number | null;
    contributions?: { author?: { name?: string | null } | null; contribution?: string | null }[];
    image?: { url?: string | null } | null;
  }[];
}

const DERIVATIVE = /\b(summary|analysis|study guide|workbook|companion|trivia|quiz|key takeaways|conversation starters)\b/i;

/** Lower-case word tokens, no punctuation, no stopwords. */
export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !["the", "of", "and", "an", "by", "in", "on", "to"].includes(w));
}

/** Share of `needle` tokens present in `haystack`. */
export function tokenCoverage(needle: string, haystack: string): number {
  const n = tokens(needle);
  if (n.length === 0) return 0;
  const h = new Set(tokens(haystack));
  return n.filter((w) => h.has(w)).length / n.length;
}

export interface Candidate {
  id: string;
  title: string;
  authors: string[];
  usersCount: number;
  score: number;
}

/**
 * Rank Hardcover search hits against what we know about the release. Pure, so
 * it is unit-testable. `query` is the cleaned release name (title + author +
 * whatever else was in it); `author` is the parsed author when known.
 */
export function rankHits(hits: SearchHit[], query: string, author?: string): Candidate[] {
  const out: Candidate[] = [];
  for (const hit of hits) {
    const title = hit.title?.trim();
    if (!title || !hit.id) continue;
    if (DERIVATIVE.test(title)) continue;
    const authors = (hit.author_names ?? []).filter(Boolean);
    const titleInQuery = tokenCoverage(title, query);
    if (titleInQuery < 0.6) continue;
    const authorInQuery = authors.length ? Math.max(...authors.map((a) => tokenCoverage(a, query))) : 0;
    const authorMatch = author && authors.length ? Math.max(...authors.map((a) => tokenCoverage(a, author))) : 0;
    // Prefer exact-ish titles, then known authors, then popularity as a tie-break.
    const score =
      titleInQuery * 2 +
      Math.max(authorInQuery, authorMatch) +
      (hit.has_audiobook ? 0.2 : 0) +
      Math.min(1, Math.log10((hit.users_count ?? 0) + 1) / 4);
    out.push({ id: String(hit.id), title, authors, usersCount: hit.users_count ?? 0, score });
  }
  return out.sort((a, b) => b.score - a.score);
}

async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const key = getHardcoverApiKey();
  if (!key) throw new Error("HARDCOVER_API_KEY is not set");
  const response = await timedFetch("hardcover", process.env.HARDCOVER_URL ?? HARDCOVER_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: key.startsWith("Bearer ") ? key : `Bearer ${key}`,
      "User-Agent": "BookGrab/1.0",
    },
    body: JSON.stringify({ query, variables }),
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Hardcover returned ${response.status}`);
  const body = (await response.json()) as { data?: T; errors?: { message: string }[] };
  if (body.errors?.length) throw new Error(`Hardcover: ${body.errors.map((e) => e.message).join("; ")}`);
  if (!body.data) throw new Error("Hardcover returned no data");
  return body.data;
}

const SEARCH = `query Search($q: String!) {
  search(query: $q, query_type: "Book", per_page: 10) { results }
}`;

const DETAIL = `query Detail($id: Int!) {
  books(where: { id: { _eq: $id } }, limit: 1) {
    id title subtitle slug release_year description
    image { url }
    cached_tags
    book_series { position series { name } }
    contributions { author { name } contribution }
    editions(where: { reading_format_id: { _eq: 2 } }, order_by: { users_count: desc }, limit: 5) {
      asin users_count
      language { language }
      publisher { name }
      contributions { author { name } contribution }
      image { url }
    }
  }
}`;

function parseHits(results: unknown): SearchHit[] {
  const parsed = typeof results === "string" ? (JSON.parse(results) as unknown) : results;
  const hits = (parsed as { hits?: { document?: SearchHit }[] })?.hits ?? [];
  return hits.map((h) => h.document ?? {}).filter(Boolean);
}

/**
 * Pick the audio edition the release most likely is: one whose narrator is
 * named in the release, else the most popular. Narrators come from that one
 * edition only; a book read by five people over the years has five editions,
 * not five narrators.
 */
export function toMetadata(book: BookDetail, releaseHint = ""): BookMetadata {
  const names = (list: BookDetail["contributions"], role: RegExp) =>
    (list ?? [])
      .filter((c) => role.test(c.contribution ?? "Author"))
      .map((c) => c.author?.name?.trim())
      .filter((n): n is string => Boolean(n));
  const authors = names(book.contributions, /^author$|^$/i);
  const editions = book.editions ?? [];
  const narratorsOf = (e: NonNullable<BookDetail["editions"]>[number]) => names(e.contributions, /narrator|reader/i);
  const mentioned = (e: NonNullable<BookDetail["editions"]>[number]) =>
    releaseHint ? Math.max(0, ...narratorsOf(e).map((n) => tokenCoverage(n, releaseHint))) : 0;
  const best = [...editions].sort((a, b) => mentioned(b) - mentioned(a) || (b.users_count ?? 0) - (a.users_count ?? 0))[0];
  const narrators = best ? Array.from(new Set(narratorsOf(best))) : [];
  const series = book.book_series?.find((s) => s.series?.name);
  const genres = (book.cached_tags?.Genre ?? [])
    .map((t) => t.tag?.trim())
    .filter((t): t is string => Boolean(t))
    .slice(0, 3);
  return {
    title: book.title?.trim() || "Unknown Title",
    subtitle: book.subtitle?.trim() || undefined,
    authors,
    narrators,
    series: series ? { name: series.series!.name!.trim(), position: series.position ?? undefined } : undefined,
    year: book.release_year ?? undefined,
    description: book.description?.trim() || undefined,
    genres,
    publisher: best?.publisher?.name?.trim() || undefined,
    asin: best?.asin?.trim() || undefined,
    language: best?.language?.language?.trim() || undefined,
    coverUrl: best?.image?.url || book.image?.url || undefined,
    sourceUrl: book.slug ? `https://hardcover.app/books/${book.slug}` : undefined,
  };
}

export const isHardcoverConfigured = (): boolean => Boolean(getHardcoverApiKey());

/**
 * Find the book a release is. Returns undefined when nothing matches well
 * enough; callers then tag from the release name.
 */
export async function lookupBook(query: string, author?: string): Promise<BookMetadata | undefined> {
  if (!isHardcoverConfigured()) return undefined;
  let meta: BookMetadata | undefined;
  try {
    const data = await graphql<{ search?: { results?: unknown } }>(SEARCH, { q: query });
    const ranked = rankHits(parseHits(data.search?.results), query, author);
    if (ranked.length > 0) {
      const detail = await graphql<{ books?: BookDetail[] }>(DETAIL, { id: Number(ranked[0].id) });
      const book = detail.books?.[0];
      meta = book ? toMetadata(book, query) : undefined;
    }
  } catch (error) {
    recordHardcoverLookup("error");
    throw error;
  }
  recordHardcoverLookup(meta ? "matched" : "unmatched");
  return meta;
}
