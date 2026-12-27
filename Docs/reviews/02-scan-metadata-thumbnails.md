# Scanning, Metadata & Thumbnails — Review

Scope: `src/services/scanner.js`, `metadata.js`, `hashing.js`, `imagedecode.js`, `thumbnails.js`, `geocode.js`, `rollups.js`, `src/db/schema.sql`, `src/db/database.js`, `src/config.js`, scan/SSE routes in `src/api/server.js`, scan progress UI in `public/js/app.js` (plus `importer.js` / `project.js` where they feed the scanner). Reviewed against the working tree on `ux-improvements`.

Claims marked **(verified)** were reproduced with throwaway Node scripts against the real modules, using temp directories only.

## How it works today

- **Discovery** (`scanner.js:61-90`) walks the base folder recursively and serially. It skips dot-folders, `node_modules` and nested projects, and calls `stat` on every file whose extension is in `config.formats.ALL_IMAGES` (JPEG/PNG/WebP/HEIC/8 RAW types). If a directory can't be read, it is skipped without any notice (`:67-69`).
- **Purge first** (`:176-188`): any DB row of *this directory_id* whose path wasn't found on disk becomes `status='missing'`. Rows are never deleted.
- **Classification** (`:207-220`): a file whose path, size and mtime all match its row is skipped. Everything else is queued as `update` (known path) or `new`.
- **Compute** (`:227-242`, `mapLimit` with up to 8 lanes): each file is read once into a buffer, then hashed, run through EXIF/`sharp` metadata, and both thumbnail tiers are rendered from it. No DB writes happen in this phase.
- **Apply** (`:247-281`): runs serially and in disk order, but only **after every file has been computed**. New files first try to claim a `missing` row with the same content hash (move detection).
- **Hashing** (`hashing.js`): for JPEG it hashes from SOS onward, for PNG/WebP it hashes the core chunks only, so metadata rewrites keep the same identity. Other formats get a full-file SHA-256.
- **Dates** (`metadata.js:115-165`): DateTimeOriginal, then CreateDate, then DateTime. The offset comes from EXIF `OffsetTime*`, else `round(lon/15)`, else the host offset captured at process start. With no EXIF date, it falls back to a date in the file name, then to mtime. `date_taken` is stored as UTC and `tz_offset` is stored next to it.
- **Geocoding**: a bundled 3.3 MB set of simplified country polygons (outer rings only), checked by ray-casting and returning the first bbox+polygon hit (`geocode.js:55-67`).
- **Thumbnails** are keyed by content hash: MICRO 150 px and PREVIEW 800 px are made at scan time, and LARGE 2048 px is rendered on demand for HEIC/RAW. HEIC goes through the optional WASM `heic-decode`; RAW uses the largest embedded JPEG. LRU eviction against a 1 GB cap runs only at the end of a scan (`thumbnails.js:193-218`).
- **Progress**: there is one job at a time (`server.js:46-69`) on an SSE bus with a late-subscriber snapshot. `app.js:391-409` maps phases to a status bar and shows a "Done — N new, M moved, K couldn't be read" toast.

## Strengths

- The ingest path is well thought through: one read per file feeds hash, metadata and thumbnails; MICRO is derived from the decoded PREVIEW; DB writes are serialized; and the metadata-invariant hash lets in-app tag write-back skip a re-index.
- Purge-before-move ordering plus hash re-association handles renames and moves inside a project without losing tags.
- Fallback dates record their source in `date_source` (`filename` or `file`), and the lightbox shows "estimated" (`app.js:213-216`). That is the right kind of transparency.
- Robustness details are already handled: SSE terminal snapshots for late subscribers, polling fallback, stale `scanning` reset on open, the MAX_PATH-safe thumbnail write, and optional HEIC support with graceful degradation.

## Suggestions

### SM-1 — Capture times are shown and bucketed in UTC, not the photo's local time
- **Category:** Bug
- **Impact:** High · **Effort:** M
- **Problem:** `date_taken` is correctly stored as UTC (`metadata.js:158-160`), but every consumer treats it as if it were wall-clock time:
  - `fmtDate` and `fmtTime` force `timeZone: 'UTC'` (`public/js/app.js:49-55`). They are used by the tile badge (`app.js:195`) and the lightbox (`app.js:233`).
  - Day keys use `date_taken.slice(0,10)` (`public/js/timeline.js:119`, `src/services/exportvideo.js:77`). Year/month/day filters and the calendar use `substr(date_taken,…)` (`src/api/queries.js:20-22, 104, 129-144`). Rollups use `getUTCFullYear/Month` (`rollups.js:12-21`), and week keys use `getUTCDay` (`segments.js:71-75`).
  - **(verified)** The demo photo `Tokyo Japan Adventure 2025/IMG_1000.jpg` has `DateTimeOriginal 2025:03:21 09:00:00`. It is stored as `2025-03-21T00:00:00Z` / `+09:00`, and the UI displays **00:00**.
  - So every user outside UTC sees shifted times. West-of-UTC users see evening photos filed under the next day. Year and month filters, rollups and the calendar disagree with what the camera recorded around midnight and at New Year.
- **Proposal:**
  - Add a `date_local TEXT` column holding the wall-clock `YYYY-MM-DDTHH:MM:SS`. Set it at ingest from the parsed EXIF or filename components; for mtime, use `date_taken + tz_offset`.
  - Backfill it on open with SQL alone, using `date_taken` + `tz_offset`. This is the same pattern as `backfillMissingDates`.
  - Use `date_local` for all display, day/week/month/year bucketing, filters, the calendar and rollups. Keep `date_taken` (UTC) for ordering, gap and τ maths, and keyset cursors.
  - Add a single test that pins "Tokyo 09:00 shows 09:00".
- **Open questions:** Should the UI ever offer "show in my current timezone"? Recommendation: no. Photo apps conventionally show the local time at the place the photo was taken.

### SM-2 — Moving or copying a project folder duplicates every photo
- **Category:** Bug
- **Impact:** High · **Effort:** M
- **Problem:** The README promises "copy the folder and the catalog goes with it", but `photos.file_path` and `directories.path` are absolute (`scanner.js:71,94-97`). After a move, `getOrCreateDirectory(newBase)` creates a **new** directory row. The purge only looks at rows `WHERE directory_id = <new id>` (`scanner.js:176-178`), so the old rows are never marked missing, and no hash re-association happens. **(verified)** I scanned project A (2 photos), copied it to B, deleted A, opened B and refreshed. The result was **4 active rows**: 2 ghosts with dead `A\…` paths (still carrying all tags) and 2 fresh untagged copies. The thumbnails look identical because they are hash-keyed, so the user just sees every photo twice. The same thing happens when a drive letter changes or a mapped drive is reached through a UNC path. Separately, `thumbnail_cache.file_path` is absolute too, so after a move `enforceLruEviction` can't `stat` any row and silently never evicts (`thumbnails.js:200-206`).
- **Proposal:**
  - Store `file_path` relative to the project base, or at least make the scanner project-scoped. In project mode there is one base, so the purge should cover **all** rows (or every row whose directory path is no longer under the base), not just `directory_id = dir.id`.
  - On `activate()` (`project.js:51-63`), detect "stored base ≠ current base" and rewrite path prefixes in one transaction before anything else runs.
  - Derive thumbnail paths from `thumbFile(hash, tier)` instead of storing them.
  - Add a regression test for exactly the copy-then-rescan flow above.
- **Open questions:** Should non-project `scan-cli` paths stay absolute? A relative-path schema migration is the cleaner long-term fix, while prefix rewriting is the smaller one.

### SM-3 — An unreadable subfolder or network hiccup silently "deletes" photos, and missing photos are invisible
- **Category:** Reliability / UX
- **Impact:** High · **Effort:** S–M
- **Problem:** `discover()` swallows `readdir` errors (`scanner.js:66-69`) and per-file `stat` errors (`:84`). A transient SMB error, a permission change or a sleeping NAS share therefore looks exactly like "these files were deleted": the purge marks the whole subtree `missing` (`:180-187`) and the photos vanish from every view. The completion toast doesn't mention it either, because it reports only new, moved and failed (`app.js:400-406`). `stats().missing` is computed (`queries.js:113`) but no UI reads it. Missing rows are never pruned, so their tags and LRU budget linger forever.
- **Proposal:**
  1. Collect the directories that failed to read during discovery. Exclude rows under those prefixes from the purge, and report them in the summary as `unreachable: [...]`.
  2. Add a circuit breaker: if discovery finds 0 files (or fewer than X% of the active rows) but the DB has many active rows, skip the purge and warn ("Folder looks empty or unreachable — nothing was removed").
  3. Show the missing count in the done-toast and the sidebar ("23 photos not found"), with actions **Rescan**, **Show them** and **Remove from catalog**.
- **Open questions:** Should missing rows be auto-pruned after N successful scans, or only by the user? Recommendation: user-initiated only.

### SM-4 — EXIF orientation is ignored for dimensions, and orientation-only edits keep stale thumbnails
- **Category:** Bug
- **Impact:** High · **Effort:** S
- **Problem:**
  - `width`/`height` come from `sharp().metadata()` (`metadata.js:123-127`), which reports **stored** pixel dimensions. **(verified)** A 400×300 JPEG with Orientation=6 is stored as `400 × 300`, while its rendered thumbnail is `150 × 200`.
  - `tileAspect()` (`app.js:175-179`) therefore sizes most rotated phone/camera portraits as landscape tiles, and `object-fit: cover` (`styles.css:168`) crops off the top and bottom of the face. The lightbox "Dimensions" row is wrong too.
  - Separately, the JPEG hash starts at SOS (`hashing.js:27-42`). **(verified)** Changing only the Orientation tag leaves the hash unchanged, and thumbnails are keyed by hash and reused if present (`thumbnails.js:96-100`). So rotating a photo in Windows Photos or Lightroom never updates its thumbnail.
  - `/api/thumb/:id` is served with `max-age=86400` (`server.js:257`), so even regenerated thumbnails stay stale in the browser for a day.
  - RAW dimensions likely come from the TIFF IFD0 preview rather than the sensor size. This is worth checking with a real NEF/CR2.
- **Proposal:**
  - Swap width/height when `orientation >= 5`. Sharp ≥0.34 also exposes `metadata().autoOrient`, which can be used directly.
  - For RAW/HEIC, take the dimensions from the decoded preview or from EXIF `ExifImageWidth/Height`.
  - Make the thumbnail key `${hash}_o${orientation}_${tier}`, or fold orientation into the key.
  - Version thumbnail URLs (`?v=<hash8><orientation>`) so `max-age` can become `immutable`.
  - Backfill: a one-off pass on open that swaps the stored dims where `orientation >= 5`.

### SM-5 — Scan results aren't transparent: per-file errors break the bar, and the summary hides most of what happened
- **Category:** UX
- **Impact:** High · **Effort:** S–M
- **Problem:**
  - Each failed file emits `{phase:'error'}` (`scanner.js:250,279`). `updateScanBar` doesn't handle that phase, so it falls through to `label = evt.phase` with `pct = 0` (`app.js:393`). The bar flashes the raw word "error" at 0%, and the late-subscriber snapshot can show the same thing (`server.js:51` stores it as `lastEvent`).
  - The done toast omits `updated`, `missing` and "nothing changed".
  - Thumbnail failures are swallowed (`scanner.js:232-234` `.catch(() => ({}))`, `thumbnails.js:107,120`), which produces blank tiles with no count. That includes every HEIC when the optional `heic-decode` isn't installed.
  - Files with unsupported extensions (.tif, .gif, .avif, .mp4/.mov, other RAWs such as .nrw/.pef/.srw) are skipped silently (`scanner.js:54-58`, `config.js:114-121`), even though `isBrowserNative` already lists gif/avif/bmp (`imagedecode.js:100`).
  - Discovery shows only "Looking for photos…" with no count. On a 50k-file NAS this can take minutes.
  - There is no ETA and no cancel.
- **Proposal:**
  - Keep a bounded `issues[]` list in the summary (`{path, stage: read|decode|thumbnail|db, reason}`). Persist the last scan report in a small `scan_runs` table, and add a "Details" link on the toast.
  - Count `thumbnailFailed` separately, and add a one-time hint like "120 HEIC photos need the HEIC decoder".
  - Report `ignored: {'.mp4': 340, '.tif': 12}`.
  - Emit `discovery` progress with a running `found` count. Add rate and ETA to `ingest`.
  - Handle `error` in `updateScanBar` by incrementing a visible counter instead of replacing the label.
  - Add cancellation through an `AbortSignal` that `mapLimit` checks between items. Combined with SM-8, a cancel would keep the work already committed.
- **Open questions:** Do you want first-class video indexing (poster frame via the already-bundled ffmpeg), or just honest "ignored" reporting for now? Should TIFF/AVIF/GIF simply be added? sharp reads them, so it is near-free.

### SM-6 — Timezone inference is DST-blind and coarse; better signals are already in the file
- **Category:** Bug / Feature
- **Impact:** Med-High · **Effort:** S (DST fix) – M (GPS/country)
- **Problem:**
  - `config.system.tzOffsetMinutes` is captured **once at startup** (`config.js:130`) and applied to photos from any date. The mtime fallback (`metadata.js:106`) and the host fallback (`:151`) therefore use the winter offset for summer photos, or the other way round. With SM-1 fixed, a July screenshot scanned in December would display an hour off.
  - The GPS fallback `round(lon/15)` (`:150`) ignores political zones and DST. For example, Spain at lon −3.7 gets +00:00 instead of +01/+02. India gets +05:00 instead of +05:30, and western China gets +05 instead of +08.
  - EXIF `GPSDateStamp`/`GPSTimeStamp` are true UTC and are present in most geotagged photos, but they are never read. Those two tags would give the exact offset.
  - A trip shot on a phone (with offset) plus a camera (no offset, no GPS) gets the camera frames shifted by the home offset, so the interleaving and grouping are wrong.
- **Proposal:**
  - Resolve the offset in this order: (1) `OffsetTime*`. (2) `round15(wall − GPS UTC)` when GPS time exists. (3) A country→zone table for single-zone countries via the already-computed `country_code` (a small static map). (4) Neighbour inference: borrow the offset from the nearest-in-time photo with a known offset within ±12 h. (5) The DST-aware host offset for *that* instant: `-new Date(y,mo-1,d,h,mi,s).getTimezoneOffset()`, or `-new Date(mtimeMs).getTimezoneOffset()` for mtime.
  - Record `tz_source` alongside `date_source`.
  - Feature follow-up: a "Shift times for this camera/selection by ±h" tool for camera clocks left on home time.
- **Open questions:** Should a bundled tz-boundary dataset (~1 MB) be added for multi-zone countries, or is the country table plus neighbour inference enough?

### SM-7 — The offline geocoder misses major coastal cities and mislabels enclaves
- **Category:** Bug
- **Impact:** Med-High · **Effort:** S–M
- **Problem:**
  - The polygons are simplified outer rings, and the first hit wins (`geocode.js:59-65`). **(verified)** `countryForCoord` returns **null** for Manhattan/Times Square, the Statue of Liberty, SF Embarcadero, Miami, Istanbul, Hong Kong, Venice, Monaco, Santorini, Capri and the Maldives (7 of 40 major cities sampled).
  - It returns **ZA for Maseru** (Lesotho is a hole in ZA, and ZA comes first in the file), and **IT for the Vatican and San Marino** (no VA/SM/MC entries at all).
  - These are among the most-photographed places, and a null country also removes the flag, the country filter and trip labels.
- **Proposal:**
  1. Sort countries by bbox area ascending, so enclaves and small states win before their surrounding country.
  2. When nothing matches, use the nearest polygon edge within ~30 km (point-to-segment distance, with the bbox expanded by the same margin). This fixes harbours, beaches, boats and the simplification error.
  3. Add the missing microstates.
  4. Re-geocode existing rows on open when the dataset version changes. This needs no file I/O; store `dataset.generated` in a `meta` table.
- **Open questions:** Is a city/region level worth bundling (for example GeoNames cities15000, ~2 MB gzipped) for labels like "Kyoto, Japan"? It would also sharpen the trip naming that other features rely on.

### SM-8 — Big first imports show nothing until the very end, and a crash loses all DB work
- **Category:** Performance / UX / Reliability
- **Impact:** High · **Effort:** M
- **Problem:** Phase 3c (DB apply) starts only after *every* file has been read, hashed and thumbnailed (`scanner.js:227-247`). For a 50k-photo or RAW-heavy first import, the timeline stays empty for the whole run, which could be an hour on a NAS. If the app is closed or crashes at 95%, nothing is in the catalog. The thumbnails survive on disk, but every file must be re-read and re-hashed. Each insert also auto-commits individually, because 3c isn't wrapped in a transaction.
- **Proposal:**
  - Process `toProcess` in ordered chunks of about 200 files, or about 2 s of work. For each chunk, run `mapLimit` over it, then apply the chunk serially inside one `db.transaction`, then emit `{phase:'batch', added…}`.
  - Disk order is preserved across chunks, so move re-association stays deterministic.
  - Rebuild rollups at the end as today. Add a throttled UI refresh (for example every 10 s) so photos appear while the scan runs.
- **Open questions:** Should the UI auto-refresh during a scan, or show a "N new photos — show" pill to avoid moving content under the user?

### SM-9 — Thumbnail tiers don't match the grid, and the 1 GB cap is far below a 50k library
- **Category:** Performance
- **Impact:** High · **Effort:** M
- **Problem:**
  - The justified grid loads the 800 px **PREVIEW** for every tile (`app.js:191`) at a 180 px row height, while MICRO is 150 px *wide* (`config.js:52-59`), too small for 180 px rows. PREVIEW is sized by width, so a portrait PREVIEW is 800×1067.
  - At roughly 80–150 KB per PREVIEW, 50k photos are about 4–7 GB, against a 1 GB cap (`config.js:105`).
  - The scan renders every PREVIEW, and then `enforceLruEviction` deletes most of them in one go (`scanner.js:287`). The grid then re-renders them on demand from the originals, which on a NAS or for RAW means seconds per tile.
  - Eviction ignores tier (MICRO can go before LARGE), makes about 100k synchronous `statSync` calls on the event loop (`thumbnails.js:200-206`), double-counts files shared by duplicate photos, and runs only at scan end. On-demand LARGE renders therefore grow unbounded between scans.
  - When an `update` changes the hash, `recordThumbnails` overwrites the row's `file_path` (`thumbnails.js:132`), so the old-hash files are orphaned and never deleted.
- **Proposal:**
  - Make the tiers grid-shaped: GRID = fit-inside 360×360 (q72, about 20–30 KB, covers 2× DPR at 180 px rows), and VIEW = fit-inside 1600 (lazy, cacheable).
  - Exempt GRID from eviction. At 50k × 25 KB it is about 1.2 GB, which is the product's core asset.
  - Apply the cap to VIEW/LARGE only, store `bytes` in `thumbnail_cache` instead of stat-ing, and run eviction after on-demand renders too (debounced).
  - Add a "thumbnail cache" line in settings with size and a clear button.
- **Open questions:** Should the cache cap be configurable per project, and should the default scale with free disk space?

### SM-10 — Invalid or implausible EXIF dates are trusted, and "DateTime" is treated as the capture date
- **Category:** Bug
- **Impact:** Med · **Effort:** S
- **Problem:**
  - `parseExifDateString` accepts any digits (`metadata.js:51-58`). The common unset-clock value `0000:00:00 00:00:00` becomes `Date.UTC(0,-1,0)`, which is **1899-11-30** **(verified)**, and such photos sort to the start of the timeline. Reset-clock values like 2000-01-01 or 1970, and future dates, are also accepted.
  - The chain falls back to `DateTime` (IFD0 ModifyDate, `:148`). That is the *edit/export* time (for example Lightroom exports), but it is labelled `date_source='exif'` with no "estimated" note.
  - `SubSecTimeOriginal` is ignored, so bursts taken in the same second order arbitrarily.
- **Proposal:**
  - Validate the components (month 1–12, valid day, year 1990…now+1, mirroring `dateFromFilename` at `:75-76`). If validation fails, fall through to the filename or mtime fallbacks.
  - Tag DateTime-only dates as `date_source='exif-modified'`, and show them with the "estimated" note.
  - Add the subseconds to `date_taken` milliseconds.
  - Backfill: re-run the date logic for rows with `date_taken < '1990'`.

### SM-11 — A moved file keeps stale metadata, and there are no scanner tests
- **Category:** Bug
- **Impact:** Med · **Effort:** S
- **Problem:**
  - When a new path claims a missing row by hash, `reassignMove` updates only the path, name, folder, size and mtime (`scanner.js:199-202, 261-268`). The freshly computed `item.rec` is thrown away.
  - Because the hash is metadata-invariant, "fix the date or GPS in another tool, then file it into a folder" leaves the old date, GPS, country, orientation and camera in the catalog permanently. The new mtime and size will match on the next scan, so it is skipped.
  - `directory_id` isn't updated either (this matters for multi-root and CLI scans).
  - `findMissingByHash` has `LIMIT 1` with no `ORDER BY`, so the choice among duplicate missing rows is arbitrary.
  - There is no test covering purge, update, move or reactivate at all. The test list has hashing, metadata parsers and state guards, but no scanner test.
- **Proposal:**
  - On a move, apply `UPDATE_PHOTO_META` with `item.rec` (the cost is already paid), plus the new path and `directory_id`.
  - Order candidates with `ORDER BY (file_name = @file_name) DESC, id`.
  - Add `test/scanner.test.js` with temp-dir fixtures covering rename, move + EXIF edit, delete → missing → restore (reactivate), content edit (update) and the SM-2 relocation.

### SM-12 — Thumbnail writes aren't atomic, and on-demand renders are unbounded
- **Category:** Reliability / Performance
- **Impact:** Med · **Effort:** S
- **Problem:**
  - `writeEncoded` writes the target in place (`thumbnails.js:65-69`), and `thumbReady` treats any non-empty file as good (`:44-46`). A crash or kill mid-write leaves a truncated JPEG that is **never** regenerated, which shows as a half-grey tile.
  - Two concurrent requests for the same tier, such as a grid tile plus a timeline cover (`timeline.js:186`) or a duplicate photo, both render and both write the same path, and one can serve the other's partial file.
  - `resolveThumbnail` (`:174-190`) has no concurrency limit. Scrolling a grid of not-yet-rendered HEIC/RAW photos fires dozens of parallel full-file reads (50 MB+ each), plus WASM decodes at about 48 MB RGBA each.
- **Proposal:**
  - Write to `out + '.tmp-<pid>-<n>'` and then `fsp.rename` (atomic on the same volume).
  - Keep an in-flight `Map<outPath, Promise>` for de-duplication.
  - Gate on-demand renders behind a small semaphore (2–4), prioritising GRID over LARGE.
  - On open, sweep `*.tmp-*` leftovers.

### SM-13 — Big scans block the server's event loop
- **Category:** Performance
- **Impact:** Med · **Effort:** M
- **Problem:** The comment says the compute phase is "pure I/O… on the threadpool" (`scanner.js:222-225`), but much of it runs on the main thread:
  - SHA-256 over the whole buffer is synchronous (`hashing.js:18-19, 117`). That is about 250 GB of hashing for 50k × 5 MB.
  - Both exifr passes are JS (`metadata.js:131-142`), and the RAW `indexOf` scan is JS as well (`imagedecode.js:44-57`).
  - `discover()` calls `fs.existsSync` per directory (`scanner.js:78`) and `stat`s files one at a time. On SMB that is minutes of serial round-trips.
  - LRU eviction is synchronous `statSync` × rows.
  - `SCAN_CONCURRENCY` goes up to 8 (`config.js:66`), but libuv's default pool is 4 threads, shared by `fs` reads and sharp jobs. During a scan the UI's own thumbnail and API requests queue behind ingest.
- **Proposal:**
  - Run hash + exifr in a `worker_threads` pool, passing the buffer as a transferable.
  - Set `UV_THREADPOOL_SIZE` early in `src/index.js` / `electron/main.js` (for example `max(8, cpus)`).
  - Parallelise discovery `stat`s (about 16 in flight) and make the nested-project check async.
  - Optionally merge the two exifr parses into one `reviveValues:false` pass.
- **Open questions:** Is a "pause scan while the user is actively scrolling" priority mode worth it, or is a worker pool enough?

### SM-14 — Duplicates and RAW+JPEG pairs are indexed as separate photos with no way to see or collapse them
- **Category:** Feature
- **Impact:** Med · **Effort:** M
- **Problem:**
  - Identical content (same `content_hash`) gets a separate active row each time. This happens when the same folder is imported twice, because import always copies into a fresh `"<name> (n)"` subfolder (`importer.js:50-59, 87`), or when a user has backup copies.
  - Photographers' `IMG_0001.CR2` + `IMG_0001.JPG` pairs appear twice side by side.
  - `config.scanning.DUPLICATE_STRATEGY` (`config.js:60`) is defined but never read.
  - The hash index already exists (`schema.sql:86`), so duplicate detection is a cheap `GROUP BY content_hash HAVING COUNT(*) > 1`.
- **Proposal:**
  - Report "N exact duplicates" in the scan summary, and add a "Duplicates" review view (keep one, remove the others from the catalog).
  - During import, skip files whose hash already exists in the project (an opt-out checkbox).
  - Stack same-folder, same-stem RAW+JPEG pairs under a `stack_id`. Show the JPEG, badge it "RAW+JPG", and let the RAW supply the metadata if the JPEG lacks it.
- **Open questions:** Should the duplicate check at import time hash *before* copying? That costs one extra read of the source, but saves disk space.

## Quick wins

High impact, small effort:

- **SM-4**: swap dims for orientation ≥5, add orientation to the thumbnail key, version thumbnail URLs.
- **SM-3**, steps 1–2: don't purge under unreadable folders, plus the empty-discovery circuit breaker, plus the missing count in the toast.
- **SM-5**, partial: handle `error` in `updateScanBar`; show updated, missing and thumbnail-failure counts in the done-toast; add a discovery count.
- **SM-6**, DST part: use the per-instant host offset instead of `config.system.tzOffsetMinutes`.
- **SM-10**: validate EXIF date components; don't trust `0000:00:00`.
- **SM-11**: apply `item.rec` on a move. This is a one-line change to use `UPDATE_PHOTO_META`, plus a scanner test file.
- **SM-12**: tmp + rename for thumbnail writes, plus in-flight de-duplication.
- **SM-7**, steps 1–2: sort enclaves first, plus a nearest-edge fallback.
