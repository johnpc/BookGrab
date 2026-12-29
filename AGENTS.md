# BookGrab — guide for coding agents (and humans)

BookGrab is a small Next.js app: search MyAnonyMouse (MAM) and Usenet (via
Prowlarr) for ebooks and audiobooks, send a result to Transmission (MAM) or
SABnzbd (Usenet) with one click, and turn finished Usenet audiobooks into one
tagged m4b. Read this file before changing anything; it is the contract for
how the codebase works and how changes are proven.

## Ground rules

1. **There is no such thing as a flaky test.** CI must pass reliably. If a test
   fails intermittently, the test or the app has a race, and the race gets
   fixed. Never add retries, `waitForTimeout`, or "retry on failure" to make
   a test pass. Playwright and Vitest are configured with `retries: 0`; keep
   it that way.
2. **Tests never touch the real MAM, Transmission, Prowlarr, SABnzbd or
   Hardcover.** CI and `npm run test:e2e` use the mock backend in `tests/mock/`
   (see below). The only real external binary tests run is `ffmpeg`. The real MAM session is
   IP-bound: using the production token from another machine will fail with
   403, and triggering a session refresh from another machine would re-bind
   production to that machine's IP. Do not copy the production token anywhere.
3. **Every behaviour change ships with a test** (unit for pure logic, e2e for
   anything a user sees) and must pass `npm run check` before it is pushed.
4. **State is explicit.** User-visible lifecycles are modelled as
   discriminated unions with reducers in `src/state/`. Do not reintroduce
   `isLoading` + `error` + `hasSearched` style boolean soups; add a state or
   event to the relevant machine instead.
5. **The URL is the source of truth for the search UI** (`q`, `sort`, `type`,
   `lang`, `page`). New view options go in the URL too, so deep links,
   refresh, back/forward and agent-driven navigation keep working.
6. Keep type checking strict. `next build` fails on type errors on purpose;
   do not re-enable `ignoreBuildErrors`.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Next dev server against the real backend (`.env.local`) |
| `npm run dev:mock` | Dev server against the mock backend, no credentials needed |
| `npm run lint` / `npm run typecheck` | ESLint 10 flat config / `tsc --noEmit` |
| `npm test` | Vitest unit tests (`tests/unit`) |
| `npm run build` | Production build (Turbopack, `output: standalone`) |
| `npm run test:e2e` | Playwright against the standalone build + mock backend |
| `npm run check` | Everything above, in CI order |
| `npm run start:mock` | Standalone production server against the mock backend |
| `npm run mock-backend` | Just the mock MAM + Transmission server on :4010 |

Node 26 (`.nvmrc`); Node 22.12+ works. Playwright browsers:
`npx playwright install chromium`.

## Architecture

```
src/
  app/                 Next 16 App Router
    page.tsx           Suspense boundary → <HomeClient/>
    layout.tsx         metadata, viewport, theme boot script, PWA registration
    api/search         GET  one MAM page + Usenet hits: { books, hasMore, totalResults, backends }
    api/grab           POST MAM link → Transmission, Usenet link → SABnzbd
    api/mam-keepalive  POST refresh (and rotate) a MAM session
    api/status         GET  readiness + configuration summary (no secrets)
    api/metrics        GET  Prometheus text exposition; 404 unless METRICS_TOKEN set, 401 without the bearer
  components/          Presentational components, CSS classes from globals.css
    HomeClient.tsx     The page: URL ⇄ state, wires hooks to components
  hooks/
    useBookSearch.ts   Search controller: fetch loop, abort, dispatch to reducer
    useGrabs.ts        Grab controller: per-book state map + localStorage
  state/               Explicit state machines (pure reducers, unit tested)
  lib/                 Server libs (MAM, Transmission, Prowlarr, SABnzbd, Hardcover, token) + pure helpers
    metrics.ts         Optional prom-client registry (globalThis singleton), timedFetch, record* helpers; all no-ops without METRICS_TOKEN
    post-download.ts   SABnzbd job queue: poll, assemble m4b / move, retry, give up safely
    m4b/plan.ts        Pure: classify files, order, chapters, tags, FFMETADATA (unit tested, no ffmpeg)
    m4b/assemble.ts    Runs ffprobe/ffmpeg for a plan (tested with real ffmpeg)
  contexts/            SettingsProvider: user token, session, theme, language
tests/
  unit/                Vitest
  e2e/                 Playwright specs (desktop + mobile projects)
  mock/                Fake MAM + Transmission backend and fixtures
scripts/start-standalone.mjs  Runs .next/standalone like the Docker image
```

### Error contract

Every `/api/*` error body is `{ error, code, hint? }` with `code` one of
`BAD_REQUEST | MAM_NOT_CONFIGURED | MAM_AUTH | MAM_UPSTREAM |
TRANSMISSION_UPSTREAM | USENET_NOT_CONFIGURED | USENET_UPSTREAM |
SABNZBD_UPSTREAM | INTERNAL` (`src/types/index.ts`); `/api/metrics` alone adds
`NOT_FOUND` (404, metrics disabled) and `UNAUTHORIZED` (401, bad bearer token).

**Degraded is not an error.** `/api/search` asks MAM and Usenet in parallel.
If one fails and the other answers, the response is HTTP 200 with the failure
in `backends.<source>` (`{ configured, ok, error, code, hint }`); the client
turns that into a `BackendWarning` and shows the other source's results. Only
when every configured backend fails does the route return an error. Throw `AppError`
from `src/lib/api-error.ts`; routes convert it with `errorResponse`. The UI
keys its recovery actions off `code` (e.g. `MAM_AUTH` → "Open settings") and
shows the server `hint` verbatim when there is one, so make hints actionable
("create a new ASN-locked session on MAM", not "check the logs").

Upstream failures are HTTP **503, never 502/504**: Cloudflare fronts the
production deployment and replaces an origin 502/504 with its own plain-text
`error code: 502` page, which hid the JSON body and surfaced in Safari as
"The string did not match the expected pattern". On the client, always read
responses with `readApiResponse` (`src/lib/read-api-response.ts`), never
`response.json()`: a non-JSON body becomes an `ApiError` with the client-only
code `UNREACHABLE`.

### Environment

| Variable | Purpose |
| --- | --- |
| `MAM_TOKEN` | Seed MAM session (`mam_id`). Once `MAM_TOKEN_FILE` exists it is ignored. |
| `MAM_TOKEN_FILE` | Where rotated tokens persist (Docker: `/data/mam_token`). |
| `TRANSMISSION_URL` | Transmission RPC endpoint. |
| `AUDIOBOOK_DESTINATION_PATH` / `EBOOK_DESTINATION_PATH` | Download dirs by category. |
| `MAM_BASE_URL` | MAM origin (default `https://www.myanonamouse.net`). Tests point it at the mock. |
| `MAM_SEEDBOX_URL` | Dynamic-seedbox keepalive URL. Tests point it at the mock. |
| `MAM_KEEPALIVE_DISABLED` | `true` disables the 12-hourly server keepalive (tests). |
| `AUDIOBOOK_COPY_PATH` / `EBOOK_COPY_PATH` | Optional. Finished downloads are copied (never moved) here. |
| `TRANSMISSION_PATH_MAP` | `remote=local[,…]` translating Transmission's download dirs to paths BookGrab can read. |
| `COPY_QUEUE_FILE` / `COPY_POLL_INTERVAL_MS` | Pending-copy queue file (Docker: `/data/copy-queue.json`) and poll interval (default 30 s). |
| `PROWLARR_URL` / `PROWLARR_API_KEY` / `PROWLARR_INDEXER_IDS` | Usenet search. Enabled Usenet indexers are auto-discovered (cached 5 min) unless ids are given. |
| `SABNZBD_URL` / `SABNZBD_API_KEY` / `SABNZBD_CATEGORY` | Usenet downloads (category default `books`). NZBs are uploaded with `addfile`, never `addurl`. |
| `SABNZBD_PATH_MAP` | SABnzbd's completed paths → BookGrab's, like `TRANSMISSION_PATH_MAP`. Destination dirs are translated through `TRANSMISSION_PATH_MAP`. |
| `HARDCOVER_API_KEY` / `HARDCOVER_URL` | Metadata for finished audiobooks. Tests point the URL at the mock. |
| `FINALIZE_M4B` / `FFMPEG_PATH` / `FFPROBE_PATH` | `false` moves Usenet audiobooks as-is. Binaries default to `ffmpeg`/`ffprobe` on PATH. |
| `DOWNLOAD_QUEUE_FILE` / `DOWNLOAD_POLL_INTERVAL_MS` | Pending SABnzbd jobs (Docker: `/data/download-queue.json`), poll interval (falls back to the copy interval). |
| `METRICS_TOKEN` | Optional. Enables Prometheus metrics; `GET /api/metrics` needs `Authorization: Bearer <token>`. Unset = no registry, no collection, 404. |

## State machines

All machines live in `src/state/` as discriminated unions + reducers. UI
components expose the current state as `data-*` attributes so tests and
agents read state directly instead of inferring it from text.

### Search (`state/search.ts`, driven by `hooks/useBookSearch.ts`)

```
idle ─SEARCH_STARTED→ searching ─PAGE_RECEIVED(hasMore)→ streaming ─PAGE_RECEIVED…→
                           │                                  │
                           ├─PAGE_RECEIVED(!hasMore)──────────┴─SEARCH_COMPLETED→ ready
                           └─SEARCH_FAILED───────────────────────────────────────→ error (keeps partial books)
```

- Every event carries a `requestId`; events from a superseded search are
  ignored, and the controller aborts the old fetch. A newer search always wins.
- Pages render as they arrive (`streaming`) with a real progress bar.
- `MAX_RESULTS = 500` caps the fetch loop; `ready.truncated` tells the UI to say so.
- Sort and type filter are applied client-side over the loaded set, so they
  are instant and cause no refetch (unless truncated, where the server order
  matters and the search re-runs).
- `warnings: BackendWarning[]` on `streaming | ready | error`, one per failed
  backend (`PAGE_RECEIVED.backends`); shown as `[data-testid=backend-warning][data-source|data-code]`
  with "Open settings" for `MAM_AUTH`/`MAM_NOT_CONFIGURED`, "Try again" otherwise.
- Usenet hits arrive with the first page only (`start=0`); later pages are MAM.
  Sort `seeds` keeps MAM (real seeders) ahead of Usenet (grabs); other sorts mix.
- Observable: `.app[data-search-status]`, `[data-testid=search-status][data-status|data-loaded|data-total]`,
  `[data-testid=book-card][data-source=mam|usenet]`.

### Grab (`state/grab.ts`, driven by `hooks/useGrabs.ts`)

```
idle ─GRAB_STARTED→ sending ─GRAB_SUCCEEDED→ added | duplicate
                        └─GRAB_FAILED→ error ─GRAB_RESET→ idle
```

- Keyed by book id and owned by the page, so paging/filtering never forgets a
  grab. `added`/`duplicate` persist in localStorage (`bookgrab.grabbed`, max 500).
- `added`/`duplicate` carry `client: transmission | sabnzbd` so the card can say
  "Sent to SABnzbd". The request body is `GrabRequest` (`downloadUrl, source,
  category, title, author, releaseTitle`); `torrentUrl` is still accepted.
- Observable: `[data-testid=book-card][data-grab-status]`, `[data-testid=grab-button][data-status]`.

### MAM session for a user token (`state/session.ts`, in `SettingsContext`)

```
unknown ─CHECK_STARTED→ checking ─CHECK_SUCCEEDED→ active
                            └─CHECK_FAILED→ error
any ─TOKEN_CLEARED→ unknown
```

Checked when a token is saved and every 55 minutes while a tab is open.
Observable: `[data-testid=session-status][data-status]`.

### Server MAM token (`lib/mam-token.ts`, `lib/mam-session.ts`)

Precedence: request header `x-mam-token` (user) → `MAM_TOKEN_FILE` → `MAM_TOKEN`
seed. The server refreshes its own session 30 s after boot and every 12 h,
persisting each rotated `mam_id` atomically. On a 403 during search it refreshes
once and retries. User-supplied tokens are never persisted or rotated.

### Copy on complete (`lib/copy-completed.ts`)

A new (non-duplicate) grab is queued by torrent hash in `COPY_QUEUE_FILE` when
a copy dir is set for its category. `instrumentation.ts` polls Transmission
(`torrent-get`) and `fs.cp`s each torrent at 100% from its download dir (mapped
through `TRANSMISSION_PATH_MAP`) into the copy dir, never overwriting and never
moving. Failures retry 5 times, then count as `failed`. The queue is a file
because route handlers and instrumentation do not share module state.
Observable: `/api/status` → `copy: { enabled, pending, copied, failed }`.
Mock: `POST /__mock/complete` marks added torrents 100% (default 50%).

### Usenet downloads (`lib/post-download.ts`, `lib/m4b/`)

A Usenet grab fetches the NZB from Prowlarr server-side (the API key is
stripped from `downloadUrl` before it reaches the browser and re-added here;
only `PROWLARR_URL` `/<id>/download` links are accepted), uploads it to
SABnzbd (`addfile`, category `SABNZBD_CATEGORY`, job name "Author - Title")
and queues `{ nzoId, category, title, author, releaseTitle, key }` in
`DOWNLOAD_QUEUE_FILE`. `key` (the download link) makes a second grab of the
same release a `duplicate`.

The poller asks SABnzbd `queue` + `history` for every queued id:

```
queued ──Completed──▶ finish ──ok──▶ finalized (SABnzbd history entry deleted)
   │                     └──error──▶ retry (3×) ──▶ raw files moved to the library, failed++
   └──Failed / missing──▶ failed++ (lastError says why)
```

`finish` for an audiobook (when `FINALIZE_M4B` and ffmpeg): `assembleM4b` →
`planM4b` (pure) decides `remux | concat-copy | concat-encode`, chapters (one
per file, or the single file's own), tags (`buildTags`: title/album, artist/
album_artist, composer = narrator, date, genre, description, series as
`series`/`series-part`/`grouping`/`movement_name`, `media_type=2`) and the
library name `<Author> - <Title>`. Metadata comes from Hardcover
(`lookupBook`: cleaned release name first, then title+author; `rankHits`
skips summaries/study guides and requires the hit's title to be in the
query), else from the files' own tags, else the release name. Output is
written as `.part` then renamed; an existing folder gets ` (2)`. Ebooks (and
audiobooks without ffmpeg) are moved as-is. Observable: `/api/status` →
`downloads: { pending, finalized, failed, lastError }`, `finalizeM4b`.

### Metrics (`lib/metrics.ts`, `app/api/metrics/route.ts`)

Off by default: `isMetricsEnabled()` is `!!process.env.METRICS_TOKEN`, and while it
is false no registry exists and every `record*` call returns at once. With a
token, one prom-client `Registry` lives on `globalThis.__bookgrabMetrics`
(route modules, the instrumentation hook and libs may be instantiated more than
once; they must share the counters) with `collectDefaultMetrics()`.

Every metric is declared in `metrics.ts`; the names, label values and buckets
are a contract with the dashboards that read them and are listed in
`docs/architecture.md`. Rules: snake_case, unit suffix, `_total` on counters,
label values are fixed enums (never ids, titles or user names). All five
upstream clients fetch through `timedFetch(dependency, …)`, which records
`bookgrab_upstream_requests_total{dependency,outcome}` and the duration
histogram; `classifyStatus`/`classifyError` are pure and unit tested
(Transmission's 409 handshake is passed as `treatAsOk`). Business counters sit
where the outcome is known: `/api/search` (per source, `degraded` when that
source failed but the other answered), `/api/grab`, the copy and download
pollers (`downloads_completed`, `queue_depth`), `assembleM4b`, `lookupBook`,
and `refreshMamSession`, which sets `bookgrab_mam_session_ok` to 0 on any
failed refresh of the server's own token (IP mismatch, invalid session,
unreachable) and back to 1 on success.

`GET /api/metrics` (Node runtime) is 404 when disabled, 401 unless
`Authorization: Bearer <METRICS_TOKEN>` matches in constant time, else the text
exposition. The token is never logged. The e2e suite runs without a token;
metrics are covered by `tests/unit/metrics*.test.ts`.

### Theme (`lib/theme.ts`)

`system | dark | light` in localStorage (`bookgrab.theme`), applied to
`<html data-theme>` by an inline script before first paint. CSS custom
properties in `globals.css` carry both palettes.

### URL ⇄ view state (`components/HomeClient.tsx`)

`/?q=dune&sort=size&type=audiobook&lang=all&page=2`. Defaults are omitted
(`sort=seeds`, `type=all`, `page=1`). `lang` falls back to the saved preference
(`bookgrab.lang`, default `en` = English only). Rapid successive updates build
on a pending-params ref, never on the stale render snapshot.

### Service worker (`public/sw.js`)

Navigations are network-first (offline fallback), `/api/*` is never
intercepted, hashed static assets are cache-first. Bump `CACHE_VERSION` when
the strategy changes; `/sw.js` is served with `no-store`.

## Mock backend (`tests/mock/`)

`mock-backend.mjs` is a dependency-free Node HTTP server imitating MAM's
`loadSearchJSONbasic.php`, `dynamicSeedbox.php` and Transmission RPC
(including the 409 session-id handshake). Fixtures are real, sanitised MAM
responses. Behaviour is keyed on the query so tests are deterministic:

| Query | Behaviour |
| --- | --- |
| `project hail mary` | 20 fixture rows, 8 languages, both categories (10 English) |
| `dune` | 338 generated English rows → 17 pages |
| `nothing here` | 0 results |
| `slow …` | answered after 1.5 s |
| `gated …` | held until `POST /__mock/release` |
| `boom …` | MAM returns HTTP 500 |
| anything else | 7 generated rows; download links contain the query |

Usenet (Prowlarr): `project hail mary` → 4 fixture releases (3 audiobooks
incl. one `[M4B]`, 1 EPUB; grabs 9556 / 6913 / 754 / 3120); `usenetboom …`
anywhere in the query → Prowlarr HTTP 500; `nothing here` / `dune` → none;
anything else → 2 generated releases. NZB download links containing `nzbfail`
→ 403. SABnzbd: `addfile` records a job (name containing `sabfail` is refused);
`POST /__mock/sab-complete` writes two real mp3s + cover into
`E2E_SAB_COMPLETE/<job>` and marks every job Completed (`{ fail: true }` →
Failed). Hardcover: queries containing "hail mary" find Project Hail Mary
(Andy Weir, narrator Ray Porter). Tests delete `E2E_DOWNLOAD_QUEUE_FILE` in
`beforeEach` so duplicate detection starts clean.

Torrents: adding the same link twice → `torrent-duplicate`; a link containing
`fail` → `unrecognized info`. Tokens: `mock-token` (any `-rN` rotation) is valid,
`wrong-type` → "Incorrect session type", anything else → 403.
`GET /__mock/state`, `POST /__mock/reset`. Because this state is shared,
Playwright runs with `workers: 1`.

## Verifying UI changes

Unit + e2e are the gate, but also look at the result: `E2E_VIDEO=1 npm run
test:e2e` records every test; `npx playwright show-report` opens traces.
Deploys go to `bookgrab.jpc.io` (Docker image `mrorbitman/bookgrab`, built by
CI on `main`).

## Next.js docs for this exact version

Version-matched docs are bundled in `node_modules/next/dist/docs/` (start at
`index.md`). Prefer them over web search when touching framework behaviour.
