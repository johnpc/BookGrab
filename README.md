# BookGrab

> **Disclaimer:** BookGrab is a personal project I built for myself. Support is limited to MyAnonyMouse (MAM) + Transmission, and Usenet via Prowlarr + SABnzbd.

BookGrab is a simple, streamlined web app: search MyAnonyMouse and your Usenet indexers for ebooks and audiobooks and download them with one click. Usenet audiobooks come out the other end as one tagged, chaptered m4b.

![](public/bookgrab.png)

## Why BookGrab?

Most people looking for book automation probably want [Readarr](https://readarr.com/). I built BookGrab because:

1. Readarr requires separate instances for audiobooks and ebooks, which is cumbersome
2. Readarr's author-based interface is too complicated to share with friends and family
3. I wanted a simpler, more direct search-and-download experience

BookGrab does one thing well: search, download with a single click.

## Features

- Search MAM by title, author, narrator, series or tags; results stream in as they load, with a real progress bar
- **Usenet as a second source**: results from every Usenet indexer in your Prowlarr are stitched into the same list (badged by indexer). One-tap download sends the NZB to SABnzbd
- **Degrades, never dies**: if MAM's session is dead (or Prowlarr is down) you get a warning and the other source's results, not an error page
- **Finished Usenet audiobooks become one m4b**: mp3/m4a chapter files are assembled with ffmpeg into a single m4b with chapters, cover art and full tags (title, author, narrator, series, year, genres, description) looked up on [Hardcover](https://hardcover.app) — dropped straight into your audiobook library
- **English only** by default (one tap to include every language); non-English results carry a language badge
- Filter by ebook / audiobook and sort by seeders, newest, size, title or downloads, instantly, without refetching
- One-click send to Transmission with separate download paths for audiobooks and ebooks; the app remembers what you already grabbed and tells you when Transmission already has it
- Optional copy of finished downloads to separate audiobook / ebook directories (copied, not moved)
- Shareable URLs: every search, filter, sort and page is in the address bar, so refresh, back/forward and deep links just work
- Optional per-user MAM token with live session status; otherwise the server's session is used and kept alive automatically
- Dark / light / system theme, installable PWA, mobile-first layout that scales to three columns on desktop

## Getting started

### Prerequisites

- A MyAnonyMouse account and a **dynamic seedbox** session token (MAM → Preferences → Security → create session with "Allow dynamic seedbox IP"), plus a running Transmission client
- and/or **Usenet**: a [Prowlarr](https://prowlarr.com) with Usenet indexers, a running [SABnzbd](https://sabnzbd.org), and (optional) a free [Hardcover API key](https://hardcover.app/account/api) for metadata

Either source works alone; with both, results are stitched together.

### Option 1: Docker Compose (recommended)

```yaml
services:
  bookgrab:
    image: mrorbitman/bookgrab:latest
    container_name: bookgrab
    ports:
      - "3000:3000"
    environment:
      - MAM_TOKEN=your_mam_token_here            # seed only; rotations persist in /data
      - TRANSMISSION_URL=http://your-transmission-server:9091/transmission/rpc
      - AUDIOBOOK_DESTINATION_PATH=/downloads/audiobooks
      - EBOOK_DESTINATION_PATH=/downloads/ebooks
      # Usenet (optional): search through Prowlarr, download with SABnzbd, tag with Hardcover
      - PROWLARR_URL=http://prowlarr:9696
      - PROWLARR_API_KEY=your_prowlarr_api_key
      - SABNZBD_URL=http://sabnzbd:8080
      - SABNZBD_API_KEY=your_sabnzbd_api_key
      - SABNZBD_CATEGORY=books
      - HARDCOVER_API_KEY=your_hardcover_token
      # Metrics (optional): set a secret to enable Prometheus scraping of /api/metrics
      # - METRICS_TOKEN=change-me
    volumes:
      - bookgrab_data:/data                      # keeps the rotated MAM session across restarts
      - /path/to/downloads:/downloads            # Usenet only: BookGrab reads SABnzbd's output and writes the m4b
    restart: unless-stopped
volumes:
  bookgrab_data:
```

```bash
docker compose up -d
```

Open http://localhost:3000. `GET /api/status` reports whether MAM and Transmission are configured.

### Option 2: Docker

```bash
docker run -d --name bookgrab -p 3000:3000 -v bookgrab_data:/data \
  -e MAM_TOKEN=your_mam_token_here \
  -e TRANSMISSION_URL=http://your-transmission-server:9091/transmission/rpc \
  -e AUDIOBOOK_DESTINATION_PATH=/path/to/audiobooks \
  -e EBOOK_DESTINATION_PATH=/path/to/ebooks \
  mrorbitman/bookgrab:latest
```

### Option 3: Run from source

Node 22.12+ (Node 26 recommended, see `.nvmrc`).

```bash
npm install
cp .env.local.example .env.local   # fill in MAM_TOKEN, TRANSMISSION_URL, paths
npm run dev                        # http://localhost:3000
```

No MAM account handy? `npm run dev:mock` runs the app against a built-in fake MAM + Transmission (see below).

### Environment variables

| Variable | Required | Notes |
| --- | --- | --- |
| `MAM_TOKEN` | yes* | MAM `mam_id` session cookie. *Optional if every user supplies their own token in Settings. |
| `MAM_TOKEN_FILE` | no | File where rotated tokens are persisted. The Docker image sets `/data/mam_token`. |
| `TRANSMISSION_URL` | yes | Transmission RPC URL. |
| `AUDIOBOOK_DESTINATION_PATH` | yes | Download directory for audiobooks. |
| `EBOOK_DESTINATION_PATH` | yes | Download directory for ebooks. |
| `AUDIOBOOK_COPY_PATH` / `EBOOK_COPY_PATH` | no | When set, finished downloads of that type are **copied** here (never moved, so seeding continues). BookGrab must be able to read the download dirs and write these dirs. |
| `TRANSMISSION_PATH_MAP` | no | Maps Transmission's paths to BookGrab's when they differ, e.g. `/downloads=/mnt/downloads` (comma-separate several). |
| `COPY_QUEUE_FILE` | no | Where pending copies persist. The Docker image sets `/data/copy-queue.json`. |
| `COPY_POLL_INTERVAL_MS` | no | How often to check Transmission for finished downloads (default 30000). |
| `MAM_BASE_URL`, `MAM_SEEDBOX_URL` | no | Override MAM endpoints (used by tests). |
| `MAM_KEEPALIVE_DISABLED` | no | `true` disables the twice-daily server-side session refresh. |
| `PROWLARR_URL` / `PROWLARR_API_KEY` | no | Usenet search. Every enabled Usenet indexer in Prowlarr is searched (override with `PROWLARR_INDEXER_IDS=22,20`). |
| `SABNZBD_URL` / `SABNZBD_API_KEY` | no | Usenet downloads. BookGrab fetches the NZB from Prowlarr and uploads it to SABnzbd, so SABnzbd never needs to reach Prowlarr. |
| `SABNZBD_CATEGORY` | no | SABnzbd category for BookGrab jobs (default `books`). |
| `SABNZBD_PATH_MAP` | no | Maps SABnzbd's completed-download paths to BookGrab's, same format as `TRANSMISSION_PATH_MAP`. |
| `HARDCOVER_API_KEY` | no | Hardcover token used to tag finished audiobooks (title, author, narrator, series, year, genres, description, cover). Without it, tags come from the files and the release name. |
| `FINALIZE_M4B` | no | `false` moves finished Usenet audiobooks as-is instead of assembling an m4b. Default on; needs `ffmpeg`/`ffprobe` (in the Docker image). |
| `DOWNLOAD_QUEUE_FILE` / `DOWNLOAD_POLL_INTERVAL_MS` | no | Where pending SABnzbd jobs persist (Docker: `/data/download-queue.json`) and how often SABnzbd is polled (default 30000). |
| `METRICS_TOKEN` | no | Enables Prometheus metrics at `GET /api/metrics` for callers sending `Authorization: Bearer <token>`. Unset = nothing collected, endpoint 404. See [Metrics](#metrics-optional). |

### API

| Endpoint | Description |
| --- | --- |
| `GET /api/search?q=…&start=0&sort=seeds&lang=en&category=audiobook` | One MAM page plus (on the first page) every Usenet hit: `{ books, hasMore, totalResults, backends }`. A backend that failed while the other answered is reported in `backends`, not as an error |
| `POST /api/grab` `{ downloadUrl, source, category, title?, author?, releaseTitle? }` | Send a MAM link to Transmission or a Usenet link to SABnzbd: `{ success, message, duplicate, client }` |
| `POST /api/mam-keepalive` | Refresh the MAM session (header `x-mam-token` to check your own) |
| `GET /api/status` | Readiness and configuration summary (never includes secrets) |
| `GET /api/metrics` | Prometheus text exposition; only with `METRICS_TOKEN` set and `Authorization: Bearer <token>` (404 when unset, 401 on a wrong token) |

Errors are always `{ error, code, hint? }`.

### Metrics (optional)

BookGrab can expose Prometheus metrics. They are off unless `METRICS_TOKEN` is set, so
nothing is collected and `/api/metrics` is 404 by default. With a token, Prometheus scrapes
it with a bearer token:

```yaml
scrape_configs:
  - job_name: bookgrab
    scrape_interval: 30s
    metrics_path: /api/metrics
    bearer_token: change-me          # the same value as METRICS_TOKEN
    static_configs:
      - targets: ["bookgrab:3000"]
```

What you get (all `bookgrab_*`, plus Node's `process_*` / `nodejs_*`):

- `bookgrab_searches_total{source,outcome}` and `bookgrab_grabs_total{source,kind,outcome}` — searches and one-click downloads per source (`mam`, `usenet`)
- `bookgrab_downloads_completed_total{source,kind}`, `bookgrab_m4b_assemblies_total{outcome}`, `bookgrab_m4b_assembly_duration_seconds` — what the pollers finished and how long ffmpeg took
- `bookgrab_mam_session_ok` / `bookgrab_mam_session_last_ok_timestamp_seconds` — 1 while the server's MAM session passes its keepalive, 0 after an IP mismatch or an invalid/expired session (alert on this instead of running an external watchdog)
- `bookgrab_upstream_requests_total{dependency,outcome}` and `bookgrab_upstream_request_duration_seconds{dependency}` — every call to MAM, Prowlarr, SABnzbd, Transmission and Hardcover, classified `ok | client_error | server_error | timeout | network_error`
- `bookgrab_hardcover_lookups_total{outcome}`, `bookgrab_queue_depth{queue}`, `bookgrab_build_info{version}`

The full list with label values and bucket boundaries is in [docs/architecture.md](docs/architecture.md#metrics-optional).
The token is only ever compared (constant-time), never logged.

## Development

```bash
npm run lint        # ESLint
npm run typecheck   # tsc --noEmit
npm test            # unit tests (Vitest)
npm run build       # production build
npm run test:e2e    # Playwright e2e against the production build + mock backend
npm run check       # all of the above, in CI order
```

### Testing philosophy

**There is no such thing as a flaky test.** Tests in CI must pass reliably; if one fails intermittently, it has a race, and the race gets fixed. Retries are disabled everywhere and must stay disabled. Tests never need network access or credentials.

### Mock backend

`tests/mock/mock-backend.mjs` is a dependency-free fake of MAM's search and keepalive endpoints, Transmission's RPC, Prowlarr's search/download API, SABnzbd's API and Hardcover's GraphQL, built from real (sanitised) responses. `POST /__mock/sab-complete` "finishes" SABnzbd jobs with real generated mp3s so the m4b assembly runs end to end in CI (ffmpeg is installed there). It is what CI runs against, and what `npm run dev:mock` / `npm run start:mock` use. Query behaviours (`project hail mary`, `dune`, `nothing here`, `slow …`, `gated …`, `boom …`) are documented in [AGENTS.md](AGENTS.md).

### CI

`.github/workflows/ci.yml` runs lint, typecheck, unit tests, the production build and the Playwright suite on every push and pull request, then builds and publishes the multi-arch Docker image on `main` and tags. The image only publishes if every test passed.

### Architecture

[docs/architecture.md](docs/architecture.md) has the system diagram (client → BookGrab →
MAM / Prowlarr / Transmission / SABnzbd / Hardcover / ffmpeg → library) and the metrics
reference. See [AGENTS.md](AGENTS.md) for the code layout, the explicit state machines, and
the rules for changing this codebase.

## Technologies

- Next.js 16 (App Router, Turbopack), React 19, TypeScript
- MyAnonyMouse JSON search API, Transmission RPC
- Vitest, Playwright

## How a Usenet audiobook becomes an m4b

1. SABnzbd finishes the job (unpacks the RARs) into its `books` category folder.
2. BookGrab polls SABnzbd, finds the folder, and probes every audio file with `ffprobe`.
3. Hardcover is asked who the book is (release name first, then the parsed title/author); summaries and study guides are skipped.
4. `ffmpeg` writes one m4b: a single m4b/m4a is remuxed (its chapters kept); several AAC files are concatenated without re-encoding; mp3/flac/ogg are concatenated and encoded to AAC at the source bitrate (48–128 kbps). One chapter per source file, named from its tag or file name. Cover art from the release or Hardcover is embedded.
5. The result lands in `AUDIOBOOK_DESTINATION_PATH/<Author> - <Title>/<Author> - <Title>.m4b` with `cover.jpg`, `desc.txt` and `reader.txt`; SABnzbd's copy and history entry are removed. Ebooks are moved as-is.
6. If assembly fails three times, the raw files are moved to the library instead so nothing is lost; `/api/status` → `downloads.lastError` says why.

## Limitations

- Content sources are MyAnonyMouse (torrents) and whatever Usenet indexers Prowlarr has
- Requires Transmission for MAM downloads and SABnzbd for Usenet downloads
- MAM torrents are left as downloaded (they keep seeding); only Usenet downloads are assembled into m4b
- No library management, just search and download
- A single search loads at most 500 results; refine the query to see more
