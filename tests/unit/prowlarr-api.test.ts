import { describe, expect, it } from "vitest";
import {
  cleanReleaseName,
  detectFormat,
  formatBytes,
  isAllowedNzbUrl,
  looksNonEnglish,
  mapProwlarrRelease,
  parseReleaseName,
  parseUsenetCategories,
  stripApiKey,
  type ProwlarrRelease,
} from "@/lib/prowlarr-api";

// Real release names seen on NZBgeek / Nzb.su / altHUB.
describe("cleanReleaseName / parseReleaseName", () => {
  it("reads scene-style dotted names", () => {
    expect(parseReleaseName("Pierce.Brown-Red.Rising.04-Iron.Gold.Unabr-64k.[2017]")).toEqual({
      author: "Pierce Brown",
      title: "Iron Gold (Red Rising 04)",
    });
    expect(parseReleaseName("Brandon.Sanderson-Stormlight.Archive.01-The.Way.of.Kings.2010")).toMatchObject({
      author: "Brandon Sanderson",
    });
  });
  it("reads 'Author - Title (Unabr - 64k [2018])'", () => {
    expect(parseReleaseName("Tara Westover - Educated (Unabr - 64k [2018])")).toEqual({
      author: "Tara Westover",
      title: "Educated",
    });
  });
  it("reads 'Title by Author'", () => {
    expect(parseReleaseName("Project.Hail.Mary.by.Andy.Weir")).toEqual({ title: "Project Hail Mary", author: "Andy Weir" });
    expect(parseReleaseName("Fourth.Wing.by.Rececca.Yarros")).toEqual({ title: "Fourth Wing", author: "Rececca Yarros" });
  });
  it("drops scene group suffixes and format noise", () => {
    expect(cleanReleaseName("Andy Weir - Project Hail Mary-AUDiOBOOK-WEB-DK-2023-CRAViNGS")).toBe(
      "Andy Weir - Project Hail Mary",
    );
    expect(parseReleaseName("George Orwell - 1984 (Unabridged)")).toEqual({ author: "George Orwell", title: "1984" });
    expect(cleanReleaseName("Barbara Kingsolver-Demon Copperhead-3MP3CD-DE-2024-FKKAuDiOBooK")).toContain("Demon Copperhead");
  });
  it("keeps a plain title when there is no author pattern", () => {
    expect(parseReleaseName("Lessons.in.Chemistry")).toEqual({ title: "Lessons in Chemistry" });
    expect(parseReleaseName("[M4B] Andy Weir-Project Hail Mary")).toEqual({ author: "Andy Weir", title: "Project Hail Mary" });
  });
});

describe("detectFormat / looksNonEnglish / formatBytes", () => {
  it("finds a format word only as a whole token", () => {
    expect(detectFormat("[M4B] Andy Weir-Project Hail Mary")).toBe("m4b");
    expect(detectFormat("Rebecca Yarros-Fourth Wing [GraphicAudio][m4b]")).toBe("m4b");
    expect(detectFormat("Tara Westover - Educated (Unabr - 64k [2018])")).toBe("");
    expect(detectFormat("Amp3lified")).toBe("");
  });
  it("flags obviously non-English posts", () => {
    expect(looksNonEnglish("Stephen King - Fairy Tale (Ungekürzt)")).toBe(true);
    expect(looksNonEnglish("Barbara Kingsolver-Demon Copperhead-3MP3CD-DE-2024-FKK")).toBe(true);
    expect(looksNonEnglish("Andy Weir - Project Hail Mary-AUDiOBOOK-WEB-DK-2023-CRAViNGS")).toBe(true);
    expect(looksNonEnglish("Tara Westover - Educated")).toBe(false);
  });
  it("formats sizes in decimal units like Prowlarr", () => {
    expect(formatBytes(395978000)).toBe("396.0 MB");
    expect(formatBytes(1834000000)).toBe("1.8 GB");
    expect(formatBytes(0)).toBeNull();
    expect(formatBytes(undefined)).toBeNull();
  });
});

describe("parseUsenetCategories", () => {
  it("maps categories to Newznab ids, both when unspecified", () => {
    expect(parseUsenetCategories("audiobook")).toEqual([3030]);
    expect(parseUsenetCategories("ebook")).toEqual([7020]);
    expect(parseUsenetCategories(null)).toEqual([3030, 7020]);
  });
});

describe("stripApiKey / isAllowedNzbUrl", () => {
  it("removes the Prowlarr API key from download links", () => {
    expect(stripApiKey("http://prowlarr:9696/22/download?apikey=SECRET&link=abc&file=x.nzb")).toBe(
      "http://prowlarr:9696/22/download?link=abc&file=x.nzb",
    );
    expect(stripApiKey("not a url")).toBe("");
  });
  it("only allows Prowlarr download paths on the configured origin", () => {
    const base = "http://prowlarr:9696";
    expect(isAllowedNzbUrl("http://prowlarr:9696/22/download?link=abc", base)).toBe(true);
    expect(isAllowedNzbUrl("http://prowlarr:9696/api/v1/indexer", base)).toBe(false);
    expect(isAllowedNzbUrl("http://evil:9696/22/download?link=abc", base)).toBe(false);
    expect(isAllowedNzbUrl("junk", base)).toBe(false);
  });
});

describe("mapProwlarrRelease", () => {
  const release: ProwlarrRelease = {
    guid: "https://nzbgeek.info/geekseek.php?guid=9f71ec310dcf4265d9852033a29855a8",
    title: "Tara Westover - Educated (Unabr - 64k [2018])",
    size: 395978000,
    grabs: 865,
    indexerId: 22,
    indexer: "NZBgeek",
    publishDate: "2019-01-12T00:00:09Z",
    downloadUrl: "http://prowlarr:9696/22/download?apikey=SECRET&link=abc&file=Tara.nzb",
    infoUrl: "https://nzbgeek.info/geekseek.php?guid=9f71ec310dcf4265d9852033a29855a8",
    protocol: "usenet",
    categories: [{ id: 3000 }, { id: 3030 }],
  };
  it("maps an audiobook release", () => {
    const book = mapProwlarrRelease(release)!;
    expect(book).toMatchObject({
      source: "usenet",
      indexer: "NZBgeek",
      title: "Educated",
      author: "Tara Westover",
      category: "audiobook",
      format: "nzb",
      size: "396.0 MB",
      seeders: 865,
      leechers: 0,
      completed: 865,
      added: "2019-01-12T00:00:09Z",
      releaseTitle: release.title,
    });
    expect(book.id).toMatch(/^nzb-22-[a-z0-9]+$/);
    expect(book.downloadUrl).not.toContain("SECRET");
  });
  it("maps ebook categories and drops torrents", () => {
    expect(mapProwlarrRelease({ ...release, categories: [{ id: 7000 }, { id: 7020 }] })!.category).toBe("ebook");
    expect(mapProwlarrRelease({ ...release, protocol: "torrent" })).toBeNull();
    expect(mapProwlarrRelease({ ...release, downloadUrl: undefined })).toBeNull();
  });
  it("gives the same id to the same guid", () => {
    expect(mapProwlarrRelease(release)!.id).toBe(mapProwlarrRelease({ ...release, grabs: 1 })!.id);
  });
});
