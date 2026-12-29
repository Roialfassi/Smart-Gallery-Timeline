# Smart Gallery Timeline

Trips, places and years, found in the photo folders you already have. Search with your own
words ("Italy 2022", "Paris favorites"), open a trip, pick photos, and turn them into a
slideshow or a video. Everything stays on your computer: no cloud, no account, no build
step — a Node + Express backend and a vanilla-JS frontend over a SQLite catalog.

## Install

### Windows (download the installer)

Grab the latest **`Smart Gallery Timeline Setup <version>.exe`** from the
[**Releases**](https://github.com/Roialfassi/Smart-Gallery-Timeline/releases/latest) page
and run it. It's a per-user install (no admin required) that adds Start-menu and desktop
shortcuts and an uninstaller. Launching it opens a native window with the project launcher —
click **Look around with demo photos** for a tour, or **Browse a folder** to see your own photos.

> Releases are built automatically by GitHub Actions from a pushed version tag — see
> [Releasing](#releasing) below.

### Run from source

**Requirements: [Node.js](https://nodejs.org/en/download) 20.9 or newer. That's it** — no
Python, no Visual Studio, no C++ compiler. Every native dependency installs as a prebuilt
binary.

From a git clone:

```bash
git clone https://github.com/Roialfassi/Smart-Gallery-Timeline.git
cd Smart-Gallery-Timeline
npm install --omit=dev   # runtime only — skips the ~200 MB Electron build toolchain
npm run seed             # build the demo library: 46 photos, 5 trips
npm start                # serve http://127.0.0.1:4173
```

Or from a ZIP — no git required. Download
[**the latest source ZIP**](https://github.com/Roialfassi/Smart-Gallery-Timeline/archive/refs/heads/main.zip),
extract it, open a terminal in the extracted folder and run the same three commands.

Open **http://127.0.0.1:4173** and choose **Look around with demo photos**, or start with your
own (see [Your photos](#your-photos)).

> Use plain `npm install` (without `--omit=dev`) only if you also want to build the Windows
> desktop installer — see [Desktop app](#desktop-app--windows-installer).

#### If something goes wrong

Run **`npm run doctor`**. It checks your Node version and every dependency, and prints the
exact fix for anything broken. Common cases:

| Symptom | Cause | Fix |
|---|---|---|
| `NODE_MODULE_VERSION ... does not match` | You upgraded Node after installing | `npm rebuild better-sqlite3` — or delete `node_modules` and reinstall |
| `gyp ERR!` / "Visual Studio not found" during install | Your Node version has no prebuilt binary yet (very new or very old) | Switch to Node 22 LTS, delete `node_modules`, reinstall |
| Install hangs or fails downloading ffmpeg | Firewall/proxy blocking the ~80 MB download | `npm install --omit=dev --omit=optional` — everything works except MP4 export |
| `EADDRINUSE :4173` | Port already taken | Set another port — PowerShell: `$env:PORT=4200; npm start` · macOS/Linux: `PORT=4200 npm start` |
| Photos listed but tiles are blank | A thumbnail couldn't be rendered (unreadable source, or a very long path) | Re-run with `SGT_DEBUG=1` to print the reason per file |

Nothing here is fatal to the catalog itself: **ffmpeg is optional** (only MP4 export needs
it), and the app detects an `ffmpeg` already on your `PATH` if the bundled one is missing.

> **Network use:** installing pulls packages from npm; after that the app is offline-first.
> Your photos, catalog, and all processing stay on your machine, and the reverse-geocoder is
> fully offline. There are two exceptions. **Map views:** base map tiles are fetched from a
> public tile server (ArcGIS) at runtime, so Map, Slideshow, and the in-photo mini-map render
> blank tiles when you're offline. Leaflet and the flag font (Windows has no flag emoji;
> Twemoji, CC-BY-4.0) are vendored under `public/vendor/`, so the
> app shell and every non-map view work with no network. **Update checks:** the installed
> app asks GitHub for the latest version at most once a day; you can turn this off in the
> **Help** menu.

## Your photos

There are two ways to start:

- **Browse a folder** shows a folder where it is, also on an external drive. Nothing is copied
  into it, moved or changed. Albums, tags and previews are kept in the app's own folder on
  this computer. When the drive is unplugged you can still look around using saved previews;
  if the folder has moved, choose **Find the folder**.
- **Make a library with copies** copies the photos you add into one folder, together with their
  albums and tags (in a `.smartgallery/` subfolder), so the whole library can be backed up or
  moved. The originals are not changed.

A photo file is only ever written to when you tick **Also save tags inside the photo file**
while tagging.

## What you can do

- **Search** by place, date, tag, camera, folder, file name, event or album, and combine them:
  `Tokyo April 2024`, `Christmas`, `Paris favorites`, `London or Paris`, `Rome -food`,
  `since 2023 family`. The filter panel adds the same words for you.
- **Home** brings back photos from this day, recent trips, a year in review and places. Any
  section, event or date can be hidden.
- **Timeline** groups photos into days, events, months or years. Drag the ruler or press the
  date to jump. Events can be renamed, split, merged and given a cover; the changes stay when
  the folder is scanned again.
- **Select** photos one by one, as a range (Shift), a whole event or a search result, then
  favorite, tag, add to an album, show on the map, play, make a video or export copies. The
  selection and its order are the same everywhere.
- **Create story** turns a trip, album, search or selection into a short video: the app chooses
  varied photos and adds a title, the route, chapters and captions. Change anything, add your
  own music, and save it as an MP4.
- **Review photos** (in the library menu) lists similar shots, duplicates and photos that may be
  blurry, too dark or too bright. It only suggests; nothing is deleted or hidden. The analysis
  runs on this computer and can be turned off, and its data deleted, in Settings.
- **Map** shows the routes of your trips. **Slideshow** and **Create video** work from any trip,
  album, search or selection.
- **Keyboard:** `/` searches; in a photo, arrows page, `F` favorites and `I` shows details.
- **Photos without a capture date** (screenshots, messaging-app images, scans) aren't
  dropped: the date is taken from the file name (`IMG_20240512_143015`,
  `Screenshot 2024-05-12 at 14.30.15`, …) or, failing that, the file's modified time, and
  the photo panel marks it as estimated.
- **HEIC and RAW** photos get thumbnails and a full-size view even though browsers can't
  display them: HEIC is decoded by the optional `heic-decode` package (WASM, no compiler),
  RAW from the full-size JPEG preview the camera embeds in the file.

## Desktop app / Windows installer

The app also ships as a installable Windows desktop application (Electron shell around
the same server + UI). To build the installer:

```bash
npm install         # full install, including Electron (note: no --omit=dev here)
npm run seed        # bundle the demo library into the installer (optional)
npm run dist        # -> dist-installer/Smart Gallery Timeline Setup <ver>.exe
```

> Unlike running from source, **building the installer does need a C++ toolchain**:
> `better-sqlite3` publishes no prebuilt binary for Electron's ABI, so it is compiled
> locally. On Windows install "Desktop development with C++" from the Visual Studio
> Installer; on macOS `xcode-select --install`; on Linux `build-essential` + `python3`.
> Close any running `npm start` server first — it holds the native binary open and the
> rebuild will fail with `EPERM`.

`npm run dist` produces a per-user NSIS installer (no admin required) that creates Start-menu
and desktop shortcuts and registers an uninstaller. Running the installed app launches a
native window with the project launcher; the catalog engine runs in-process on a random
loopback port. Each project's database/thumbnails live in its own base folder under
`.smartgallery/`; the list of libraries, and the catalogs of folders you only browse, live
under `%AppData%\smart-gallery-timeline\cache\`.

- `npm run pack` builds just the unpacked app under `dist-installer/win-unpacked/` (no installer).
- `npm run electron` runs the desktop shell against your dev catalog without packaging.
- The build auto-applies a winCodeSign cache workaround (see `scripts/build-installer.js`) so
  it succeeds on a stock Windows user account without Developer Mode or admin rights.

### Updating

The installed app checks GitHub Releases at most once a day, or whenever you choose
**Help → Check for Updates…**. You can skip a version or turn automatic checks off.

The app only runs an update it can verify: the download must match GitHub's checksum and
carry a valid signature from a key built into the app. **No signing key is set up yet**, so
for now the app opens the download page instead. The setup steps are in
`electron/update-keys.js`.

> **Upgrading from 0.1.x:** install the new version over the old one; don't uninstall first.
> The 0.1.x uninstaller deletes its whole install folder, including any other files in it.

## Releasing

Releases are cut by the [`Release`](.github/workflows/release.yml) GitHub Actions workflow,
which builds the Windows installer on a `windows-latest` runner and attaches it to a GitHub
Release. To publish a new version:

```bash
# 1. bump the version in package.json (commit it)
npm version <new-version> --no-git-tag-version   # e.g. 0.2.0
git commit -am "Release v0.2.0"

# 2. tag and push — the tag triggers the build + publish
git tag v0.2.0
git push origin main --tags
```

The tag must match the version in `package.json`, or the workflow refuses it. It runs the
tests, builds the installer, starts the packaged app once, and publishes the installer with
a `SHA256SUMS` file. A tag such as `v0.3.0-beta.1` is published as a pre-release. Running
the workflow by hand from the **Actions** tab builds the installer without publishing it.

## What it does (by phase)

### Phase 1 — Core catalog engine
- **Metadata-invariant content hashing** — a JPEG/PNG/WebP keeps its identity even after
  its EXIF header is rewritten, so re-tagging never creates a duplicate. (SHA-256 fallback
  for HEIC/RAW.)
- **EXIF extraction** (date, GPS, camera) with UTC normalization and timezone resolution
  (EXIF offset → longitude estimate → host offset). No EXIF date → file-name date → file
  modified time, recorded in `photos.date_source`.
- **Offline reverse-geocoding** — point-in-polygon against a simplified Natural Earth
  country set bundled in `data/countries.json`. No network calls.
- **Keyset-paginated timeline** grouped by day, with materialized decade/year/month rollups.
- **Incremental scan**: purge → move/change detection (mtime+size skip, hash re-association)
  → rollup rebuild. Two-tier thumbnails (MICRO 150px, PREVIEW 800px) with LRU cache eviction.

### Phase 2 — Map & journeys
- Leaflet map of every geotagged photo, **journey tracks** segmented on >80 km / >8 h breaks.
- **DBSCAN spatial clustering** (engine and API; the app itself shows events) with a grid spatial index and **stable cluster IDs**
  (Jaccard re-association across recomputes), auto-named from folder keywords, renamable.
- **Apriori keyword-intersection itemsets** shown as **Tags used together** in the filter panel.

### Phase 3 — Tagging & safe write-back
- Per-photo tag editor with **weighted recommendations**
  `R = 0.5·spatial(200m) + 0.3·temporal(12h) + 0.2·folder`.
- **Atomic EXIF write-back** to JPEG headers: advisory `.lock` → temp write → integrity
  check → atomic rename → DB mtime/size sync. The content hash is preserved, so the
  scanner never mistakes a tag edit for a new file. Write-back is JPEG-only in this build;
  PNG/WebP/HEIC/RAW tags stay in the DB index only.

### Phase 4 — Slideshow & MP4 export
- **In-app slideshow** that crossfades through the selected photos while the map glide-pans
  to each geotagged one (the map is dropped when nothing in the selection has GPS).
- **MP4 exporter** — composes 1280×720 frames (photo pane + journey-track panel, or the
  photo full-frame without GPS) with `sharp`, encodes H.264 via bundled `ffmpeg-static`,
  streamed progress over SSE, then a downloadable video. Optional background-music mixing.

## Architecture

```
src/
  config.js              centralized tunables (radii, weights, thresholds, ports)
  runtime-paths.js       active project's writable paths (DB/thumbnails), switchable at runtime
  db/                    schema.sql + better-sqlite3 (WAL) wrapper (opens the active project DB)
  services/
    project.js           project lifecycle: new/open/active + recent registry
    importer.js          copy folders/files into the project base, then scan
    hashing.js           metadata-invariant content hashing
    metadata.js          EXIF + dimensions + tz normalization
    geocode.js           offline point-in-polygon country lookup
    thumbnails.js        sharp pipeline + LRU eviction
    imagedecode.js       HEIC (heic-decode) / RAW (embedded preview) decoding
    scanner.js           incremental scan orchestration
    rollups.js           decade/year/month materialization
    spatial.js           grid index, DBSCAN, haversine
    journeys.js          track segmentation
    clustering.js        stable clusters + Apriori itemsets
    keywords.js          folder-name keyword extraction
    library.js           shared in-memory list behind search, filters and Home
    search.js            understands a search and suggests completions
    cities.js            offline nearest-city lookup
    grouping.js          events, days, months and years
    events.js            event names, covers, splits and merges
    albums.js            albums; memories.js: Home; exportcopies.js: Export copies
    analysis/            optional photo analysis: measurements, background process, similar and best photos
    stories.js           story drafts and editing; video/story-renderer.js draws them
    recommend.js         weighted tag recommendation
    exifwriter.js        atomic JPEG header write-back
    exportvideo.js       frame composition + ffmpeg encoding
  api/
    queries.js           keyset pagination, filters, calendar, stats
    library-routes.js    search, albums, events, Home, bulk actions
    server.js            Express routes + SSE buses (scan/import, export) + project guard
  index.js               entrypoint (starts at the project launcher)
electron/                desktop shell: main.js (+ native pickers) + preload.js
public/                  vanilla-JS SPA; app.js ties the views together, grid.js draws the photos
assets/demo/             the demo photographs and their sources (photos.json)
scripts/                 seed-demo.js, scan-cli.js, build-countries.js, build-cities.js,
                         build-installer.js, rebuild-native.js (ABI switch)
```

## Scripts

| Command | Action |
|---|---|
| `npm start` | Run the server on `127.0.0.1:4173` (override with `PORT`). |
| `npm run seed` | Regenerate the demo photo library. |
| `npm run scan -- <path>` | Scan a folder from the CLI. |
| `npm run doctor` | Check Node version + every dependency, and print how to fix what's broken. |
| `npm test` | Prepare the native module for Node and run the test suite, several files at a time. |
| `npm run test:fast` | The same without the preparation. |
| `node scripts/ui-check.js [folder]` | Use the whole app in a real browser and save screenshots. |
| `node scripts/ui-check-stories.js [folder]` | The same for photo review, best-of selections and stories. |
| `node scripts/installer-check.js [older release]` | Install, upgrade, roll back and uninstall under another name, comparing every photo. Run `node scripts/rebuild-native.js electron` first. |
| `node scripts/bench-ui.js` | Measure the interface with 1,000 to 100,000 photos. |
| `node scripts/bench-scan.js` | Measure a first scan and switching libraries. |

## Configuration

All tunables live in `src/config.js` — cluster radii, journey break thresholds,
recommendation weights/threshold, thumbnail sizes/qualities, stopwords, server host/port.
Each project stores its SQLite DB + thumbnails under its own `<base>/.smartgallery/`
(`gallery.db`, `thumbnails/`); the recent-projects registry is `cache/projects.json`.

> **Native module ABI:** Node and Electron use different ABIs for `better-sqlite3`, so one
> compiled binary can't serve both. `npm start`/`scan`/`test` and `npm run
> electron`/`pack`/`dist` each run `scripts/rebuild-native.js` first to flip the binary to
> the right ABI. For the Node side it verifies by actually loading the module (rather than
> trusting a marker file), so upgrading Node is detected and repaired automatically instead
> of failing at runtime.

## Credits

- City names: [GeoNames](https://www.geonames.org/), CC BY 4.0. Countries: Natural Earth, public domain.
- Demo photographs: CC0 or public domain, from Wikimedia Commons. `assets/demo/photos.json`
  lists the photographer and source of each. Their dates and cameras are made up for the demo.
- Map: Leaflet, with tiles from Esri. Flags: Twemoji, CC BY 4.0.
