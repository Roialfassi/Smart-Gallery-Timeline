# Projects & Import — Review

Scope: project lifecycle (new/open/recent/demo/active), the in-app folder browser, import (folders/files → copy → scan), and the "installed → seeing my photos" path. Reviewed the working tree on `ux-improvements` (uncommitted changes included).

## How it works today

- **A project is a folder** with a `.smartgallery/` subfolder holding `project.json` (name, version, createdAt), `gallery.db`, and `thumbnails/` (`src/services/project.js:19-33`). The only app-global state is the recent-projects registry `cache/projects.json`, capped at 20 entries (`project.js:16`, `:125-130`).
- **One active project per server process.** `activate()` closes the DB, re-points `runtime-paths`, reopens and migrates, resets stale scan status, backfills dates, and records it as recent (`project.js:51-63`). With no project open, `getDb()` throws, so there is no shared catalog (`src/db/database.js:22-27`).
- **The server always boots with no project open** (`src/index.js:7-9`, `electron/main.js:34-37`), so the UI lands on the launcher: New / Open / Try the demo / Recent list (`public/index.html:195-214`, `public/js/projects.js:66-89`).
- **New/Open use an in-app folder explorer** (`public/js/folderbrowser.js`) backed by `GET /api/fs/list` and `POST /api/fs/mkdir` (`src/api/server.js:206-222`, `src/services/fsbrowse.js`). It shows quick-access shortcuts and drives, drills into directories, flags project folders with a badge, and can create a folder. This applies in Electron too: the native `pick-project-dir`/`new-project-dir` IPC handlers exist but nothing calls them.
- **Import always copies.** In Electron it uses the native multi-select folder/file dialogs. In a plain browser it falls back to a textarea of typed paths (`projects.js:135-158`). Each source folder is copied into `<base>/<name>` (or `<name> (n)`), and loose files go into `<base>/Imported (n)` (`src/services/importer.js:50-59`, `:77-142`). Copies run serially and preserve mtime.
- **After copying, the whole base folder is re-scanned** (`importer.js:111`, `:140`): discovery → purge → classify by path+size+mtime → parallel hash/EXIF/thumbnail → serial DB writes → rollups, folder-tag regeneration, LRU eviction (`src/services/scanner.js:160-300`).
- **One job runs at a time** (`runProgressJob`, `server.js:46-69`), with progress over SSE. Switching projects is refused while a scan, import, or export runs (`server.js:112-116`, `:144-148`). The UI shows a status bar and a "Done — N new" toast (`public/js/app.js:358-409`).
- **The demo** creates or opens `<cacheDir>/Demo Library` and, if it has no photos, imports the bundled `demo-photos/*` folders (`server.js:178-202`).
- **⟳ Refresh** re-scans only `baseDir` (`server.js:440-449`). This is the only way to pick up photos that were already in the folder.

## Strengths

- Strict per-project isolation: no fallback DB (`database.js:22-27`), and the scanner treats nested projects as a hard boundary (`scanner.js:74-78`). Both are covered by `test/isolation.test.js`.
- Project switches are blocked during background jobs, and the SSE "terminal snapshot" pattern correctly handles subscribers that attach late (`server.js:56-61`, `app.js:310-348`).
- The folder browser handles stale responses carefully (`navSeq`/session checks in `folderbrowser.js:87-116`) and settles the previous caller's promise if the browser is reopened (`:181`).
- Hash-keyed thumbnails make re-scans and moves cheap (`thumbnails.js` `renderTiers`), and the single read-once ingest buffer is a good design.
- Import preserves mtime (`importer.js:65-70`), which keeps the date fallback for undated photos working.

## Suggestions

### PI-1 — Thumbnails and full-size images from one project show up in another (HTTP cache collision)
- **Category:** Bug
- **Impact:** High · **Effort:** S
- **Problem:** Photo IDs are per-project `INTEGER PRIMARY KEY` values, so every project starts at 1. Image URLs contain only the ID: `/api/thumb/${id}?size=…` and `/api/display/${id}` (`public/js/api.js:36-39`). They are served with `Cache-Control: public, max-age=86400` (`src/api/server.js:257`, `:270`, `:285`, `:290`). After Switch → open another project (or Demo → New project), the browser serves the **previous project's pixels** for the same ID from its memory/HTTP cache without asking the server. In `npm start` mode the port is fixed (4173), so this also survives restarts for 24h. The same stale-cache problem happens inside one project when a file is edited externally and re-scanned: same ID, new content.
- **Proposal:** Make the image URLs content- and project-addressed so caching stays aggressive but correct:
  - Add a stable `id` (UUID) to `project.json` at create time, backfilled on open for old manifests. Return it from `/api/projects/active`, `/new`, and `/open`. Have `API.thumb`/`API.display` append `&p=<projectId>`. Optionally have the server return 409 when `p` doesn't match the active project; this also protects stale tabs (see PI-12).
  - Better still, add `&h=<content_hash prefix>` once the timeline rows carry `content_hash`. Then mark responses `immutable`, and external edits bust the cache automatically.
- **Open questions:** Should timeline/group payloads include `content_hash`, or is a per-project token enough for now?

### PI-2 — "New project" on a folder that already has photos shows an empty library, and the obvious next step duplicates everything
- **Category:** UX / Bug
- **Impact:** High · **Effort:** S (index-in-place) / L (reference folders)
- **Problem:** Most users already have a photo folder, so their natural first move is to pick `Pictures` as the project folder. `createProject` never scans (`project.js:66-80`), and the UI sends them to an empty timeline: "No photos yet. Use ＋ Import photos" (`public/js/timeline.js:168`). If they then import `Pictures`, `importFolders` copies the base folder into itself as `Pictures/Pictures/...`: `discover()` only checks *subfolders* for `.smartgallery` (`scanner.js:78`), not the root (`importer.js:85-91`). That doubles disk usage and creates duplicate photos. Their photos only appear if they guess that "⟳ Refresh" ("Re-scan … for external changes", `index.html:31`) is how to add them. For a 50k-photo library, copy-only import is also a non-starter (hundreds of GB).
- **Proposal:**
  1. Have `fsbrowse.list` return a cheap `imageCount` for the current folder (recursive, capped at e.g. 5,000 with "5,000+", time-boxed). In New mode, when the count is > 0, show a choice:
     `(•) Use the 1,240 photos already in this folder (nothing is copied)` / `( ) Start empty`.
     After create, call `runScanUI(API.rescan)` automatically.
  2. Guard in `importer.importFolders`: reject a source that equals or is inside `baseDir` with the message "These photos are already in this project — use Refresh." Today it silently duplicates them.
  3. Rename Refresh to "⟳ Rescan folder", or show "Found new photos in the folder" after an auto-check on open.
  4. Longer term: "Add folder (keep in place)" by reference. The `directories` table already supports multiple roots (`schema.sql:4-9`, `scanner.getOrCreateDirectory`). Refresh would loop over all rows instead of only `baseDir` (`server.js:442`).
- **Open questions:** Should "reference" folders be allowed, given the "self-contained/portable" contract in the README? Allowing in-place indexing only for the base folder keeps that contract intact.

### PI-3 — Moving or copying a project folder breaks it, and Refresh then duplicates every photo
- **Category:** Bug
- **Impact:** High · **Effort:** M
- **Problem:** The README promises "copy the folder and the catalog goes with it" (`README.md:75-77`), but `photos.file_path` and `directories.path` are stored as **absolute** paths (`scanner.js:83`, `:95-97`). After moving the folder, or plugging a USB drive in under a different letter, thumbnails still work (they resolve against the current `thumbnailDir`), but every full-size view returns 404 (`server.js:266-268`, `:281-283`). Refresh is worse: `getOrCreateDirectory(newBase)` creates a new directory row. The purge pass only looks at rows of *that* directory, so none of the old rows are marked missing (`scanner.js:176-188`). Move detection only claims rows with `status='missing'` (`:195-197`), so **every photo is inserted again**. The old rows stay `active` and broken, and manual tags remain on the dead copies.
- **Proposal:** Store `lastBaseDir` in `project.json`. In `activate()`, if it differs from the current path, rebase in one transaction:
  `UPDATE photos SET file_path = :new || substr(file_path, length(:old)+1) WHERE file_path LIKE :old || '%'`, plus the same for `directories.path` and `thumbnail_cache.file_path`. Then rewrite the manifest.
  The more robust version is to store paths relative to `baseDir`, with a one-time migration, and resolve them on read. Add a test: create project → scan → move folder → open → Refresh → expect `added === 0` and the same IDs.
- **Open questions:** Relative paths (cleaner, larger diff) or prefix-rebasing on open (small and contained)?

### PI-4 — Import is not duplicate-aware (re-importing a card or folder doubles photos)
- **Category:** Feature / Bug
- **Impact:** High · **Effort:** M
- **Problem:** People re-import the same SD card or phone dump all the time. Each folder import goes into a fresh `uniqueSubdir` (`importer.js:50-59`), so nothing is ever recognised as already present. The scanner then inserts the copies as new active rows, because it only re-associates *missing* hashes (`scanner.js:195-197`, `:259-275`). The demo has the same problem: if the demo import is interrupted during the copy phase, `count === 0` (`server.js:192-193`), and clicking Demo again copies into `Paris (1)`, `Rome (1)`, ... and indexes both sets.
- **Proposal:** Add a pre-copy de-dupe step. For each source file, compute `computeContentHash` (the copy already reads the bytes, so read once, hash, then write the buffer) and skip it if the hash exists in `photos` with `status='active'`. Report the result: "Imported 312 new · skipped 1,204 already in this project". Keep a "Import duplicates anyway" checkbox for power users. For the demo, if the base folder already has images, scan it rather than re-importing.
- **Open questions:** Should de-dupe also apply to the same file at different resolutions or in different formats (HEIC + JPEG pairs)? Probably not in v1.

### PI-5 — Import failures are silent, there is no free-space check, and the result report is misleading
- **Category:** Reliability / UX
- **Impact:** High · **Effort:** M
- **Problem:**
  - Copy errors are swallowed: `catch (_) { /* skip unreadable */ }` (`importer.js:104`, `:134`). A full disk is reported the same way: each file fails quietly, and the `DISK_FULL` code from `plan/features.md:138` is never produced.
  - `copied` is returned but never shown. The toast only says `${added} new` (`app.js:400-406`), so "Done — 0 new" can mean everything failed to copy.
  - Sources that don't exist are skipped silently (`importer.js:86`). With typed paths, one typo is simply dropped, and if all are wrong the user gets the misleading "No images found in the selected folder(s)" (`:94-98`).
  - Progress stalls: when a copy fails, `copied` doesn't advance, so `copied === jobs.length` never fires and the bar stops short (`importer.js:105`, `:135`).
  - Per-file scanner `error` events have no branch in `updateScanBar`, so the bar flashes the literal text "error" at 0% for each bad file (`app.js:393-408`). The list of failed files is never shown.
  - Videos (MOV/MP4) and sidecars (`.xmp`, `.aae`) in a phone or camera dump are dropped with no mention.
- **Proposal:**
  - **Preflight:** sum the source sizes and compare with `fs.statfs(baseDir)` (Node ≥ 18.15). Refuse with a clear message when there isn't enough space plus a margin.
  - **Report:** collect `{copied, skippedDuplicate, failed:[{path, code}], unsupported:{videos, other}}` and return it in the summary. Show "Imported 312 · 3 couldn't be copied (Show)" with an expandable list.
  - Use a separate counter for "attempted" so progress always reaches 100%.
  - Abort the whole job on `ENOSPC` instead of continuing per file.
  - Add an `error` branch in `updateScanBar` that increments a "N problems" counter instead of replacing the label.
- **Open questions:** Copy `.xmp` sidecars next to RAW files by default? (Recommended, since they hold users' Lightroom edits.)

### PI-6 — Import at scale: progress counts the whole library, nothing appears until the very end, and every import re-processes everything
- **Category:** Performance / UX
- **Impact:** High · **Effort:** M–L
- **Problem:** For 100 new photos added to a 50k-photo project:
  - Progress jumps straight to "Reading photos 49,900/50,000", because `processed` starts at `summary.skipped` and `total = diskFiles.length` (`scanner.js:191`, `:226`).
  - Discovery stats all 50k files on every import (`scanner.js:61-90`).
  - The serial DB writes in 3c are **not wrapped in a transaction**, so each insert and `recordThumbnails` is its own commit (`scanner.js:247-281`).
  - All writes wait until **every** file has been hashed and thumbnailed (`:227-242`). On a first import of 20k photos, the user sees nothing for a long time, and closing the app loses all DB progress (thumbnails survive on disk).
  - After that, `rollups.rebuildAll()`, `keywords.regenerateFolderTags()` (all active photos, `keywords.js:56-60`), and LRU eviction run over the whole catalog (`scanner.js:284-287`).
- **Proposal:**
  1. Process `toProcess` in chunks of about 250–500: compute in parallel, then write the chunk in **one transaction**, then emit `{phase:'ingest', processed, total: toProcess.length, committed}`. Show the bar as "Adding 37/100 new photos (49,900 unchanged)".
  2. Have the UI call `refreshAll()` (throttled to every ~10 s) on `committed` events, so photos appear while the import runs. This is a big perceived-speed win for first-run.
  3. Give the importer a fast path. It already knows the exact new files, so call `ingestFiles(list)` and skip discovery and purge for imports. Keep full scans for Refresh.
  4. Limit folder-tag regeneration to affected photo IDs.
- **Open questions:** Is it acceptable for rollups to be briefly stale during a progressive import? (Suggest rebuilding them once at the end.)

### PI-7 — New-project picker makes it one click to turn your home folder (or C:\) into a project
- **Category:** UX
- **Impact:** Med · **Effort:** S
- **Problem:** The browser lands on **Home** (`folderbrowser.js:143-152`), and in New mode the confirm button is enabled immediately (`:35-37`). One click on "Create project here" therefore makes `C:\Users\<you>` a project. A later Refresh walks the entire profile, including `AppData` (which has no leading dot, `scanner.js:73`), and indexes app icons and browser caches. Drive roots are accepted the same way. Nothing warns when the chosen folder sits inside another project's tree. The parent project's next scan will then treat that subtree as a boundary and mark those photos *missing* (`scanner.js:78`).
- **Proposal:** Change New mode to **Location + Name**. The user browses to a parent folder (landing on `Pictures`), types "Italy 2025", and the app creates `Pictures\Italy 2025` (mkdir already exists in `fsbrowse.makeDir`). Add a secondary "Use this folder itself" option for the in-place case from PI-2. Block or warn for drive roots, the home folder, `Windows`/`Program Files`/`AppData`, and locations inside or containing another project (walk ancestors with `isProjectDir`). Show the resolved target path in the footer, which `#fbSelected` already supports.
- **Open questions:** Should there be a default projects root, e.g. `Pictures\Smart Gallery\`?

### PI-8 — Switching projects keeps the previous project's filters, and the launcher has no "Back"
- **Category:** Bug / UX
- **Impact:** Med · **Effort:** S
- **Problem:** `Projects.activate` calls `refreshAll()` + `switchView()` (`projects.js:95-99`), but never resets `state.filters` (`app.js:7`). Project B therefore opens filtered by project A's year, country, tag, or **cluster ID**. A cluster ID is a row ID from A's DB, so it points at an unrelated cluster in B or at nothing. The user sees "No photos match these filters" or a wrong subset. Separately, clicking **Switch** opens the launcher as a full-screen overlay (`styles.css:331`) with no close button or Esc handling (`projects.js:66-89`). The only way back to the project you were in is to find it in Recent, which re-opens the DB.
- **Proposal:** Add `GalleryApp.resetForProject()`: clear filters and labels, set `tagsExpanded = false`, close the lightbox, blank the stats to "–", then `refreshAll()`. Call it from `Projects.activate` and `demo()`. When a project is active, the launcher should show "← Back to *Italy 2025*" and close on Esc or a backdrop click.
- **Open questions:** None.

### PI-9 — A failed open leaves the server stuck on a half-open project
- **Category:** Bug
- **Impact:** Med · **Effort:** S
- **Problem:** `activate()` runs `closeDb()` → `runtimePaths.setActive()` → `getDb()` (`project.js:53-55`). If `getDb()` throws (read-only media or share, a locked or corrupt DB, `EACCES` on `mkdirSync(thumbnails)` at `database.js:32-33`), `active` stays set to the broken project. The previous project is already closed. `/api/projects/active` now reports the broken project, so a reload boots into it (`app.js:447-457`), and every API call returns a 500.
- **Proposal:** Wrap the body of `activate` in try/catch. On failure, `closeDb(); runtimePaths.clear()` (or restore the previous active project), then rethrow with a friendly `errorCode` (`PERMISSION_DENIED`, or a new `CATALOG_UNREADABLE`) and a message like "Can't open this project: the folder is read-only." Add a test in `state-guards.test.js` with a read-only or garbage `gallery.db`.
- **Open questions:** On failure, restore the previous project or always fall back to "no project"?

### PI-10 — Recent projects vanish when a drive is unplugged, and recent cards say too little
- **Category:** Bug / UX
- **Impact:** Med · **Effort:** S (bug) / M (rich cards)
- **Problem:** `listRecent()` filters with `isProject()` and **persists the pruned list** (`project.js:133-138`). A project on a USB or network drive that isn't connected when the launcher opens is permanently removed from Recent. These are exactly the projects that are hardest to find again. `fs.existsSync` on an unreachable UNC path also blocks the event loop for seconds. The cards show only name and path (`projects.js:77-83`): no photo count, date range, cover, last-opened time, or way to remove or reveal one. The README also says the last project "re-opens automatically on launch" (`README.md:80`, `:220`), which the code explicitly doesn't do (`src/index.js:7-9`).
- **Proposal:**
  - Never prune automatically. Return `{available: false}` and render the card dimmed with "Drive not connected", plus a "Remove from list" (×) control.
  - Write a small `stats` block into `project.json` after each scan (`{count, firstDate, lastDate, coverHash}`). Cards can then show "1,240 photos · 2019–2024 · opened 3 days ago" without opening the DB. A cover image needs a tiny `/api/projects/cover?baseDir=` route that reads `<base>/.smartgallery/thumbnails/<hash>_MICRO.jpg`.
  - Add "Show in Explorer" in Electron (`shell.showItemInFolder`).
  - Either add a "Reopen last project on launch" preference, or fix the README.
- **Open questions:** Auto-reopen by default? Desktop photo apps (Lightroom, Photos) do.

### PI-11 — First-run and empty-project onboarding is a dead end, and pickers differ by mode
- **Category:** UX
- **Impact:** Med · **Effort:** M
- **Problem:**
  - After **New project**, the user lands on an empty timeline with a one-line hint (`timeline.js:168`). Nothing opens the import flow for them.
  - In a plain browser, New/Open get a full folder explorer, but **Import falls back to a textarea of typed paths** (`index.html:226-230`, `projects.js:153-158`), even though `FolderBrowser` could serve it.
  - There is no drag-and-drop import, which is the most common way people add photos to a desktop photo app.
  - The import dialog has no options: destination name (the server accepts `subdir` but the UI never sends it, `projects.js:151`), organisation, or duplicates.
- **Proposal:**
  - After creating an empty project, open the import dialog automatically.
  - Replace the empty state with a large drop zone: "Drop folders or photos here · or Choose folders… / Choose files…".
  - Add `FolderBrowser.choose({mode:'pick', multi:true})` (checkbox rows plus a "Selected (3)" tray) and use it for browser-mode import, removing the textarea.
  - In Electron, accept drops on the window and resolve paths with `webUtils.getPathForFile` (Electron 43; `File.path` is gone).
  - Turn the import dialog into a short sheet: sources → preview ("1,520 photos · 4.2 GB · 1,204 already in project · 12 videos skipped") → options (Keep folder structure | Organise by date `YYYY/YYYY-MM-DD`, Skip duplicates ✓) → Import. This brings PI-4 and PI-5 into the UI.
- **Open questions:** Is organise-by-date wanted? It changes folder names, which feed keyword tags.

### PI-12 — No way to cancel an import, and multi-tab or multi-process use can corrupt your view
- **Category:** Reliability / Feature
- **Impact:** Med · **Effort:** M
- **Problem:**
  - A 20k-file import cannot be stopped. `runProgressJob` has no cancel path (`server.js:46-69`), and Switch stays disabled until it finishes (`app.js:297-301`).
  - The active project is **server-global**. With `npm start` and two tabs, switching in one tab silently re-points the other, which then mixes stale UI state with the other project's data (and PI-1 makes this worse).
  - Nothing prevents two processes (e.g. `npm start` plus the desktop app, or two PCs on a NAS share) from opening and scanning the same `gallery.db`. SQLite over SMB in WAL mode is a known corruption risk.
- **Proposal:**
  - Add `POST /api/scan/cancel`, which sets `scanState.cancelRequested`. Check the flag in the importer copy loop and between scanner chunks (natural with PI-6), and finish with `phase:'cancelled'` after committing what has been done. Add a "Cancel" button on the scan bar.
  - Broadcast `{phase:'project-changed', projectId}` on the scan SSE bus. Other tabs then show "Project switched in another window — Reload".
  - Write `.smartgallery/lock` (`{pid, host, startedAt}`) on activate, and warn "This project is open on DESKTOP-ABC" when the lock is fresh and belongs to another pid or host.
- **Open questions:** Should cancel roll back copied files, or keep them and leave them indexable? Keeping them is simpler and safe.

### PI-13 — Every file-import photo gets an "imported" tag, and loose imports pile up as `Imported (n)`
- **Category:** Bug / UX
- **Impact:** Low–Med · **Effort:** S
- **Problem:** `importFiles` always targets `Imported`, `Imported (1)`, `Imported (2)`... (`importer.js:118`, `:130`). The UI never passes `subdir` (`projects.js:151`). Folder names become automatic keyword tags, and "imported" isn't a stopword (`keywords.js:14-19`). Every loose-file import therefore adds an "imported" tag that leaks into tag chips, tag combos (Apriori), and recommendations.
- **Proposal:** Add `imported`, `import`, `export`, `new folder` to the stopwords. Name file-import batches after their date (`Imported 2026-11-09`); the date tokens are already dropped by `extractKeywords`. Or put loose files into a single `Imported/<YYYY-MM-DD>` structure.
- **Open questions:** None.

### PI-14 — Local API exposes host folder listing and mkdir with no Host or Origin check
- **Category:** Reliability (security)
- **Impact:** Med · **Effort:** S
- **Problem:** `/api/fs/list` lists any directory on any drive, and `/api/fs/mkdir`, `/api/projects/new`, and `/api/import/*` create folders and copy files (`server.js:206-222`, `:452-471`). Loopback binding stops remote hosts, but not **DNS rebinding**: a malicious page whose domain resolves to `127.0.0.1` becomes same-origin with the fixed port 4173 and can read the directory tree. Nothing checks the `Host` or `Origin` headers.
- **Proposal:** Add a tiny middleware before the routes that rejects requests whose `Host` isn't `127.0.0.1:<port>` or `localhost:<port>`, and rejects state-changing requests whose `Origin` is present and foreign. Only a few lines, and it closes the whole class of attacks.
- **Open questions:** Should `HOST=0.0.0.0` (LAN use) be supported? If so, it needs an explicit allow-list or token.

### PI-15 — Code-quality cleanup in this area
- **Category:** Code quality
- **Impact:** Low · **Effort:** S
- **Problem:**
  - Dead native IPC: `pick-project-dir` and `new-project-dir` (`electron/main.js:138-153`, `electron/preload.js:16-17`) are never called. The header comment in `projects.js:5-6` and `README.md:79` still say New/Open use native pickers. The comment at `electron/main.js:8-10` describes the old global-cache model.
  - Error codes are misused: `INVALID_IMAGE_FORMAT` for "base folder is required" and mkdir failures (`project.js:69`, `server.js:153`, `:220`), and `WRITE_LOCK_FAILED` for "already a project" (`server.js:156`). The frontend can't tell these cases apart. Raw `EACCES: permission denied, mkdir '…'` messages reach the toast.
  - `IMAGE_EXTS` is duplicated in `electron/main.js:118` and can drift from `config.formats` (`config.js:114-121`).
  - `fsbrowse.list` re-runs `drives()` (26 synchronous `existsSync` calls, which can stall on disconnected mapped drives) and `shortcuts()` on **every** navigation. It also makes two synchronous `existsSync` calls per subfolder (`fsbrowse.js:43-55`, `:107`). Cache `places` for ~30 s and use `fs.promises`.
  - There are **no tests for `importer.js`**. Risky untested paths: `uniqueSubdir`/`uniqueDest` collisions, the progress counter when copies fail, mtime preservation, and import-into-self (PI-2).
- **Proposal:**
  - Remove the dead IPC, or use it as an opt-in "Use system dialog" link.
  - Use the codes `INVALID_REQUEST`, `ALREADY_A_PROJECT`, `PERMISSION_DENIED`, and map `e.code` to friendly messages.
  - Import the extensions from `src/config.js` in the Electron main process.
  - Add `test/importer.test.js` covering those cases with a temp dir and `sharp`-generated JPEGs (as the existing tests do).

## Quick wins

High impact or user-visible, small effort:

- **PI-1**: project/hash-scoped image URLs, which fixes wrong thumbnails after switching.
- **PI-2** (part 1–2): offer "Use the photos already here" plus auto-scan on New, and refuse to import a folder that is inside the project.
- **PI-8**: reset filters on project switch, and add Back/Esc to the launcher.
- **PI-9**: make `activate()` atomic.
- **PI-10** (bug part): stop pruning unavailable projects from Recent.
- **PI-7**: Location + Name for New project, with home/root warnings.
- **PI-13**: stopword "imported" and dated batch folders.
- **PI-14**: Host/Origin check middleware.
