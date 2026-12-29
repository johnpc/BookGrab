import { describe, expect, it } from "vitest";
import { rankHits, toMetadata, tokenCoverage, tokens } from "@/lib/hardcover";

describe("tokens / tokenCoverage", () => {
  it("normalises case, accents, punctuation and stopwords", () => {
    expect(tokens("The Name of the Wind")).toEqual(["name", "wind"]);
    expect(tokens("Rebecca Yarros’ Fourth Wing")).toEqual(["rebecca", "yarros", "fourth", "wing"]);
    expect(tokenCoverage("Project Hail Mary", "Project Hail Mary by Andy Weir")).toBe(1);
    expect(tokenCoverage("Project Hail Mary", "Dune")).toBe(0);
  });
});

describe("rankHits", () => {
  const hits = [
    { id: 687862, title: "SUMMARY AND ANALYSIS OF PROJECT HAIL MARY BY ANDY WEIR", author_names: ["Good Reads Publishing"], users_count: 5 },
    { id: 510290, title: "Summary of Andy Weir’s Project Hail Mary", author_names: ["Milkyway Media"], users_count: 3 },
    { id: 427578, title: "Project Hail Mary", author_names: ["Andy Weir"], users_count: 120000, has_audiobook: true },
    { id: 1, title: "Hail Mary", author_names: ["Someone Else"], users_count: 40 },
  ];
  it("skips summaries and picks the real book", () => {
    const ranked = rankHits(hits, "Project Hail Mary by Andy Weir", "Andy Weir");
    expect(ranked[0].id).toBe("427578");
    expect(ranked.map((r) => r.id)).not.toContain("687862");
    expect(ranked.map((r) => r.id)).not.toContain("510290");
  });
  it("drops hits whose title is not in the release name", () => {
    expect(rankHits([{ id: 9, title: "Completely Different Book", author_names: ["Andy Weir"] }], "Project Hail Mary Andy Weir")).toEqual([]);
  });
  it("prefers the author's own book over a same-title stranger", () => {
    const ranked = rankHits(
      [
        { id: 1, title: "Educated", author_names: ["Random Person"], users_count: 90000 },
        { id: 2, title: "Educated", author_names: ["Tara Westover"], users_count: 80000 },
      ],
      "Tara Westover - Educated",
      "Tara Westover",
    );
    expect(ranked[0].id).toBe("2");
  });
});

describe("toMetadata", () => {
  it("collects authors, narrators, series, genres and the audio edition's cover", () => {
    const meta = toMetadata({
      id: 427578,
      title: "Project Hail Mary",
      subtitle: "A Novel",
      slug: "project-hail-mary",
      release_year: 2021,
      description: "Ryland Grace is the sole survivor...",
      image: { url: "https://img/book.jpg" },
      cached_tags: { Genre: [{ tag: "Science Fiction" }, { tag: "Space" }, { tag: "Adventure" }, { tag: "Hard SF" }] },
      book_series: [{ position: 1, series: { name: "Standalone" } }],
      contributions: [{ author: { name: "Andy Weir" }, contribution: "Author" }],
      editions: [
        {
          asin: "B08G9PRS1K",
          users_count: 359,
          language: { language: "English" },
          publisher: { name: "Audible Studios" },
          contributions: [
            { author: { name: "Andy Weir" }, contribution: "Author" },
            { author: { name: "Will Staehle" }, contribution: "Cover Artist" },
            { author: { name: "Ray Porter" }, contribution: "Narrator" },
          ],
          image: { url: "https://img/audio.jpg" },
        },
      ],
    });
    expect(meta).toEqual({
      title: "Project Hail Mary",
      subtitle: "A Novel",
      authors: ["Andy Weir"],
      narrators: ["Ray Porter"],
      series: { name: "Standalone", position: 1 },
      year: 2021,
      description: "Ryland Grace is the sole survivor...",
      genres: ["Science Fiction", "Space", "Adventure"],
      publisher: "Audible Studios",
      asin: "B08G9PRS1K",
      language: "English",
      coverUrl: "https://img/audio.jpg",
      sourceUrl: "https://hardcover.app/books/project-hail-mary",
    });
  });
  it("takes narrators from the edition the release names, not every edition", () => {
    const book = {
      id: 1,
      title: "The Great Gatsby",
      contributions: [{ author: { name: "F. Scott Fitzgerald" }, contribution: "Author" }],
      editions: [
        { users_count: 900, contributions: [{ author: { name: "Jake Gyllenhaal" }, contribution: "Narrator" }] },
        { users_count: 200, contributions: [{ author: { name: "Tim Robbins" }, contribution: "Narrator" }] },
        { users_count: 100, contributions: [{ author: { name: "Anthony Heald" }, contribution: "Narrator" }] },
      ],
    };
    expect(toMetadata(book, "F Scott Fitzgerald - The Great Gatsby 2026 Tim Robbins MP3 64k").narrators).toEqual(["Tim Robbins"]);
    // Nothing named: the most popular edition.
    expect(toMetadata(book, "F Scott Fitzgerald - The Great Gatsby").narrators).toEqual(["Jake Gyllenhaal"]);
    expect(toMetadata(book).narrators).toEqual(["Jake Gyllenhaal"]);
  });

  it("treats a missing contribution role as Author", () => {
    const meta = toMetadata({ id: 1, title: "X", contributions: [{ author: { name: "Anon" }, contribution: null }] });
    expect(meta.authors).toEqual(["Anon"]);
    expect(meta.narrators).toEqual([]);
  });
});
