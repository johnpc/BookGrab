import { execFile } from "node:child_process";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import type { BookMetadata } from "../hardcover";
import { recordM4bAssembly } from "../metrics";
import { buildConcatList, buildFfMetadata, classifyFiles, planM4b, type M4bPlan, type ProbedFile } from "./plan";

/**
 * Executes an m4b plan with ffmpeg/ffprobe. Every external call is here so
 * plan.ts stays pure and testable without binaries.
 */
const execFileAsync = promisify(execFile);
const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH ?? "ffprobe";
/** Encoding a 40-hour book at speech bitrates takes minutes, not hours; this is a safety net. */
const FFMPEG_TIMEOUT_MS = 3 * 60 * 60 * 1000;

export async function hasFfmpeg(): Promise<boolean> {
  try {
    await execFileAsync(FFMPEG, ["-version"], { timeout: 10_000 });
    await execFileAsync(FFPROBE, ["-version"], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/** Every regular file under `dir` (or `dir` itself when it is a file), recursively, as absolute paths. */
export async function listFiles(dir: string): Promise<string[]> {
  if ((await stat(dir)).isFile()) return [dir];
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  await walk(dir);
  return out;
}

interface FfprobeOutput {
  format?: { duration?: string; bit_rate?: string; tags?: Record<string, string> };
  streams?: { codec_type?: string; codec_name?: string; bit_rate?: string; channels?: number }[];
  chapters?: { start_time?: string; end_time?: string; tags?: { title?: string } }[];
}

export async function probe(path: string): Promise<ProbedFile> {
  const { stdout } = await execFileAsync(
    FFPROBE,
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-show_chapters", path],
    { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const data = JSON.parse(stdout) as FfprobeOutput;
  const audio = (data.streams ?? []).find((s) => s.codec_type === "audio");
  const tags: Record<string, string> = {};
  for (const [k, v] of Object.entries(data.format?.tags ?? {})) tags[k.toLowerCase()] = v;
  return {
    path,
    durationSeconds: Number(data.format?.duration) || 0,
    codec: audio?.codec_name,
    bitRate: Number(audio?.bit_rate) || Number(data.format?.bit_rate) || undefined,
    channels: audio?.channels,
    tags,
    chapters: (data.chapters ?? []).map((c) => ({
      start: Number(c.start_time) || 0,
      end: Number(c.end_time) || 0,
      title: c.tags?.title,
    })),
  };
}

async function downloadCover(url: string, dest: string): Promise<string | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { "User-Agent": "BookGrab/1.0" } });
    if (!response.ok) return undefined;
    const type = response.headers.get("content-type") ?? "";
    const ext = type.includes("png") ? ".png" : ".jpg";
    const file = `${dest}${ext}`;
    await writeFile(file, Buffer.from(await response.arrayBuffer()));
    return file;
  } catch {
    return undefined;
  }
}

async function runFfmpeg(args: string[]): Promise<void> {
  try {
    await execFileAsync(FFMPEG, ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", ...args], {
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim().split("\n").slice(-5).join(" | ");
    throw new Error(`ffmpeg failed: ${stderr || (error as Error).message}`);
  }
}

export interface AssembleResult {
  /** Absolute path of the finished m4b. */
  output: string;
  /** Folder the m4b (and cover/desc) were written to. */
  folder: string;
  plan: M4bPlan;
  /** How the metadata was found. */
  metadataSource: "hardcover" | "release";
}

export interface AssembleOptions {
  /** Finished download folder (SABnzbd job dir). */
  sourceDir: string;
  /** Library root; a "<Author> - <Title>" folder is created inside. */
  destinationDir: string;
  meta: BookMetadata | undefined;
  fallback: { title: string; author?: string };
  scratchDir?: string;
}

/**
 * Assemble one m4b from a finished download. The source folder is left
 * untouched; the caller decides whether to delete it afterwards.
 */
export async function assembleM4b(options: AssembleOptions): Promise<AssembleResult> {
  const started = performance.now();
  const seconds = () => (performance.now() - started) / 1000;
  try {
    const result = await assemble(options);
    recordM4bAssembly("ok", seconds());
    return result;
  } catch (error) {
    recordM4bAssembly("error", seconds());
    throw error;
  }
}

async function assemble(options: AssembleOptions): Promise<AssembleResult> {
  const files = await listFiles(options.sourceDir);
  const classified = classifyFiles(files);
  if (classified.audio.length === 0) {
    throw new Error(`No audio files found in ${options.sourceDir} (${files.length} files)`);
  }
  const probed: ProbedFile[] = [];
  for (const path of classified.audio) probed.push(await probe(path));

  // Tags already in the files are the fallback when Hardcover knew nothing.
  const fileTags = probed[0].tags ?? {};
  const meta: BookMetadata = options.meta ?? {
    title: fileTags.album || fileTags.title || options.fallback.title,
    authors: [fileTags.album_artist || fileTags.artist || options.fallback.author || ""].filter(Boolean),
    narrators: fileTags.composer ? [fileTags.composer] : [],
    genres: fileTags.genre ? [fileTags.genre] : [],
    year: fileTags.date ? Number(String(fileTags.date).slice(0, 4)) || undefined : undefined,
    description: fileTags.description || fileTags.comment || undefined,
  };
  const plan = planM4b(probed, classified.images, meta, options.fallback);

  const scratch = await mkdirScratch(options.scratchDir);
  try {
    let cover = plan.coverFile;
    if (!cover && meta.coverUrl) cover = await downloadCover(meta.coverUrl, join(scratch, "cover"));

    const metaFile = join(scratch, "metadata.txt");
    await writeFile(metaFile, buildFfMetadata(plan.tags, plan.chapters));

    const folder = await uniqueFolder(options.destinationDir, plan.libraryName);
    await mkdir(folder, { recursive: true });
    const output = join(folder, `${plan.libraryName}.m4b`);
    const partial = join(folder, `.${plan.libraryName}.m4b.part`);

    const inputs: string[] = [];
    let listFile: string | undefined;
    if (plan.audio.length === 1) {
      inputs.push("-i", plan.audio[0]);
    } else {
      listFile = join(scratch, "concat.txt");
      await writeFile(listFile, buildConcatList(plan.audio));
      inputs.push("-f", "concat", "-safe", "0", "-i", listFile);
    }
    inputs.push("-i", metaFile);
    if (cover) inputs.push("-i", cover);

    // Tags and chapters always come from our metadata file: for a single source
    // with chapters the plan copied them, for several sources it made one per file.
    const maps = ["-map", "0:a:0", "-map_metadata", "1", "-map_chapters", "1"];
    if (cover) maps.push("-map", "2:v:0", "-c:v", "copy", "-disposition:v:0", "attached_pic");
    const codec =
      plan.strategy === "concat-encode"
        ? ["-c:a", "aac", "-b:a", `${plan.bitrateKbps ?? 64}k`]
        : ["-c:a", "copy"];
    const tail = ["-movflags", "+faststart", "-f", "mp4", partial];

    try {
      await runFfmpeg([...inputs, ...maps, ...codec, ...tail]);
    } catch (error) {
      // Mixed sample rates/codecs defeat the concat demuxer; the concat filter re-encodes and copes.
      if (plan.audio.length < 2) throw error;
      console.warn(`m4b: concat demuxer failed, retrying with the concat filter (${(error as Error).message})`);
      await runConcatFilter(plan, metaFile, cover, partial);
    }
    await rename(partial, output);

    if (cover) await copyCover(cover, folder);
    if (meta.description) await writeFile(join(folder, "desc.txt"), meta.description);
    if (meta.narrators.length) await writeFile(join(folder, "reader.txt"), meta.narrators.join(", "));

    return { output, folder, plan, metadataSource: options.meta ? "hardcover" : "release" };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function runConcatFilter(plan: M4bPlan, metaFile: string, cover: string | undefined, partial: string): Promise<void> {
  const n = plan.audio.length;
  const args: string[] = [];
  for (const file of plan.audio) args.push("-i", file);
  args.push("-i", metaFile);
  if (cover) args.push("-i", cover);
  const filter = plan.audio.map((_, i) => `[${i}:a:0]`).join("") + `concat=n=${n}:v=0:a=1[a]`;
  args.push("-filter_complex", filter, "-map", "[a]", "-map_metadata", String(n), "-map_chapters", String(n));
  if (cover) args.push("-map", `${n + 1}:v:0`, "-c:v", "copy", "-disposition:v:0", "attached_pic");
  args.push("-c:a", "aac", "-b:a", `${plan.bitrateKbps ?? 64}k`, "-movflags", "+faststart", "-f", "mp4", partial);
  await runFfmpeg(args);
}

async function copyCover(cover: string, folder: string): Promise<void> {
  const ext = cover.toLowerCase().endsWith(".png") ? ".png" : ".jpg";
  const target = join(folder, `cover${ext}`);
  if (relative(folder, cover) === `cover${ext}`) return;
  const { copyFile } = await import("node:fs/promises");
  await copyFile(cover, target);
}

async function mkdirScratch(base?: string): Promise<string> {
  const root = base ?? join(tmpdir(), "bookgrab-m4b");
  const dir = join(root, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** "<name>", then "<name> (2)", ... so a re-download never overwrites a library item. */
async function uniqueFolder(root: string, name: string): Promise<string> {
  for (let i = 1; i < 100; i++) {
    const candidate = join(root, i === 1 ? name : `${name} (${i})`);
    try {
      await stat(candidate);
    } catch {
      return candidate;
    }
  }
  throw new Error(`Too many folders named ${name} in ${root}`);
}
