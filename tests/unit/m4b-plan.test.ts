import { describe, expect, it } from "vitest";
import {
  buildChapters,
  buildConcatList,
  buildFfMetadata,
  buildTags,
  chooseBitrateKbps,
  chooseStrategy,
  classifyFiles,
  escapeFfMetadata,
  libraryName,
  pickCover,
  planM4b,
  safeName,
  sortNatural,
  type ProbedFile,
} from "@/lib/m4b/plan";
import type { BookMetadata } from "@/lib/hardcover";

const meta: BookMetadata = {
  title: "Iron Gold",
  authors: ["Pierce Brown"],
  narrators: ["Tim Gerard Reynolds", "John Curless"],
  series: { name: "Red Rising Saga", position: 4 },
  year: 2018,
  description: "A decade after Darrow... #2 line\nsecond line; with = signs",
  genres: ["Science Fiction", "Dystopian"],
  publisher: "Recorded Books",
  asin: "B075F2W5GZ",
  language: "English",
  coverUrl: "https://img/cover.jpg",
  sourceUrl: "https://hardcover.app/books/iron-gold",
};

const mp3 = (path: string, seconds: number, extra: Partial<ProbedFile> = {}): ProbedFile => ({
  path,
  durationSeconds: seconds,
  codec: "mp3",
  bitRate: 64000,
  channels: 2,
  ...extra,
});

describe("classifyFiles / sortNatural / pickCover", () => {
  it("sorts naturally and sorts junk out", () => {
    const files = classifyFiles([
      "/job/10 - Ten.mp3",
      "/job/2 - Two.mp3",
      "/job/1 - One.mp3",
      "/job/cover.jpg",
      "/job/back.jpg",
      "/job/book.epub",
      "/job/release.nfo",
      "/job/.hidden.mp3",
      "/job/archive.par2",
      "/job/archive.rar",
    ]);
    expect(files.audio).toEqual(["/job/1 - One.mp3", "/job/2 - Two.mp3", "/job/10 - Ten.mp3"]);
    expect(files.images).toEqual(["/job/back.jpg", "/job/cover.jpg"]);
    expect(files.ebooks).toEqual(["/job/book.epub"]);
    expect(pickCover(files.images)).toBe("/job/cover.jpg");
    expect(sortNatural(["b2", "b10", "a"])).toEqual(["a", "b2", "b10"]);
  });
});

describe("chooseStrategy / chooseBitrateKbps", () => {
  it("remuxes a lone m4b, copies several aac files, encodes anything else", () => {
    expect(chooseStrategy([{ path: "a.m4b", durationSeconds: 1, codec: "aac" }])).toBe("remux");
    expect(chooseStrategy([{ path: "a.m4a", durationSeconds: 1, codec: "aac" }, { path: "b.m4a", durationSeconds: 1, codec: "aac" }])).toBe("concat-copy");
    expect(chooseStrategy([mp3("a.mp3", 1)])).toBe("concat-encode");
    expect(chooseStrategy([{ path: "a.m4a", durationSeconds: 1, codec: "aac" }, mp3("b.mp3", 1)])).toBe("concat-encode");
  });
  it("follows the source bitrate within bounds", () => {
    expect(chooseBitrateKbps([mp3("a.mp3", 1, { bitRate: 64000 })])).toBe(64);
    expect(chooseBitrateKbps([mp3("a.mp3", 1, { bitRate: 320000 })])).toBe(128);
    expect(chooseBitrateKbps([mp3("a.mp3", 1, { bitRate: 320000, channels: 1 })])).toBe(96);
    expect(chooseBitrateKbps([mp3("a.mp3", 1, { bitRate: 24000 })])).toBe(48);
    expect(chooseBitrateKbps([mp3("a.mp3", 1, { bitRate: undefined })])).toBe(64);
  });
});

describe("buildChapters", () => {
  it("makes one chapter per file from tags or file names", () => {
    const chapters = buildChapters(
      [
        mp3("/job/01 - Iron Gold - Prologue.mp3", 61.2, { tags: { title: "Prologue" } }),
        mp3("/job/02 - Iron Gold - Chapter 1.mp3", 1800.5),
        mp3("/job/03.mp3", 10, { tags: { title: "Iron Gold" } }),
      ],
      "Iron Gold",
    );
    expect(chapters).toEqual([
      { start: 0, end: 61200, title: "Prologue" },
      { start: 61200, end: 1861700, title: "Chapter 1" },
      { start: 1861700, end: 1871700, title: "Chapter 3" },
    ]);
  });
  it("never names a chapter after the book itself", () => {
    const chapters = buildChapters(
      [
        mp3("/job/The.Great.Gatsby.01.mp3", 10, { tags: { title: "The Great Gatsby" } }),
        mp3("/job/The Great Gatsby - 02.mp3", 10),
        mp3("/job/the_great_gatsby_03.mp3", 10),
        mp3("/job/The Great Gatsby.mp3", 10, { tags: { title: "The Great Gatsby" } }),
      ],
      "The Great Gatsby",
    );
    expect(chapters.map((c) => c.title)).toEqual(["Chapter 1", "Chapter 2", "Chapter 3", "Chapter 4"]);
  });

  it("keeps a single file's own chapters and makes none for a chapterless single file", () => {
    expect(
      buildChapters([{ path: "a.m4b", durationSeconds: 100, chapters: [{ start: 0, end: 40.5, title: "One" }, { start: 40.5, end: 100 }] }]),
    ).toEqual([
      { start: 0, end: 40500, title: "One" },
      { start: 40500, end: 100000, title: "Chapter 2" },
    ]);
    expect(buildChapters([mp3("a.mp3", 100)])).toEqual([]);
  });
});

describe("buildTags / buildFfMetadata", () => {
  it("writes audiobook tags including narrator and series", () => {
    const tags = buildTags(meta, { title: "x" });
    expect(tags).toMatchObject({
      title: "Iron Gold",
      album: "Iron Gold",
      artist: "Pierce Brown",
      album_artist: "Pierce Brown",
      composer: "Tim Gerard Reynolds, John Curless",
      narrator: "Tim Gerard Reynolds, John Curless",
      date: "2018",
      genre: "Science Fiction/Dystopian",
      series: "Red Rising Saga",
      "series-part": "4",
      grouping: "Red Rising Saga, Book 4",
      movement_name: "Red Rising Saga",
      movement: "4",
      publisher: "Recorded Books",
      asin: "B075F2W5GZ",
      media_type: "2",
    });
  });
  it("falls back to the release title/author when Hardcover knew nothing", () => {
    const tags = buildTags({ title: "", authors: [], narrators: [], genres: [] }, { title: "Educated", author: "Tara Westover" });
    expect(tags.title).toBe("Educated");
    expect(tags.artist).toBe("Tara Westover");
    expect(tags.composer).toBeUndefined();
  });
  it("escapes FFMETADATA special characters and writes chapters", () => {
    expect(escapeFfMetadata("a=b;c#d\\e\nf")).toBe("a\\=b\\;c\\#d\\\\e\\\nf");
    const text = buildFfMetadata({ title: "T=1" }, [{ start: 0, end: 1500, title: "Ch #1" }]);
    expect(text.split("\n")).toEqual([
      ";FFMETADATA1",
      "title=T\\=1",
      "",
      "[CHAPTER]",
      "TIMEBASE=1/1000",
      "START=0",
      "END=1500",
      "title=Ch \\#1",
      "",
    ]);
  });
});

describe("buildConcatList / safeName / libraryName", () => {
  it("quotes paths for the concat demuxer", () => {
    expect(buildConcatList(["/a/it's.mp3", "/b/plain.mp3"])).toBe("file '/a/it'\\''s.mp3'\nfile '/b/plain.mp3'\n");
  });
  it("makes safe library names", () => {
    expect(safeName(' Author: "Title" / Part 1? ')).toBe("Author Title Part 1");
    expect(safeName("...")).toBe("Untitled");
    expect(safeName("x".repeat(200)).length).toBe(150);
    expect(libraryName(meta, { title: "x" })).toBe("Pierce Brown - Iron Gold");
    expect(libraryName({ title: "", authors: [] }, { title: "Educated", author: "Tara Westover" })).toBe("Tara Westover - Educated");
    expect(libraryName({ title: "", authors: [] }, { title: "Educated" })).toBe("Educated");
  });
});

describe("planM4b", () => {
  it("orders files naturally and fills every field", () => {
    const plan = planM4b(
      [mp3("/job/10.mp3", 10), mp3("/job/2.mp3", 20), mp3("/job/1.mp3", 30)],
      ["/job/folder.jpg"],
      meta,
      { title: "x" },
    );
    expect(plan.strategy).toBe("concat-encode");
    expect(plan.audio).toEqual(["/job/1.mp3", "/job/2.mp3", "/job/10.mp3"]);
    expect(plan.bitrateKbps).toBe(64);
    expect(plan.chapters.map((c) => c.title)).toEqual(["Chapter 1", "Chapter 2", "Chapter 10"]);
    expect(plan.coverFile).toBe("/job/folder.jpg");
    expect(plan.libraryName).toBe("Pierce Brown - Iron Gold");
  });
  it("refuses an empty download", () => {
    expect(() => planM4b([], [], meta, { title: "x" })).toThrow(/No audio/);
  });
});
