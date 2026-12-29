#!/usr/bin/env node
/**
 * Fake MyAnonyMouse + Transmission + Prowlarr + SABnzbd + Hardcover backend
 * for local development and CI.
 *
 * Deterministic by design: the same request always gets the same answer, so
 * e2e tests can assert exact counts and orderings. No network access needed.
 *
 *   node tests/mock/mock-backend.mjs            # listens on 127.0.0.1:4010
 *   MOCK_PORT=5000 node tests/mock/mock-backend.mjs
 *
 * Endpoints (mirroring the real services):
 *   POST /tor/js/loadSearchJSONbasic.php   MAM search (cookie mam_id must match MOCK_MAM_TOKEN)
 *   GET  /json/dynamicSeedbox.php          MAM keepalive (rotates the cookie like the real thing)
 *   POST /transmission/rpc                 Transmission RPC with the 409 session-id handshake
 *   GET  /__mock/state                     Inspect added torrents / served gated requests
 *   POST /__mock/reset                     Forget added torrents
 *   POST /__mock/complete                  Mark every added torrent 100% downloaded (default 50%)
 *   POST /__mock/release                   Release requests whose query starts with "gated"
 *   GET  /api/v1/indexer, /api/v1/search   Prowlarr (header X-Api-Key must match MOCK_PROWLARR_KEY)
 *   GET  /:indexerId/download              Prowlarr NZB download (a link containing "nzbfail" → 403)
 *   GET|POST /api?mode=...                 SABnzbd (version, addfile, queue, history, history delete)
 *   POST /v1/graphql                       Hardcover (search + book detail for Project Hail Mary)
 *   POST /__mock/sab-complete              Finish every SABnzbd job: writes real mp3s (needs ffmpeg) and
 *                                          marks it Completed; { fail: true } marks them Failed instead;
 *                                          { single: true } writes one m4b and, like SABnzbd, reports the
 *                                          FILE (not the folder) as storage
 *
 * Usenet query behaviours: "project hail mary" → 4 fixture releases (3 audiobooks, 1 epub);
 * "usenetboom …" → Prowlarr HTTP 500; "nothing here" → none; anything else → 2 generated releases.
 *
 * Query behaviours (case-insensitive, after MAM-style sanitising):
 *   "project hail mary"  → the 20-row fixture (8 languages, both categories)
 *   "dune"               → 338 generated rows across 17 pages (English only)
 *   "nothing here"       → zero results
 *   "slow …"             → answered after 1500 ms (loading-state checks)
 *   "gated …"            → held until POST /__mock/release (race checks)
 *   "boom …"             → HTTP 500 from MAM
 *   anything else        → 7 generated rows seeded from the query
 *
 * Torrent behaviours: a torrent added twice reports torrent-duplicate; a
 * download link containing "fail" is refused ("unrecognized info").
 */
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { E2E_DOWNLOADS_ROOT, MOCK_HARDCOVER_KEY, MOCK_PROWLARR_KEY, MOCK_SAB_KEY } from "./env.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.MOCK_PORT ?? 4010);
const HOST = process.env.MOCK_HOST ?? "127.0.0.1";
const TOKEN = process.env.MOCK_MAM_TOKEN ?? "mock-token";
const PER_PAGE = 20;

const fixture = (name) => JSON.parse(readFileSync(join(here, "fixtures", name), "utf8"));
const PHM = fixture("mam-search-project-hail-mary.json");
const DUNE_PAGE = fixture("mam-search-dune-page0.json");
const ORIGIN = `http://${HOST}:${PORT}`;
const USENET_PHM = JSON.parse(
  JSON.stringify(fixture("prowlarr-search-project-hail-mary.json")).replaceAll("__ORIGIN__", ORIGIN).replaceAll("__PROWLARR_KEY__", MOCK_PROWLARR_KEY),
);

// ---------------------------------------------------------------------------
// Datasets
// ---------------------------------------------------------------------------
const hash = (s) => {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return h;
};

/** Expand the 20-row Dune page into 338 deterministic English rows. */
function buildDune() {
  const rows = [];
  for (let i = 0; i < 338; i++) {
    const base = DUNE_PAGE.data[i % DUNE_PAGE.data.length];
    const seeders = Math.max(0, 900 - i * 3 + (hash(`s${i}`) % 7));
    const sizeMiB = 50 + ((hash(`z${i}`) % 2000) / 10);
    rows.push({
      ...base,
      id: String(9_000_000 + i),
      title: i < DUNE_PAGE.data.length ? base.title : `${base.title} (edition ${i})`,
      seeders: String(seeders),
      leechers: String(hash(`l${i}`) % 5),
      times_completed: String(seeders * 3),
      size: sizeMiB >= 1024 ? `${(sizeMiB / 1024).toFixed(1)} GiB` : `${sizeMiB.toFixed(1)} MiB`,
      added: `20${String(10 + (i % 16)).padStart(2, "0")}-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")} 12:00:00`,
      dl: `FIXTURE-DL-${9_000_000 + i}`,
      language: "1",
      lang_code: "ENG",
    });
  }
  return rows;
}
const DUNE = buildDune();

function buildGeneric(query) {
  const seed = hash(query);
  return Array.from({ length: 7 }, (_, i) => {
    const base = PHM.data[(seed + i) % PHM.data.length];
    return {
      ...base,
      id: String(8_000_000 + ((seed + i) % 100000)),
      title: `${query} ${i + 1}`,
      seeders: String(500 - i * 40),
      dl: `FIXTURE-DL-${query.replace(/\s+/g, "-")}-${i}`,
      language: "1",
      lang_code: "ENG",
    };
  });
}

const sanitize = (q) => String(q ?? "").replace(/[?!*"()|@~^$<>=]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

const SIZE_UNITS = { KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3 };
const sizeBytes = (s) => {
  const m = String(s).match(/^([\d.,]+)\s*([KMG]iB)$/i);
  return m ? parseFloat(m[1].replace(/,/g, "")) * SIZE_UNITS[m[2].toUpperCase()] : 0;
};

function sortRows(rows, sortType) {
  const copy = [...rows];
  switch (sortType) {
    case "date":
      return copy.sort((a, b) => b.added.localeCompare(a.added));
    case "size":
      return copy.sort((a, b) => sizeBytes(b.size) - sizeBytes(a.size));
    case "name":
      return copy.sort((a, b) => a.title.localeCompare(b.title));
    case "times_completed":
      return copy.sort((a, b) => Number(b.times_completed) - Number(a.times_completed));
    default:
      return copy.sort((a, b) => Number(b.seeders) - Number(a.seeders));
  }
}

function datasetFor(query) {
  const q = sanitize(query).replace(/^(slow|gated|boom)\s+/, "");
  if (q === "project hail mary") return PHM.data;
  if (q === "dune") return DUNE;
  if (q === "nothing here") return [];
  return buildGeneric(q);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const added = new Set();
// hashString → { name, downloadDir, percentDone }, for torrent-get.
const torrents = new Map();
let gated = [];
let servedGated = 0;
let searchCalls = 0;
let usenetSearchCalls = 0;
let hardcoverCalls = 0;
// nzo_id → { nzoId, name, cat, status, storage, failMessage }
const sabJobs = new Map();
let sabCounter = 0;

const json = (res, status, body, headers = {}) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), ...headers });
  res.end(text);
};

const readBody = (req) =>
  new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });

const cookieToken = (req) => {
  const m = String(req.headers.cookie ?? "").match(/(?:^|;\s*)mam_id=([^;]+)/);
  return m ? m[1] : undefined;
};

const rotate = (token) => {
  const m = token.match(/^(.*?)(?:-r(\d+))?$/);
  return `${m[1]}-r${Number(m[2] ?? 0) + 1}`;
};
const sameSession = (token) => token !== undefined && token.replace(/-r\d+$/, "") === TOKEN;

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------
async function handleSearch(req, res) {
  searchCalls++;
  if (!sameSession(cookieToken(req))) {
    res.writeHead(403, { "Content-Type": "text/html" });
    return res.end("<html>Forbidden</html>");
  }
  let payload = {};
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: "bad json" });
  }
  const tor = payload.tor ?? {};
  const rawQuery = String(tor.text ?? "");
  const q = sanitize(rawQuery);

  if (q.startsWith("boom")) return json(res, 500, { error: "MAM exploded" });

  let rows = datasetFor(rawQuery);
  if (Array.isArray(tor.browse_lang) && tor.browse_lang.length) {
    rows = rows.filter((r) => tor.browse_lang.includes(String(r.language)));
  }
  if (Array.isArray(tor.main_cat) && tor.main_cat.length) {
    rows = rows.filter((r) => tor.main_cat.includes(String(r.main_cat)));
  }
  rows = sortRows(rows, tor.sortType);
  const start = Number(tor.startNumber ?? 0);
  const page = rows.slice(start, start + PER_PAGE);
  const body = { perpage: PER_PAGE, start, data: page, total: page.length, found: rows.length };

  const send = () => json(res, 200, body);
  if (q.startsWith("slow")) return setTimeout(send, 1500);
  if (q.startsWith("gated")) {
    gated.push(() => {
      servedGated++;
      send();
    });
    return;
  }
  send();
}

function handleSeedbox(req, res) {
  const token = cookieToken(req);
  if (token === "wrong-type") return json(res, 200, { Success: false, msg: "Incorrect session type" });
  if (!sameSession(token)) return json(res, 403, { Success: false, msg: "Invalid session" });
  json(res, 200, { Success: true, msg: "No change" }, { "Set-Cookie": `mam_id=${rotate(token)}; Path=/; Max-Age=1296000` });
}

async function handleTransmission(req, res) {
  if (req.headers["x-transmission-session-id"] !== "mock-session") {
    res.writeHead(409, { "X-Transmission-Session-Id": "mock-session" });
    return res.end();
  }
  let body = {};
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { result: "bad json" });
  }
  if (body.method === "torrent-get") {
    const wanted = body.arguments?.ids;
    const found = [...torrents.values()].filter((t) => !Array.isArray(wanted) || wanted.includes(t.hashString));
    return json(res, 200, { result: "success", arguments: { torrents: found } });
  }
  if (body.method !== "torrent-add") return json(res, 200, { result: "method not recognized" });
  const filename = String(body.arguments?.filename ?? "");
  if (filename.includes("fail")) return json(res, 200, { result: "unrecognized info" });
  const key = `${filename}|${body.arguments?.["download-dir"] ?? ""}`;
  const info = { id: added.size + 1, name: filename.split("/").pop(), hashString: hash(filename).toString(16) };
  if (added.has(filename)) return json(res, 200, { result: "success", arguments: { "torrent-duplicate": info } });
  added.add(filename);
  torrents.set(info.hashString, {
    ...info,
    downloadDir: String(body.arguments?.["download-dir"] ?? ""),
    percentDone: 0.5,
  });
  void key;
  json(res, 200, { result: "success", arguments: { "torrent-added": info } });
}

// ---------------------------------------------------------------------------
// Prowlarr
// ---------------------------------------------------------------------------
function usenetDataset(query) {
  const q = sanitize(query);
  if (q.includes("usenetboom")) return "boom";
  if (q === "project hail mary") return USENET_PHM;
  if (q === "nothing here" || q === "dune") return [];
  const seed = hash(q);
  return [0, 1].map((i) => ({
    guid: `https://mock.indexer/${seed}-${i}`,
    size: 400_000_000 + i * 50_000_000,
    grabs: 300 - i * 100,
    indexerId: 22,
    indexer: "NZBgeek",
    title: `Mock Author - ${query} ${i + 1}`,
    publishDate: `2025-0${1 + (i % 9)}-15T12:00:00Z`,
    downloadUrl: `${ORIGIN}/22/download?apikey=${MOCK_PROWLARR_KEY}&link=${q.replace(/\s+/g, "-")}-${i}&file=mock.nzb`,
    infoUrl: `https://mock.indexer/${seed}-${i}`,
    categories: [{ id: 3000 }, { id: 3030 }],
    protocol: "usenet",
  }));
}

function handleProwlarr(req, res, url) {
  if (req.headers["x-api-key"] !== MOCK_PROWLARR_KEY) return json(res, 401, { message: "Unauthorized" });
  if (url.pathname === "/api/v1/indexer") {
    return json(res, 200, [
      { id: 22, name: "NZBgeek", protocol: "usenet", enable: true },
      { id: 20, name: "Nzb.su", protocol: "usenet", enable: true },
      { id: 19, name: "altHUB", protocol: "usenet", enable: false },
      { id: 21, name: "MyAnonamouse", protocol: "torrent", enable: true },
    ]);
  }
  if (url.pathname === "/api/v1/search") {
    usenetSearchCalls++;
    const data = usenetDataset(url.searchParams.get("query") ?? "");
    if (data === "boom") return json(res, 500, { message: "Prowlarr exploded" });
    const cats = url.searchParams.getAll("categories").map(Number);
    const rows = cats.length ? data.filter((r) => r.categories.some((c) => cats.includes(c.id))) : data;
    return json(res, 200, rows);
  }
  json(res, 404, { message: "not found" });
}

function handleNzbDownload(req, res, url) {
  if (url.searchParams.get("apikey") !== MOCK_PROWLARR_KEY) return json(res, 401, { message: "Unauthorized" });
  const link = url.searchParams.get("link") ?? "";
  if (link.includes("nzbfail")) {
    res.writeHead(403, { "Content-Type": "text/html" });
    return res.end("<html>Forbidden</html>");
  }
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="mock" date="1" subject="${link} (1/1)"><groups><group>alt.binaries.mock</group></groups><segments><segment bytes="1" number="1">${link}@mock</segment></segments></file></nzb>`;
  res.writeHead(200, {
    "Content-Type": "application/x-nzb",
    "Content-Disposition": `attachment; filename="${url.searchParams.get("file") ?? "mock.nzb"}"`,
  });
  res.end(body);
}

// ---------------------------------------------------------------------------
// SABnzbd
// ---------------------------------------------------------------------------
async function handleSab(req, res, url) {
  const p = url.searchParams;
  if (p.get("apikey") !== MOCK_SAB_KEY) return json(res, 200, { status: false, error: "API Key Incorrect" });
  const mode = p.get("mode");
  const ids = (p.get("nzo_ids") ?? "").split(",").filter(Boolean);
  if (mode === "version") return json(res, 200, { version: "4.4.1-mock" });
  if (mode === "addfile") {
    const body = await readBody(req);
    if (!body.includes("<nzb")) return json(res, 200, { status: false, nzo_ids: [], error: "no nzb file" });
    const name = p.get("nzbname") ?? "unnamed";
    if (name.includes("sabfail")) return json(res, 200, { status: false, nzo_ids: [], error: "SABnzbd refused it" });
    const nzoId = `SABnzbd_nzo_mock${++sabCounter}`;
    sabJobs.set(nzoId, { nzoId, name, cat: p.get("cat") ?? "*", status: "Downloading", storage: null });
    return json(res, 200, { status: true, nzo_ids: [nzoId] });
  }
  if (mode === "queue") {
    const slots = [...sabJobs.values()]
      .filter((j) => j.status === "Downloading" && (!ids.length || ids.includes(j.nzoId)))
      .map((j) => ({ nzo_id: j.nzoId, filename: j.name, status: j.status, cat: j.cat }));
    return json(res, 200, { queue: { status: slots.length ? "Downloading" : "Idle", slots } });
  }
  if (mode === "history") {
    if (p.get("name") === "delete") {
      const removed = p.get("value") ?? "";
      sabJobs.delete(removed);
      return json(res, 200, { status: true });
    }
    const slots = [...sabJobs.values()]
      .filter((j) => j.status !== "Downloading" && (!ids.length || ids.includes(j.nzoId)))
      .map((j) => ({ nzo_id: j.nzoId, name: j.name, status: j.status, category: j.cat, storage: j.storage, fail_message: j.failMessage ?? "" }));
    return json(res, 200, { history: { noofslots: slots.length, slots } });
  }
  json(res, 200, { status: false, error: `unknown mode ${mode}` });
}

/** Complete every downloading job: real (tiny) mp3s so the app can assemble a real m4b. */
function completeSabJobs(options) {
  let completed = 0;
  for (const job of sabJobs.values()) {
    if (job.status !== "Downloading") continue;
    if (options.fail) {
      job.status = "Failed";
      job.failMessage = "Unpacking failed, archive requires a password";
      completed++;
      continue;
    }
    const safe = job.name.replace(/[\\/:*?"<>|]/g, " ").trim();
    const local = join(E2E_DOWNLOADS_ROOT, "sab", "complete", "books", safe);
    rmSync(local, { recursive: true, force: true });
    mkdirSync(local, { recursive: true });
    const ffmpeg = (args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "pipe" });
    if (options.single) {
      const file = join(local, `${safe.replace(/ /g, ".")}.m4b`);
      ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "aac", "-b:a", "48k", "-metadata", "title=Old Title", "-f", "mp4", file]);
      job.status = "Completed";
      job.storage = `/mock/sab/complete/books/${safe}/${safe.replace(/ /g, ".")}.m4b`;
      completed++;
      continue;
    }
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libmp3lame", "-b:a", "64k", "-metadata", "title=Prologue", join(local, "01 - Prologue.mp3")]);
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=550:duration=1", "-c:a", "libmp3lame", "-b:a", "64k", join(local, "02 - Chapter 1.mp3")]);
    ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=64x64:d=0.1", "-frames:v", "1", join(local, "cover.jpg")]);
    writeFileSync(join(local, "release.nfo"), "mock");
    job.status = "Completed";
    job.storage = `/mock/sab/complete/books/${safe}`;
    completed++;
  }
  return completed;
}

// ---------------------------------------------------------------------------
// Hardcover
// ---------------------------------------------------------------------------
const HARDCOVER_HITS = [
  { id: 687862, title: "SUMMARY AND ANALYSIS OF PROJECT HAIL MARY BY ANDY WEIR", author_names: ["Good Reads Publishing"], users_count: 5, release_year: 2021 },
  { id: 427578, title: "Project Hail Mary", subtitle: "A Novel", author_names: ["Andy Weir"], users_count: 120000, release_year: 2021, has_audiobook: true },
];
const HARDCOVER_BOOK = {
  id: 427578,
  title: "Project Hail Mary",
  subtitle: "A Novel",
  slug: "project-hail-mary",
  release_year: 2021,
  description: "Ryland Grace is the sole survivor on a desperate, last-chance mission.",
  image: { url: `${ORIGIN}/__mock/cover.jpg` },
  cached_tags: { Genre: [{ tag: "Science Fiction" }, { tag: "Space" }] },
  book_series: [],
  contributions: [{ author: { name: "Andy Weir" }, contribution: "Author" }],
  editions: [
    {
      asin: "B08G9PRS1K",
      users_count: 359,
      language: { language: "English" },
      publisher: { name: "Audible Studios" },
      contributions: [
        { author: { name: "Andy Weir" }, contribution: "Author" },
        { author: { name: "Ray Porter" }, contribution: "Narrator" },
      ],
      image: { url: `${ORIGIN}/__mock/cover.jpg` },
    },
  ],
};

async function handleHardcover(req, res) {
  hardcoverCalls++;
  if (req.headers.authorization !== `Bearer ${MOCK_HARDCOVER_KEY}`) return json(res, 401, { errors: [{ message: "unauthorized" }] });
  let body = {};
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { errors: [{ message: "bad json" }] });
  }
  const query = String(body.query ?? "");
  if (query.includes("search(")) {
    const q = sanitize(body.variables?.q ?? "");
    const hits = q.includes("hail mary") ? HARDCOVER_HITS : [];
    return json(res, 200, { data: { search: { results: { hits: hits.map((document) => ({ document })) } } } });
  }
  if (query.includes("books(")) {
    const id = Number(body.variables?.id);
    return json(res, 200, { data: { books: id === 427578 ? [HARDCOVER_BOOK] : [] } });
  }
  json(res, 400, { errors: [{ message: "unknown query" }] });
}

// 1×1 JPEG so the app can embed a "downloaded" cover.
const COVER_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === "POST" && url.pathname === "/tor/js/loadSearchJSONbasic.php") return await handleSearch(req, res);
    if (url.pathname === "/json/dynamicSeedbox.php") return handleSeedbox(req, res);
    if (req.method === "POST" && url.pathname === "/transmission/rpc") return await handleTransmission(req, res);
    if (url.pathname.startsWith("/api/v1/")) return handleProwlarr(req, res, url);
    if (/^\/\d+\/download$/.test(url.pathname)) return handleNzbDownload(req, res, url);
    if (url.pathname === "/api") return await handleSab(req, res, url);
    if (req.method === "POST" && url.pathname === "/v1/graphql") return await handleHardcover(req, res);
    if (url.pathname === "/__mock/cover.jpg") {
      res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": COVER_JPEG.length });
      return res.end(COVER_JPEG);
    }
    if (req.method === "POST" && url.pathname === "/__mock/sab-complete") {
      let options = {};
      try {
        options = JSON.parse((await readBody(req)) || "{}");
      } catch {
        options = {};
      }
      return json(res, 200, { completed: completeSabJobs(options) });
    }
    if (url.pathname === "/__mock/state") {
      return json(res, 200, {
        added: [...added],
        torrents: [...torrents.values()],
        gatedPending: gated.length,
        servedGated,
        searchCalls,
        usenetSearchCalls,
        hardcoverCalls,
        sabJobs: [...sabJobs.values()],
      });
    }
    if (req.method === "POST" && url.pathname === "/__mock/complete") {
      for (const t of torrents.values()) t.percentDone = 1;
      return json(res, 200, { completed: torrents.size });
    }
    if (req.method === "POST" && url.pathname === "/__mock/reset") {
      added.clear();
      torrents.clear();
      gated = [];
      servedGated = 0;
      searchCalls = 0;
      usenetSearchCalls = 0;
      hardcoverCalls = 0;
      sabJobs.clear();
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/__mock/release") {
      const pending = gated;
      gated = [];
      pending.forEach((fn) => fn());
      return json(res, 200, { released: pending.length });
    }
    if (url.pathname === "/health") return json(res, 200, { ok: true });
    json(res, 404, { error: "not found", path: url.pathname });
  } catch (error) {
    json(res, 500, { error: String(error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[mock-backend] MAM + Transmission + Prowlarr + SABnzbd + Hardcover mock listening on ${ORIGIN} (token: ${TOKEN})`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
