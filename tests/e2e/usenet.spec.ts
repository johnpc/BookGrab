import { execFile } from "node:child_process";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { E2E_AUDIOBOOKS, E2E_DOWNLOAD_QUEUE_FILE, E2E_SAB_COMPLETE } from "../mock/env.mjs";
import { cards, failOnConsoleErrors, mock, search, waitForSearch } from "./helpers";

const run = promisify(execFile);

/** The Usenet cards in the Project Hail Mary fixture, by stable id (see mapProwlarrRelease). */
const usenetCards = (page: Parameters<typeof cards>[0]) => page.locator('[data-testid="book-card"][data-source="usenet"]');

type MockState = Awaited<ReturnType<typeof mock.state>> & {
  usenetSearchCalls: number;
  hardcoverCalls: number;
  sabJobs: { nzoId: string; name: string; cat: string; status: string; storage: string | null }[];
};
const state = async (request: APIRequestContext) => (await mock.state(request)) as MockState;
const sabComplete = (request: APIRequestContext, options: { fail?: boolean; single?: boolean } = {}) =>
  request.post(`${mock.origin}/__mock/sab-complete`, { data: options });
const downloads = async (request: APIRequestContext) =>
  ((await (await request.get("/api/status")).json()) as {
    usenetConfigured: boolean;
    sabnzbdConfigured: boolean;
    finalizeM4b: boolean;
    downloads: { pending: number; finalized: number; failed: number; lastError: string | null };
  });

test.beforeEach(async ({ request }) => {
  await mock.reset(request);
  await rm(E2E_AUDIOBOOKS, { recursive: true, force: true });
  await rm(E2E_SAB_COMPLETE, { recursive: true, force: true });
  // The app remembers finished grabs (duplicate detection); each test starts clean.
  await rm(E2E_DOWNLOAD_QUEUE_FILE, { force: true });
});

test.describe("usenet search", () => {
  test("stitches Usenet releases into the MAM list with a source badge and indexer stats", async ({ page, request }) => {
    const assertNoErrors = failOnConsoleErrors(page);
    await page.goto("/?q=project+hail+mary");
    await waitForSearch(page);
    await expect(cards(page)).toHaveCount(14);
    await expect(usenetCards(page)).toHaveCount(4);
    await expect(page.getByTestId("backend-warning")).toHaveCount(0);
    expect((await state(request)).usenetSearchCalls).toBe(1);

    // The [M4B] NZBgeek release: parsed title/author, indexer badge, grabs instead of seeders.
    const m4b = usenetCards(page).filter({ hasText: "9,556" });
    await expect(m4b).toHaveCount(1);
    await expect(m4b.getByTestId("source-badge")).toHaveText("NZBgeek");
    await expect(m4b).toContainText("Project Hail Mary");
    await expect(m4b).toContainText("by Andy Weir");
    await expect(m4b).toContainText("Grabs");
    await expect(m4b).toContainText("M4B");
    await expect(m4b.getByRole("link", { name: "Project Hail Mary" })).toHaveAttribute("href", /nzbgeek\.info/);

    // A release with no format in its name says what it will become.
    const unlabelled = usenetCards(page).filter({ hasText: "6,913" });
    await expect(unlabelled).toContainText("→ M4B");
    await unlabelled.getByTestId("details-toggle").click();
    await expect(unlabelled.getByTestId("details")).toContainText("Release: Project.Hail.Mary.by.Andy.Weir");

    // Type filter counts both sources; the Usenet epub is an ebook.
    await page.getByRole("radio", { name: /Ebooks/ }).click();
    await expect(usenetCards(page)).toHaveCount(1);
    await expect(usenetCards(page)).toContainText("EPUB");

    // Paging through MAM does not re-query Usenet.
    await page.goto("/?q=dune");
    await waitForSearch(page);
    expect((await state(request)).usenetSearchCalls).toBe(2);
    assertNoErrors();
  });

  test("warns and continues when Usenet is down", async ({ page }) => {
    await page.goto("/");
    await search(page, "usenetboom project hail mary");
    await waitForSearch(page);
    const banner = page.getByTestId("backend-warning");
    await expect(banner).toHaveAttribute("data-source", "usenet");
    await expect(banner).toContainText("Usenet is unavailable — showing MyAnonyMouse results only");
    await expect(banner).toContainText("Prowlarr returned 500");
    await expect(cards(page)).toHaveCount(7);
    await expect(usenetCards(page)).toHaveCount(0);
    await expect(page.getByTestId("error-banner")).toHaveCount(0);
  });

  test("the API never leaks the Prowlarr key and only forwards Prowlarr links", async ({ request }) => {
    const res = await request.get("/api/search?q=project+hail+mary");
    const body = (await res.json()) as { books: { source: string; downloadUrl: string }[]; backends: unknown };
    expect(JSON.stringify(body)).not.toContain("mock-prowlarr-key");
    expect(body.books.filter((b) => b.source === "usenet").every((b) => /\/\d+\/download\?/.test(b.downloadUrl))).toBe(true);
    expect(body.backends).toEqual({ mam: { configured: true, ok: true }, usenet: { configured: true, ok: true } });

    const bad = await request.post("/api/grab", {
      data: { downloadUrl: "https://evil.test/22/download?link=x", source: "usenet", category: "audiobook" },
    });
    expect(bad.status()).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "BAD_REQUEST" });
  });
});

test.describe("usenet grab", () => {
  test("sends an NZB to SABnzbd, remembers it, and reports duplicates", async ({ page, request }) => {
    await page.goto("/?q=project+hail+mary");
    await waitForSearch(page);
    const target = usenetCards(page).filter({ hasText: "9,556" });
    const button = target.getByTestId("grab-button");
    await expect(button).toHaveText(/Download/);
    await button.click();
    await expect(target).toHaveAttribute("data-grab-status", "added");
    await expect(button).toHaveText(/Sent to SABnzbd/);

    const jobs = (await state(request)).sabJobs;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ name: "Andy Weir - Project Hail Mary", cat: "books", status: "Downloading" });
    expect((await downloads(request)).downloads.pending).toBe(1);

    // Forget it locally, grab again: BookGrab already knows this release.
    await page.evaluate(() => localStorage.removeItem("bookgrab.grabbed"));
    await page.reload();
    await waitForSearch(page);
    const again = usenetCards(page).filter({ hasText: "9,556" });
    await again.getByTestId("grab-button").click();
    await expect(again).toHaveAttribute("data-grab-status", "duplicate");
    await expect(again.getByTestId("grab-button")).toHaveText(/Already in SABnzbd/);
    expect((await state(request)).sabJobs).toHaveLength(1);
  });

  test("shows the indexer's refusal and allows a retry", async ({ page, request }) => {
    await page.goto("/?q=nzbfail+please");
    await waitForSearch(page);
    const target = usenetCards(page).first();
    await target.getByTestId("grab-button").click();
    await expect(target).toHaveAttribute("data-grab-status", "error");
    await expect(target.getByTestId("grab-message")).toContainText("refused the NZB download");
    await expect(target.getByTestId("grab-button")).toHaveText(/Retry download/);
    expect((await state(request)).sabJobs).toHaveLength(0);
  });
});

test.describe("usenet post-download", () => {
  test("turns a finished SABnzbd audiobook into one tagged m4b in the library", async ({ page, request }) => {
    const before = await downloads(request);
    expect(before.usenetConfigured && before.sabnzbdConfigured).toBe(true);
    test.skip(!before.finalizeM4b, "ffmpeg is not installed on this machine");

    await page.goto("/?q=project+hail+mary");
    await waitForSearch(page);
    await usenetCards(page).filter({ hasText: "6,913" }).getByTestId("grab-button").click();
    await expect(usenetCards(page).filter({ hasText: "6,913" })).toHaveAttribute("data-grab-status", "added");

    // SABnzbd "finishes": the mock writes two mp3 chapters + cover where SABnzbd's books category lands.
    expect((await (await sabComplete(request)).json()).completed).toBe(1);

    await expect.poll(async () => (await downloads(request)).downloads.finalized, { timeout: 20_000 }).toBe(before.downloads.finalized + 1);
    const after = await downloads(request);
    expect(after.downloads.pending).toBe(0);

    // Hardcover named it; ffmpeg assembled it; SABnzbd's copy is gone and so is its history entry.
    const folder = join(E2E_AUDIOBOOKS, "Andy Weir - Project Hail Mary");
    const file = join(folder, "Andy Weir - Project Hail Mary.m4b");
    expect((await stat(file)).size).toBeGreaterThan(1000);
    expect((await readdir(folder)).sort()).toEqual(["Andy Weir - Project Hail Mary.m4b", "cover.jpg", "desc.txt", "reader.txt"]);
    await expect(readdir(E2E_SAB_COMPLETE)).resolves.toEqual([]);
    expect((await state(request)).sabJobs).toHaveLength(0);
    expect((await state(request)).hardcoverCalls).toBeGreaterThanOrEqual(2);

    const { stdout } = await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_chapters", "-show_streams", file]);
    const probed = JSON.parse(stdout) as {
      format: { tags: Record<string, string> };
      chapters: { tags: { title: string } }[];
      streams: { codec_type: string; codec_name: string; disposition: { attached_pic: number } }[];
    };
    expect(probed.format.tags).toMatchObject({
      title: "Project Hail Mary",
      artist: "Andy Weir",
      album: "Project Hail Mary",
      composer: "Ray Porter",
      genre: "Science Fiction/Space",
      date: "2021",
    });
    expect(probed.chapters.map((c) => c.tags.title)).toEqual(["Prologue", "Chapter 1"]);
    expect(probed.streams.find((s) => s.codec_type === "audio")?.codec_name).toBe("aac");
    expect(probed.streams.find((s) => s.codec_type === "video")).toMatchObject({ codec_name: "mjpeg", disposition: { attached_pic: 1 } });
  });

  test("a single-file job (SABnzbd reports the file, not the folder) is remuxed and retagged", async ({ page, request }) => {
    const before = await downloads(request);
    test.skip(!before.finalizeM4b, "ffmpeg is not installed on this machine");
    await page.goto("/?q=project+hail+mary");
    await waitForSearch(page);
    await usenetCards(page).filter({ hasText: "9,556" }).getByTestId("grab-button").click();
    await expect(usenetCards(page).filter({ hasText: "9,556" })).toHaveAttribute("data-grab-status", "added");
    expect((await (await sabComplete(request, { single: true })).json()).completed).toBe(1);

    await expect.poll(async () => (await downloads(request)).downloads.finalized, { timeout: 20_000 }).toBe(before.downloads.finalized + 1);
    const file = join(E2E_AUDIOBOOKS, "Andy Weir - Project Hail Mary", "Andy Weir - Project Hail Mary.m4b");
    const { stdout } = await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file]);
    const probed = JSON.parse(stdout) as { format: { tags: Record<string, string> }; streams: { codec_type: string; codec_name: string }[] };
    expect(probed.format.tags).toMatchObject({ title: "Project Hail Mary", artist: "Andy Weir", composer: "Ray Porter" });
    expect(probed.streams.filter((s) => s.codec_type === "audio")).toEqual([expect.objectContaining({ codec_name: "aac" })]);
    // The whole job folder is gone, not just the file.
    await expect(readdir(E2E_SAB_COMPLETE)).resolves.toEqual([]);
  });

  test("a failed SABnzbd job is counted and explained", async ({ page, request }) => {
    const before = await downloads(request);
    await page.goto("/?q=project+hail+mary");
    await waitForSearch(page);
    await usenetCards(page).filter({ hasText: "754" }).getByTestId("grab-button").click();
    await expect(usenetCards(page).filter({ hasText: "754" })).toHaveAttribute("data-grab-status", "added");
    await sabComplete(request, { fail: true });
    await expect.poll(async () => (await downloads(request)).downloads.failed).toBe(before.downloads.failed + 1);
    expect((await downloads(request)).downloads.lastError).toContain("archive requires a password");
  });
});
