# BookGrab architecture

BookGrab sits between a client (a browser, or the Cadence apps' book discovery) and the
download stack. Searches fan out to MyAnonyMouse and Prowlarr; grabs go to Transmission
(torrents) or SABnzbd (NZBs); finished Usenet audiobooks are tagged with Hardcover
metadata and assembled by ffmpeg into one m4b in the library.

```mermaid
flowchart LR
  cadence[Cadence / browser]
  bookgrab[BookGrab]
  mam[MyAnonyMouse]
  prowlarr[Prowlarr]
  sabnzbd[SABnzbd]
  transmission[Transmission]
  hardcover[Hardcover]
  ffmpeg[ffmpeg / ffprobe]
  library[(Audiobook / ebook library)]

  cadence -->|GET /api/search, POST /api/grab| bookgrab
  bookgrab -->|search JSON, torrent link| mam
  bookgrab -->|Usenet search, NZB download| prowlarr
  bookgrab -->|torrent-add, torrent-get| transmission
  bookgrab -->|addfile, queue + history| sabnzbd
  bookgrab -->|GraphQL: title, author, narrator, series, cover| hardcover
  bookgrab -->|probe + concat + tag| ffmpeg
  transmission -->|finished torrent copied| library
  ffmpeg -->|one chaptered m4b| library
  sabnzbd -->|ebooks moved as-is| library
```

| Edge | Carries | Where in the code |
| --- | --- | --- |
| cadence → bookgrab | `GET /api/search` (one MAM page + Usenet hits), `POST /api/grab`, `GET /api/status` | `src/app/api/*` |
| bookgrab → mam | search (`loadSearchJSONbasic.php`), session keepalive (`dynamicSeedbox.php`) | `src/lib/mam-api.ts`, `src/lib/mam-session.ts` |
| bookgrab → prowlarr | indexer list, Usenet search, NZB download (API key re-added server-side) | `src/lib/prowlarr-api.ts` |
| bookgrab → transmission | `torrent-add` for MAM links, `torrent-get` to detect finished torrents | `src/lib/transmission-api.ts`, `src/lib/copy-completed.ts` |
| bookgrab → sabnzbd | `addfile` upload, `queue`/`history` polling, history delete | `src/lib/sabnzbd-api.ts`, `src/lib/post-download.ts` |
| bookgrab → hardcover | GraphQL search + book detail for tags | `src/lib/hardcover.ts` |
| bookgrab → ffmpeg | `ffprobe` every file, `ffmpeg` concat/remux with chapters, cover, tags | `src/lib/m4b/assemble.ts` (plan in `plan.ts`) |
| → library | copied torrents, assembled m4b, ebooks moved as-is | `AUDIOBOOK_*` / `EBOOK_*` paths |

## Metrics (optional)

Set `METRICS_TOKEN` and `GET /api/metrics` serves Prometheus text exposition to callers
presenting `Authorization: Bearer <METRICS_TOKEN>`. Without the variable nothing is collected
and the route is 404. Every outbound call in the diagram goes through one `timedFetch`
wrapper (`src/lib/metrics.ts`), which is where `bookgrab_upstream_*` come from.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `bookgrab_build_info` | gauge (=1) | `version` | package.json version |
| `bookgrab_searches_total` | counter | `source` ∈ mam, usenet; `outcome` ∈ ok, error, degraded | one per backend asked; `degraded` = this backend failed but the other answered (HTTP 200 with a warning), `error` = every backend failed |
| `bookgrab_grabs_total` | counter | `source`; `kind` ∈ audiobook, ebook; `outcome` ∈ ok, duplicate, error | `POST /api/grab` results (malformed requests are not counted) |
| `bookgrab_downloads_completed_total` | counter | `source`, `kind` | finished downloads detected by the copy poller (mam) and the post-download poller (usenet) |
| `bookgrab_m4b_assemblies_total` | counter | `outcome` ∈ ok, error | m4b assemblies |
| `bookgrab_m4b_assembly_duration_seconds` | histogram | | buckets 10 30 60 120 300 600 1200 |
| `bookgrab_hardcover_lookups_total` | counter | `outcome` ∈ matched, unmatched, error | one per `lookupBook` query |
| `bookgrab_mam_session_ok` | gauge | | 1 when the last check/refresh of the server's MAM session succeeded, else 0 (also 0 when MAM was unreachable); 0 until the first check ~30 s after boot |
| `bookgrab_mam_session_last_ok_timestamp_seconds` | gauge | | unix time of the last successful check |
| `bookgrab_upstream_requests_total` | counter | `dependency` ∈ mam, prowlarr, sabnzbd, transmission, hardcover; `outcome` ∈ ok (2xx/3xx), client_error (4xx), server_error (5xx), timeout, network_error | every outbound HTTP request; Transmission's 409 session handshake counts as ok |
| `bookgrab_upstream_request_duration_seconds` | histogram | `dependency` | buckets 0.05 0.1 0.25 0.5 1 2.5 5 10 30 |
| `bookgrab_queue_depth` | gauge | `queue` ∈ copy, download | pending items, refreshed whenever a queue file is read or written |

Plus prom-client's default `process_*` and `nodejs_*` metrics.
