import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assembleM4b, hasFfmpeg, probe } from "@/lib/m4b/assemble";
import type { BookMetadata } from "@/lib/hardcover";

/**
 * Runs the real ffmpeg on generated audio. Skipped where ffmpeg is missing;
 * CI installs it, so the pipeline is proven on every push.
 */
const run = promisify(execFile);
const ffmpegAvailable = await hasFfmpeg();
const suite = ffmpegAvailable ? describe : describe.skip;

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "bookgrab-m4b-test-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const tone = async (path: string, seconds: number, extraArgs: string[] = []) => {
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`, ...extraArgs, path]);
};
const picture = async (path: string) => {
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=0.1", "-frames:v", "1", path]);
};

const meta: BookMetadata = {
  title: "Test Book",
  authors: ["Test Author"],
  narrators: ["Test Narrator"],
  series: { name: "Test Series", position: 2 },
  year: 2020,
  description: "A description; with = odd # characters",
  genres: ["Fiction"],
};

suite("assembleM4b (real ffmpeg)", () => {
  it("encodes mp3 chapter files into one tagged m4b with chapters and cover", async () => {
    const source = join(root, "job-mp3");
    const dest = join(root, "library");
    // Files live in a subfolder (as SABnzbd leaves unpacked archives) and sort naturally: 2 before 10.
    const disc = join(source, "CD1");
    await mkdir(disc, { recursive: true });
    await tone(join(disc, "01 - Prologue.mp3"), 1, ["-c:a", "libmp3lame", "-b:a", "64k", "-metadata", "title=Prologue"]);
    await tone(join(disc, "02 - Chapter One.mp3"), 2, ["-c:a", "libmp3lame", "-b:a", "64k"]);
    await tone(join(disc, "10 - Epilogue.mp3"), 1, ["-c:a", "libmp3lame", "-b:a", "64k"]);
    await picture(join(source, "cover.jpg"));
    await writeFile(join(source, "release.nfo"), "junk");

    const result = await assembleM4b({ sourceDir: source, destinationDir: dest, meta, fallback: { title: "x" } });
    expect(result.folder).toBe(join(dest, "Test Author - Test Book"));
    expect(result.output).toBe(join(result.folder, "Test Author - Test Book.m4b"));
    expect(result.plan.strategy).toBe("concat-encode");
    expect(result.metadataSource).toBe("hardcover");
    expect((await stat(result.output)).size).toBeGreaterThan(1000);

    const probed = await probe(result.output);
    expect(probed.codec).toBe("aac");
    expect(probed.durationSeconds).toBeGreaterThan(3.5);
    expect(probed.durationSeconds).toBeLessThan(4.6);
    expect(probed.tags).toMatchObject({
      title: "Test Book",
      artist: "Test Author",
      album: "Test Book",
      composer: "Test Narrator",
      genre: "Fiction",
      date: "2020",
    });
    expect(probed.chapters?.map((c) => c.title)).toEqual(["Prologue", "Chapter One", "Epilogue"]);
    expect(probed.chapters?.[1].start).toBeCloseTo(1, 0);

    const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_name:stream_disposition=attached_pic", "-of", "json", result.output]);
    expect(JSON.parse(stdout).streams[0]).toMatchObject({ codec_name: "mjpeg", disposition: { attached_pic: 1 } });

    expect(await readFile(join(result.folder, "desc.txt"), "utf8")).toBe(meta.description);
    expect(await readFile(join(result.folder, "reader.txt"), "utf8")).toBe("Test Narrator");
    expect((await stat(join(result.folder, "cover.jpg"))).size).toBeGreaterThan(0);
    // Source untouched: the caller decides about deletion.
    expect((await stat(join(disc, "01 - Prologue.mp3"))).size).toBeGreaterThan(0);
  });

  it("remuxes a single m4b, keeping its own chapters, and never overwrites", async () => {
    const source = join(root, "job-m4b");
    const dest = join(root, "library");
    await mkdir(source, { recursive: true });
    const chapters = join(source, "chapters.txt");
    await writeFile(chapters, ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=Part A\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1000\nEND=2000\ntitle=Part B\n");
    await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=330:duration=2", "-i", chapters, "-map_metadata", "1", "-map_chapters", "1", "-c:a", "aac", "-b:a", "48k", "-f", "mp4", join(source, "book.m4b")]);
    await rm(chapters);

    const first = await assembleM4b({ sourceDir: source, destinationDir: dest, meta: undefined, fallback: { title: "Fallback Title", author: "Fallback Author" } });
    expect(first.plan.strategy).toBe("remux");
    expect(first.metadataSource).toBe("release");
    expect(first.output).toBe(join(dest, "Fallback Author - Fallback Title", "Fallback Author - Fallback Title.m4b"));
    const probed = await probe(first.output);
    expect(probed.tags?.title).toBe("Fallback Title");
    expect(probed.tags?.artist).toBe("Fallback Author");
    expect(probed.chapters?.map((c) => c.title)).toEqual(["Part A", "Part B"]);

    const second = await assembleM4b({ sourceDir: source, destinationDir: dest, meta: undefined, fallback: { title: "Fallback Title", author: "Fallback Author" } });
    expect(second.folder).toBe(join(dest, "Fallback Author - Fallback Title (2)"));
  });

  it("refuses a download without audio", async () => {
    const source = join(root, "job-empty");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "readme.txt"), "nothing");
    await expect(assembleM4b({ sourceDir: source, destinationDir: join(root, "library"), meta, fallback: { title: "x" } })).rejects.toThrow(/No audio/);
  });
});
