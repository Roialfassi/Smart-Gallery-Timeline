# Slideshow & MP4 Export — Review

Scope: `public/js/slideshow.js`, `src/services/exportvideo.js`, export routes/SSE in
`src/api/server.js`, the slideshow markup (`public/index.html:152-180`), its styles
(`public/css/styles.css:292-323`), and the job plumbing in `public/js/app.js`.
I reviewed the working tree on `ux-improvements`.

## How it works today

- **Which photos are included:** this is decided only by the sidebar filters
  (`app.js:131` `activeFilters()`). The slideshow fetches `/api/sequence`, which returns
  every matching photo oldest-first with no cap (`server.js:367-373`). There is no
  date-range filter in `buildFilters` (`queries.js:16-38`), so a Timeline group (a trip)
  can't be turned into a slideshow.
- **In-app slideshow:** two stacked `<img>` elements swap an `.active` class, and CSS fades
  opacity over 0.8s (`slideshow.js:93-113`, `styles.css:300`). It shows the PREVIEW
  thumbnail (800px wide). A caption shows the folder name, the date and the country. A
  `setTimeout` loop advances at 1–6 s per photo (`slideshow.js:149-158`). It loops forever.
- **Map:** a Leaflet map `flyTo`s each geotagged photo with a fixed 1.1s duration and a
  zoom that only ever increases (`slideshow.js:126`). It draws the track, breaking it at
  jumps over 80 km. When no photo has GPS, the map pane is hidden (`slideshow.js:50`).
- **Export start:** `POST /api/export/mp4 {filters, secondsPerPhoto}` starts one export
  at a time (`server.js:498-505`). Progress comes over the SSE bus `/api/export/stream`,
  which sends a snapshot on connect so a late subscriber still sees a fast failure
  (`server.js:79-103`, `app.js:310-350`).
- **Frame building:** `exportMp4` loads the matching photos **and keeps the first 80**
  (`exportvideo.js:40`). For each photo, sharp builds a 1280×720 PNG: the photo is fitted
  inside 720×680 on the left, and an SVG "Journey" panel is drawn on the right showing all
  points, line segments and the current point. Without GPS the photo fills the frame
  (`exportvideo.js:89-112`). Frames go to `os.tmpdir()/sgt-export-*`.
- **Encoding:** ffmpeg runs with `-framerate 1/secs -i frame_%05d.png -c:v libx264 -r 30
  -pix_fmt yuv420p` plus a redundant scale/pad (`exportvideo.js:201-217`). The output is
  written straight to `<project>/.smartgallery/export.mp4`, replacing the previous video.
  The temp folder is removed in a `finally`. ffmpeg is found lazily: first the bundled
  `ffmpeg-static`, then `where`/`which` on PATH (`exportvideo.js:124-142`).
- **Music:** `exportMp4({music})` can mix one audio file using `-shortest`
  (`exportvideo.js:206,213`). Nothing in the app ever passes it (see SE-4).
- **Finished export:** the panel shows a download link and a `<video>` preview, both
  pointing at `/api/export/download` (`slideshow.js:205-210`, `server.js:526-531`).
  Switching project is blocked while an export runs (`server.js:112-115`).
- I checked the bundled ffmpeg 6.1.1 with a 3-frame test at `-framerate 0.5 -r 30`. It
  produced exactly 6.00 s, so the last photo is **not** cut short. On a synthetic image,
  building one frame took about 50 ms as a PNG file and about 32 ms as a raw buffer. Frame
  building is not the bottleneck today.

## Strengths

- The job model is solid: one job at a time and a project lock while it runs. The terminal
  snapshot handles late subscribers, and the client falls back from SSE to polling. A test
  covers the "fails instantly" case (`test/state-guards.test.js:77`).
- ffmpeg is spawned without a shell, using an absolute path, so project paths with spaces
  are safe. A missing ffmpeg is reported before any frames are built.
- Without GPS, the slideshow and the export still work. The map pane is dropped instead
  of showing an empty map.
- The temp folder is always removed (`finally`), and a newer load replaces an older one
  (`loadSeq`).

## Suggestions

### SE-1 — Bug: the export silently keeps only the first 80 photos
- **Category:** Bug
- **Impact:** High · **Effort:** S
- **Problem:** `loadPoints` ends with `.slice(0, 80)` (`exportvideo.js:40`). The
  slideshow plays every photo (`server.js:367-373`), so a user who previews 250 photos and
  clicks Export gets a video of the **oldest 80**. Everything after day 2 or 3 of the trip
  is missing. The success message ("ready — 80 photos", `slideshow.js:207`) never says that
  anything was dropped. The JSDoc ("for the (filtered) geotagged photo set",
  `exportvideo.js:164`) is also stale.
- **Proposal:** Remove the hidden cap. Say before the export how many photos it will
  include and how long the video will be, e.g. "250 photos · 10 min 25 s". If a cap is
  needed for length or time, make it a visible choice: "Use all 250" or "Pick best 60".
  "Pick best" would spread the picks evenly across the trip (round-robin over day or stop
  buckets) instead of cutting off the end. Send `total` and `included` in the progress
  events, and show "60 of 250 photos" in the done state.
- **Open questions:** Is there a maximum video length you want, e.g. 3 minutes for social?
  Should "best" just mean evenly spread for now, or also use signals like sharpness or
  duplicate removal later?

### SE-2 — "Make a video of this trip" from the Timeline
- **Category:** Feature / UX
- **Impact:** High · **Effort:** M
- **Problem:** The only way to choose photos for a slideshow is the sidebar filters (year,
  country, camera, tag, cluster), via `slideshow.js:38` and `app.js:131`. The Timeline's
  main unit, a trip or moment group, can't be used: `buildFilters` has no `from`/`to`
  (`queries.js:16-38`). A trip that crosses countries (Paris → Rome) can't be selected with
  a country filter. Nor can a trip be split from the rest of the same year. The group detail
  header has Back/Newer/Older buttons but nothing like "Play" (`timeline.js:260-263`).
  The user also can't drop a bad photo from the video.
- **Proposal:**
  1. Add `from`/`to` (UTC ISO) to `buildFilters`.
  2. Add **▶ Slideshow** and **🎬 Make video** buttons to the group detail header and the
     card context menu. They set `filters.from/to` (labelled with the group's date range in
     the active-filter chips) and call `switchView('slideshow')`. "Make video" also opens
     the export dialog (SE-5).
  3. In the slideshow, pressing `X` (or an "Exclude" button) toggles the current photo out
     of the video. Keep the excluded IDs per filter set and send them as
     `excludeIds` in the export POST.
- **Open questions:** Should exclusions be saved in the DB (e.g. a `video_exclude` table
  keyed by group) or only last for the session?

### SE-3 — Motion in the MP4: crossfades, Ken Burns, and a route that draws itself
- **Category:** Feature / Performance
- **Impact:** High · **Effort:** L
- **Problem:** The in-app slideshow crossfades, but the MP4 is a series of hard cuts. Each
  photo is one PNG held still for `secondsPerPhoto` (`exportvideo.js:203`). There is no
  zoom or pan, so the result looks like a PowerPoint export rather than a trip video. The
  design (PNG files on disk → `image2` demuxer) can't support per-frame motion: at 30 fps
  it would mean writing about 75 PNGs per photo.
- **Proposal:** Switch to **streaming raw frames into ffmpeg's stdin**:
  `-f rawvideo -pix_fmt rgb24 -s WxH -r 30 -i pipe:0`. With the stdin backpressure
  handled through `proc.stdin.write()`/`'drain'`, this also removes the temp folder and
  its disk use.
  - For each photo: decode once into a raw buffer about 15% larger than the target box.
    Render its panel once (see SE-13).
  - For each output frame: Ken Burns is a sharp `extract` + `resize` on that raw buffer,
    with zoom going 1.00 → 1.08 and an alternating pan direction. Then composite the panel.
  - Crossfades: for the last ~0.5 s of each photo, mix the outgoing and incoming raw
    frames in JS (`out[i] = a[i] + (b[i]-a[i])*t`, about 2.7 MB per 720p frame).
  - Build frames with a small concurrency window (2–4) and write them in order.
  - Expected cost is about 10–20 ms per frame at 720p after the first decode. Measure it
    at 1080p before promising 4K.
  - Simpler alternative if this is too much at first: keep still frames, but build
    per-photo clips with ffmpeg `zoompan`, then `xfade` between them. It is easier to
    start but hard to control together with the side panel.
- **Open questions:** Should Ken Burns be on by default? Should it aim at faces or the
  centre of interest (needs detection), or stay a deterministic gentle drift?

### SE-4 — Bug/Feature: background music can't be used, and when added it would cut the video short
- **Category:** Bug / Feature
- **Impact:** High · **Effort:** M
- **Problem:** The README promises "Optional background-music mixing" (`README.md:191`).
  However, `POST /api/export/mp4` only reads `secondsPerPhoto` and `filters`
  (`server.js:500-503`), and there is no music control in the UI (`index.html:152-176`).
  The `music` option in `exportMp4` (`exportvideo.js:167,206,213`) can't be reached.
  If it were connected, `-shortest` would **cut the slideshow off** whenever the song is
  shorter than the photos. There is also no fade-out at the end, and the music's own
  length is never used to set the pacing.
- **Proposal:**
  - Add a "🎵 Music" picker. In Electron, add a `pick-audio` IPC next to `pick-files`
    (`electron/main.js:129`). In a plain browser, use an upload to the project's
    `.smartgallery/audio/`. On the server, check that the file exists and has an audio
    extension.
  - Read the song's length with `ffmpeg -i` (parse `Duration:`) and offer pacing:
    - **Fit photos to song:** `secondsPerPhoto = duration / N`, kept between 1.5 and 6 s.
    - **Loop song:** `-stream_loop -1` on the audio input.
  - Always cap the output at the video length with `-t <videoDuration>` instead of
    `-shortest`. Add `-af afade=t=out:st=<d-2>:d=2`.
  - Optional stretch: snap cuts to beats from an `ebur128`/onset pass. That is much more
    work, so do fit-to-song first.
- **Open questions:** Should a small royalty-free track ship with the app, so the first
  video has music with no setup?

### SE-5 — Export dialog: aspect ratio, resolution, and a real preview
- **Category:** Feature / UX
- **Impact:** High · **Effort:** M–L
- **Problem:**
  - The output is hard-coded to 1280×720: `W/H/PHOTO_W` constants (`exportvideo.js:26-28`)
    and a hard-coded `-vf scale=1280:720…pad` (`exportvideo.js:211`). There is no 9:16
    (Reels/Shorts/Stories) or 1:1 option, and no 1080p/4K.
  - Frames are built from the **800px PREVIEW thumbnail** (`exportvideo.js:91`,
    `config.js:53`). Even today's full-frame mode (1240×680 box) **enlarges** it, so it
    looks soft. 1080p or 4K would look blurry.
  - The "Export MP4" button starts at once, with no settings and no time estimate
    (`slideshow.js:174-186`).
  - The in-app preview doesn't match the result: it has a real basemap, crossfade and all
    photos, while the MP4 has a schematic panel, hard cuts and 80 photos.
- **Proposal:**
  - Replace the instant export with a small dialog. Fields: **Format**
    (Landscape 16:9 · Vertical 9:16 · Square 1:1), **Quality** (720p · 1080p · 4K),
    seconds per photo, transitions/Ken Burns toggles, title text (SE-8), music (SE-4),
    and an estimate ("62 photos · 2 min 35 s · ~45 MB").
  - Move the layout into a `layout(aspect, size)` function that returns the photo and
    panel rectangles:
    - 16:9: side panel (as now)
    - 9:16: photo on the top ~62%, journey panel below
    - 1:1: photo full-bleed with a rounded mini-map in a corner
  - For ≥1080p, take the source from the original via the same decode path as
    `/api/display` (HEIC/RAW through `imagedecode.js`), with `.rotate()`. Keep PREVIEW
    for 720p.
  - Add `GET /api/export/frame?i=&aspect=&res=` that returns one JPEG frame built by the
    same `composeFrame`. The dialog shows a live thumbnail strip, which is a WYSIWYG
    preview at almost no cost.
- **Open questions:** Should 4K be offered at all? Encoding and time cost grow about 4×
  over 1080p. Should the in-app slideshow also switch to the chosen aspect (letterboxed
  stage) so the two previews match?

### SE-6 — Cancel, reconnect after reload, and real encoding progress
- **Category:** Reliability / UX
- **Impact:** High · **Effort:** M
- **Problem:**
  - **No cancel.** There is no endpoint, `exportMp4` takes no abort signal, and the
    ffmpeg child is never kept (`exportvideo.js:155`). A wrong export of hundreds of
    photos can only be stopped by quitting. Meanwhile **Switch project** stays blocked
    (`server.js:112-115`, `app.js:293-303`).
  - **Losing the job after a reload.** `Slideshow.show()` never asks `/api/export/status`
    (`slideshow.js:221-225`). After a reload during an export, the Export button is
    enabled again (and returns 409), the Switch button looks enabled but gets a 409, and
    the finished video's download link is gone until you export again.
  - **No encoding progress.** During encoding the bar sits at 100% with "Saving the
    video…" (`slideshow.js:204`). That is the longest phase once motion or 1080p arrives.
  - **Unbounded stderr.** `stderr +=` grows without limit (`exportvideo.js:157`).
- **Proposal:**
  - Add `POST /api/export/cancel`. Pass an `AbortController` into `exportMp4`: check
    `signal.aborted` between frames, `proc.kill()` on abort, and emit
    `{phase:'cancelled'}` as the final event.
  - Show **Cancel** in the export panel.
  - In `show()`, fetch status. If running, call `followJob(...)` and `setExporting(true)`.
    If `lastResult` exists, show "Last video: … ⬇ Download".
  - Run ffmpeg with `-loglevel error -progress pipe:1` and turn `out_time_ms` into a
    percentage of the known duration. Show two phases with an ETA:
    "Building frames 40/62", then "Encoding 63% · ~20 s left".
  - Keep only the last ~4 KB of stderr.
- **Open questions:** On cancel, should the previous `export.mp4` be kept? It should be,
  if SE-12's write-then-rename is adopted.

### SE-7 — Portrait photos: fill the bars with a blurred background
- **Category:** UX
- **Impact:** Med-High · **Effort:** S
- **Problem:** `fit: 'contain'` on a dark background (`exportvideo.js:94`) leaves wide
  black bars for portrait photos. In full-frame mode, a 3:4 photo covers only ~40% of the
  frame width. Phone trips are mostly portrait, so many frames look empty. The in-app
  stage has the same problem (`styles.css:300`, `object-fit: contain` on #202124).
- **Proposal:**
  - Export: first lay down `sharp(preview).resize(box, {fit:'cover'}).blur(30)
    .modulate({brightness:0.55})`, then composite the contained photo on top. That is
    two extra sharp operations per photo, about 10–15 ms.
  - In-app: add a third `<div class="ss-backdrop">` with
    `background-image: url(MICRO thumb)`, `filter: blur(30px) brightness(.5)`, and
    `transform: scale(1.1)`.
  - Make it a dialog option ("Background: Blur / Black"), defaulting to Blur.
- **Open questions:** None really. This is a visible win that is cheap to build.

### SE-8 — Title, chapter and end cards, plus clearer place captions
- **Category:** Feature / UX
- **Impact:** Med-High · **Effort:** M
- **Problem:**
  - The video starts and ends abruptly on the first and last photo.
  - The export caption labels `folder_name` as the "place" (`exportvideo.js:78`). Folder
    names are often `DCIM/100APPLE`.
  - The caption shows the **raw ISO code** (`FR`) after the date (`exportvideo.js:85`),
    while the app shows country names and flags elsewhere (`slideshow.js:117`).
  - The panel title is always the word "Journey" (`exportvideo.js:82`).
- **Proposal:**
  - Insert generated cards, all built with the same SVG→sharp path:
    - **Opening:** big title (editable; defaults to "Italy · France", from the countries
      in order) plus the date range ("May 3 – 14, 2024").
    - **Chapter card** (optional, ~1.2 s) whenever the country changes, or for each
      Timeline "stop" (`timeline.js:85-96` already computes stops). Example:
      "Day 4 · Rome".
    - **Closing:** "N photos · M km travelled". The distance is the haversine sum,
      already available.
  - Use country names from `data/countries.json` (the `name` field the geocoder already
    loads), and use `folder_name` only as a subtitle when it doesn't look like a camera
    folder (`/^(DCIM|\d{3}[A-Z]+|Camera)/i`).
- **Open questions:** Should the title be editable in the export dialog only, or saved
  with the group?

### SE-9 — Bug: captions show the UTC date, not the date where the photo was taken
- **Category:** Bug
- **Impact:** Med · **Effort:** S
- **Problem:** `date_taken` is stored as UTC, and the original offset is kept in
  `tz_offset` (`metadata.js:157-160`). The export caption uses
  `new Date(date_taken).toISOString().slice(0,10)` (`exportvideo.js:77`). The slideshow
  uses `fmtDate` with `timeZone:'UTC'` (`app.js:49-51`, `slideshow.js:116`). Neither
  `/api/sequence` nor `loadPoints` even selects `tz_offset` (`server.js:370`,
  `exportvideo.js:38`). Example: a photo taken at 07:00 in Tokyo (+09:00) is captioned
  the **previous day**. Date-stamped title and chapter cards (SE-8) would make this
  mistake much more visible.
- **Proposal:** Select `tz_offset` in both queries. Add one shared helper,
  `localDate(iso, tz_offset)` (shift by the offset, then format as UTC). Use it in
  `fmtDate` callers and in the exporter. The same flaw probably affects Timeline
  captions too, so fix it centrally.
- **Open questions:** None. Confirm with the Timeline reviewer that this is app-wide.

### SE-10 — Bug: the "Crossfade" checkbox does nothing
- **Category:** Bug
- **Impact:** Med · **Effort:** S
- **Problem:** `crossfade` is computed and then thrown away (`slideshow.js:96,113`
  `void crossfade`). The CSS fade is always on (`styles.css:300`
  `transition: opacity .8s`). Unchecking "Crossfade" (`index.html:161`) has no effect.
- **Proposal:** Toggle a class, e.g.
  `$('.ss-photo-pane').classList.toggle('no-fade', !crossfade)`, and add the CSS rule
  `.no-fade .ss-img { transition: none }`. Better still, replace the checkbox with a
  **Transition** select (Crossfade / Slide / None) that matches the export options in
  SE-3/SE-5, so the preview and the MP4 use the same settings.
- **Open questions:** Should "Slide" (in `plan/features.md` §5A) be built, or dropped
  from the plan?

### SE-11 — In-app slideshow: keyboard, fullscreen, preloading, and caption/photo mismatch
- **Category:** UX / Bug
- **Impact:** Med · **Effort:** S
- **Problem:**
  - No keyboard controls; the only keydown handler is for the lightbox (`app.js:424-429`).
  - No fullscreen or "presentation" mode, even though showing photos on a TV is the main
    use of an in-app slideshow.
  - The next image is never preloaded, so each advance waits for the PREVIEW to load, or
    to be rendered for HEIC/RAW.
  - `showCurrent` only sets `onload` (`slideshow.js:101-106`). If a thumbnail fails, the
    old photo stays on screen while the caption, counter and map have already moved on.
    Even on success, the caption changes before the image arrives.
  - `flyTo` always lasts 1.1 s (`slideshow.js:126-128`), so at the 1 s minimum speed the
    map never finishes moving.
  - Zoom only ratchets up (`Math.max(map.getZoom(), 8)`), so after a city zoom the next
    country jump stays zoomed in.
- **Proposal:**
  - Keys: `Space` play/pause, `←/→` previous/next, `F` fullscreen (`#ssStage.requestFullscreen()`),
    `Esc` exits. While playing in fullscreen, auto-hide the toolbar and cursor.
  - After each show, preload `photos[idx+1]` with `new Image()`.
  - Update the caption inside the `onload` callback, and add `onerror` that skips ahead.
  - Set flight duration to `min(1.1, secs*0.5)`. Pick the zoom from the distance to the
    previous point (e.g. 5 for >300 km, 12 for <2 km).
  - Add a "Loop" toggle (default off when started from a trip).
- **Open questions:** None.

### SE-12 — Output files: write then rename, faststart, sensible encoder settings, descriptive filenames
- **Category:** Reliability / UX
- **Impact:** Med · **Effort:** S
- **Problem:**
  - ffmpeg writes straight to the one shared file `export.mp4` (`exportvideo.js:199`).
    A failed or killed encode leaves a truncated file that `/api/export/download`
    (`server.js:526-531`) still serves as "the last video". A new export also always
    overwrites the previous one.
  - There is no `-movflags +faststart`. That matters for the in-app `<video>` preview and
    for uploading to social platforms or messengers.
  - There is no `-preset`/`-crf`/`-tune stillimage`, so the defaults (medium, CRF 23)
    are used.
  - The download name is a fixed "journey.mp4", and the anchor even says
    `download="slideshow.mp4"` (`slideshow.js:208`), so the two disagree. Every export
    becomes `journey (3).mp4`.
  - The preview `<video>` reuses the same URL with no cache-buster after a re-export.
  - A crash during export leaves `sgt-export-*` folders in `%TEMP%`, and nothing ever
    sweeps them.
- **Proposal:**
  - Encode to `export.tmp.mp4`, then `fs.renameSync` it into place on success; delete
    the temp file on failure or cancel.
  - Add `-preset veryfast -crf 20 -movflags +faststart` (and `-tune stillimage` while
    there is no motion).
  - Name the file from the selection, e.g. `Italy-France_2024-05.mp4`. Send it through
    `Content-Disposition` and drop the conflicting `download` attribute value.
  - Use `src="/api/export/download?v=<finishedAt>"` for the preview.
  - In Electron, add "Save as…" (`dialog.showSaveDialog`) and "Show in folder"
    (`shell.showItemInFolder`).
  - On server start, remove any `os.tmpdir()/sgt-export-*` older than an hour. This step
    goes away once SE-3's stdin streaming replaces the temp folder.
- **Open questions:** Should old exports be kept, e.g. in `<project>/Videos/`? That folder
  is visible to the user and survives a catalog reset. Or should only the last one be kept?

### SE-13 — Journey panel: show the route drawing itself, with real geography
- **Category:** Feature / Performance
- **Impact:** Med · **Effort:** M
- **Problem:**
  - The panel is a bare equirectangular scatter on a flat background
    (`exportvideo.js:63-87`). There are no coastlines or borders, so a viewer can't tell
    where anything is.
  - Every point and line has the same weight. The route doesn't "grow" as the video
    plays, which is the most memorable part of trip videos.
  - The whole SVG is rebuilt and rasterized for every frame (`exportvideo.js:104`).
  - `project()` (`exportvideo.js:44-59`) fits one bounding box over the entire
    selection, so a Paris → Tokyo trip ends up as two dots. It also breaks for trips
    across the antimeridian.
- **Proposal:**
  - Render the static layer **once** per export: faint country outlines clipped to the
    bounding box (the polygons are already bundled in `data/countries.json`, offline)
    plus the full route at 25% opacity.
  - For each frame, overlay only "route so far" at full opacity, the current marker, and
    the place label. This is cheaper and tells the story better.
  - Optionally zoom the panel per chapter (SE-8 stops) when the overall extent is over
    ~1,500 km.
- **Open questions:** Is it acceptable that the in-app map uses ArcGIS tiles but the video
  uses vector outlines? Burning online tiles into a video raises licence and offline
  concerns, so outlines are the safer default.

### SE-14 — Code quality and tests for the exporter
- **Category:** Code quality
- **Impact:** Low-Med · **Effort:** S
- **Problem:**
  - The "ffmpeg missing" error is built twice (`exportvideo.js:148-151` and `176-179`).
  - `composeFrame` decodes the resized buffer again just to read its size
    (`exportvideo.js:95`). It isn't needed: `fit:'contain'` with both dimensions always
    returns exactly `paneW-40 × H-40`. The resize also re-encodes the photo as JPEG in
    between, which adds generation loss.
  - `-vf scale…pad` (`exportvideo.js:211`) does nothing for frames that are already
    1280×720, and it will be wrong once aspect ratios exist.
  - The 80 km break distance is hard-coded in the client (`slideshow.js:61`) instead of
    coming from `config.spatial`.
  - No test covers frame building or the ffmpeg argument list. The only export test
    checks the instant-failure snapshot.
- **Proposal:**
  - Extract `buildFfmpegArgs({fps, size, music, duration, out})` and `layout(aspect, res)`
    as pure functions and unit-test them: music present or absent, `-t`, faststart, sizes.
  - Use `.raw().toBuffer({resolveWithObject:true})` for the photo layer.
  - Make one `ffmpegMissingError()` helper.
  - Serve the journey threshold through `/api/stats` or a small `/api/config`.
  - Add a smoke test that exports 3 tiny frames, skipped when `resolveFfmpeg()` is null.
    It runs in well under a second; I checked the equivalent manually.
- **Open questions:** None.

## Quick wins

High impact for little work. Do these first:

- **SE-1** (80-photo cap)
- **SE-7** (blurred background for portrait photos)
- **SE-9** (UTC captions)
- **SE-10** (crossfade checkbox does nothing)
- **SE-11** (keyboard, fullscreen, preloading)
- **SE-12** (write-then-rename output, faststart, filenames)

The pure-function part of **SE-14** is also small and makes SE-3, SE-4 and SE-5 safer to
build.
