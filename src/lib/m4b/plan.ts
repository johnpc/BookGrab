import { basename, extname } from "node:path";
import type { BookMetadata } from "../hardcover";

/**
 * Pure planning for turning a finished Usenet download into one tagged m4b.
 * Nothing in here touches the filesystem or ffmpeg, so it is fully unit-tested;
 * assemble.ts executes a plan.
 */

export const AUDIO_EXTENSIONS = new Set([".m4b", ".m4a", ".mp3", ".flac", ".ogg", ".opus", ".aac", ".wav", ".wma"]);
export const AAC_CONTAINERS = new Set([".m4b", ".m4a", ".aac", ".mp4"]);
export const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png"]);
export const EBOOK_EXTENSIONS = new Set([".epub", ".mobi", ".azw3", ".azw", ".pdf", ".cbz", ".cbr"]);

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Natural order: "2 - x.mp3" before "10 - y.mp3", directories by path then name. */
export function sortNatural(paths: readonly string[]): string[] {
  return [...paths].sort((a, b) => collator.compare(a, b));
}

export interface ProbedFile {
  /** Absolute or job-relative path; only used as an identifier here. */
  path: string;
  durationSeconds: number;
  codec?: string;
  bitRate?: number;
  channels?: number;
  tags?: Record<string, string>;
  chapters?: { start: number; end: number; title?: string }[];
}

export type Strategy =
  /** One m4b/m4a already: rewrite the container with new tags, keep audio and chapters. */
  | "remux"
  /** Several AAC files: concatenate without re-encoding, one chapter per file. */
  | "concat-copy"
  /** Lossy/lossless non-AAC sources: concatenate and encode to AAC. */
  | "concat-encode";

export interface Classified {
  audio: string[];
  images: string[];
  ebooks: string[];
  other: string[];
}

export function classifyFiles(paths: readonly string[]): Classified {
  const out: Classified = { audio: [], images: [], ebooks: [], other: [] };
  for (const p of sortNatural(paths)) {
    const name = basename(p);
    // SABnzbd leftovers and hidden files are never content.
    if (name.startsWith(".") || /\.(par2|nfo|sfv|srr|nzb|txt|url|diz|jpg_|tmp|part)$/i.test(name) || /\.(r\d\d|\d{3}|rar|zip|7z)$/i.test(name)) {
      if (!/\.(txt|nfo)$/i.test(name)) out.other.push(p);
      continue;
    }
    const ext = extname(name).toLowerCase();
    if (AUDIO_EXTENSIONS.has(ext)) out.audio.push(p);
    else if (IMAGE_EXTENSIONS.has(ext)) out.images.push(p);
    else if (EBOOK_EXTENSIONS.has(ext)) out.ebooks.push(p);
    else out.other.push(p);
  }
  return out;
}

/** Prefer an explicit cover; otherwise the first image (callers may pick by size). */
export function pickCover(images: readonly string[]): string | undefined {
  const score = (p: string): number => {
    const n = basename(p).toLowerCase();
    if (/^(cover|folder|front|album)\./.test(n)) return 3;
    if (/cover|front|folder/.test(n)) return 2;
    if (/back|cd|disc|spine|inlay/.test(n)) return 0;
    return 1;
  };
  return [...images].sort((a, b) => score(b) - score(a))[0];
}

export function chooseStrategy(audio: readonly ProbedFile[]): Strategy {
  const allAac = audio.every(
    (f) => (f.codec === "aac" || f.codec === "alac") && AAC_CONTAINERS.has(extname(f.path).toLowerCase()),
  );
  if (audio.length === 1 && allAac) return "remux";
  if (allAac) return "concat-copy";
  return "concat-encode";
}

/** AAC bitrate for re-encoded speech: follow the source, within sane bounds. */
export function chooseBitrateKbps(audio: readonly ProbedFile[]): number {
  const rates = audio.map((f) => f.bitRate ?? 0).filter((r) => r > 0);
  const source = rates.length ? Math.min(...rates) / 1000 : 64;
  const stereo = audio.some((f) => (f.channels ?? 1) > 1);
  const cap = stereo ? 128 : 96;
  return Math.max(48, Math.min(cap, Math.round(source / 16) * 16));
}

export interface Chapter {
  /** Milliseconds. */
  start: number;
  end: number;
  title: string;
}

const cleanChapterName = (fileName: string, bookTitle: string | undefined): string => {
  let s = fileName.replace(/\.[^.]+$/, "");
  // Scene-style dotted names first, so "The.Great.Gatsby.03" splits like "The Great Gatsby 03".
  if (!s.includes(" ")) s = s.replace(/\./g, " ");
  s = s.replace(/_+/g, " ");
  s = s.replace(/^[\s\-.]*(\d{1,3})([\s\-.]+|$)/, (_, n: string, sep: string) => (sep ? "" : n));
  if (bookTitle) {
    const t = bookTitle.toLowerCase();
    s = s
      .split(/\s+-\s+/)
      .map((part) => part.trim())
      .filter((part) => part && !t.includes(part.toLowerCase()) && !part.toLowerCase().includes(t))
      .join(" - ");
  }
  s = s.replace(/\s+/g, " ").trim();
  // "The Great Gatsby 03" → "03" once the title is gone.
  if (bookTitle) s = s.replace(new RegExp(`^${bookTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*`, "i"), "").trim();
  return s;
};

/**
 * Chapters for the combined file: the single source's own chapters when it
 * has them, otherwise one per source file named from its tag or file name.
 */
export function buildChapters(audio: readonly ProbedFile[], bookTitle?: string): Chapter[] {
  if (audio.length === 1 && audio[0].chapters && audio[0].chapters.length > 0) {
    return audio[0].chapters.map((c, i) => ({
      start: Math.round(c.start * 1000),
      end: Math.round(c.end * 1000),
      title: c.title?.trim() || `Chapter ${i + 1}`,
    }));
  }
  if (audio.length <= 1) return [];
  const chapters: Chapter[] = [];
  let cursor = 0;
  audio.forEach((f, i) => {
    const length = Math.max(0, Math.round(f.durationSeconds * 1000));
    const tagTitle = f.tags?.title?.trim();
    const fromTag = tagTitle && tagTitle.toLowerCase() !== (bookTitle ?? "").toLowerCase() ? tagTitle : "";
    let name = fromTag || cleanChapterName(basename(f.path), bookTitle) || `Chapter ${i + 1}`;
    // Whatever was left is just the book's name again: number the chapter instead.
    if (bookTitle && name.toLowerCase() === bookTitle.toLowerCase()) name = `Chapter ${i + 1}`;
    chapters.push({ start: cursor, end: cursor + length, title: /^\d+$/.test(name) ? `Chapter ${parseInt(name, 10)}` : name });
    cursor += length;
  });
  return chapters;
}

/** Tags written into the m4b. Keys follow ffmpeg's mov muxer; unknown keys become iTunes freeform atoms. */
export function buildTags(meta: BookMetadata, fallback: { title: string; author?: string }): Record<string, string> {
  const title = meta.title || fallback.title;
  const author = meta.authors.length ? meta.authors.join(", ") : (fallback.author ?? "");
  const tags: Record<string, string> = {
    title,
    album: title,
    artist: author,
    album_artist: author,
    media_type: "2", // iTunes "Audiobook"
    encoder: "BookGrab",
  };
  if (meta.subtitle) tags.subtitle = meta.subtitle;
  if (meta.narrators.length) {
    tags.composer = meta.narrators.join(", ");
    tags.narrator = meta.narrators.join(", ");
  }
  if (meta.year) tags.date = String(meta.year);
  if (meta.genres.length) tags.genre = meta.genres.join("/");
  if (meta.description) {
    tags.description = meta.description;
    tags.synopsis = meta.description;
    tags.comment = meta.description.length > 255 ? `${meta.description.slice(0, 252)}...` : meta.description;
  }
  if (meta.series) {
    tags.series = meta.series.name;
    if (meta.series.position !== undefined) tags["series-part"] = String(meta.series.position);
    tags.grouping =
      meta.series.position !== undefined ? `${meta.series.name}, Book ${meta.series.position}` : meta.series.name;
    tags.movement_name = meta.series.name;
    if (meta.series.position !== undefined && Number.isInteger(meta.series.position)) {
      tags.movement = String(meta.series.position);
    }
  }
  if (meta.publisher) tags.publisher = meta.publisher;
  if (meta.asin) tags.asin = meta.asin;
  if (meta.language) tags.language = meta.language;
  if (meta.sourceUrl) tags.source_url = meta.sourceUrl;
  return tags;
}

/** Escape for the FFMETADATA1 format: "=", ";", "#", "\" and newlines. */
export const escapeFfMetadata = (value: string): string =>
  value.replace(/\\/g, "\\\\").replace(/[=;#]/g, (c) => `\\${c}`).replace(/\r?\n/g, "\\\n");

export function buildFfMetadata(tags: Record<string, string>, chapters: readonly Chapter[]): string {
  const lines = [";FFMETADATA1"];
  for (const [key, value] of Object.entries(tags)) {
    if (value) lines.push(`${key}=${escapeFfMetadata(value)}`);
  }
  for (const chapter of chapters) {
    lines.push("", "[CHAPTER]", "TIMEBASE=1/1000", `START=${chapter.start}`, `END=${chapter.end}`, `title=${escapeFfMetadata(chapter.title)}`);
  }
  return lines.join("\n") + "\n";
}

/** Escape for the concat demuxer list: single quotes become '\''. */
export const concatListEntry = (path: string): string => `file '${path.replace(/'/g, "'\\''")}'`;

export const buildConcatList = (paths: readonly string[]): string => paths.map(concatListEntry).join("\n") + "\n";

/** Safe single path segment for a library folder or file name. */
export function safeName(name: string, max = 150): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/[\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "")
    .trim();
  const cut = cleaned.length > max ? cleaned.slice(0, max).trim() : cleaned;
  return cut || "Untitled";
}

/** "Author - Title" library name. */
export function libraryName(meta: Pick<BookMetadata, "title" | "authors">, fallback: { title: string; author?: string }): string {
  const title = meta.title || fallback.title;
  const author = meta.authors[0] ?? fallback.author;
  return safeName(author ? `${author} - ${title}` : title);
}

export interface M4bPlan {
  strategy: Strategy;
  audio: string[];
  bitrateKbps?: number;
  chapters: Chapter[];
  tags: Record<string, string>;
  /** Image already in the download to embed, if any. */
  coverFile?: string;
  libraryName: string;
}

export function planM4b(
  files: readonly ProbedFile[],
  images: readonly string[],
  meta: BookMetadata,
  fallback: { title: string; author?: string },
): M4bPlan {
  if (files.length === 0) throw new Error("No audio files to assemble");
  const ordered = sortNatural(files.map((f) => f.path)).map((p) => files.find((f) => f.path === p)!);
  const strategy = chooseStrategy(ordered);
  const tags = buildTags(meta, fallback);
  return {
    strategy,
    audio: ordered.map((f) => f.path),
    bitrateKbps: strategy === "concat-encode" ? chooseBitrateKbps(ordered) : undefined,
    chapters: buildChapters(ordered, tags.title),
    tags,
    coverFile: pickCover(images),
    libraryName: libraryName(meta, fallback),
  };
}
