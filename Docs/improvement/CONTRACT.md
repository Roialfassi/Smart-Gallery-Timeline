# Improvement programme: shared contract

Everyone working on this programme follows this file. If a contract here cannot work, stop
and report it to the orchestrator instead of changing it alone.

## Ground rules

1. **Only the owner of the repo makes commits.** Never commit, stage, stash, reset, check out
   or switch branches. The working tree holds uncommitted work that must be preserved.
2. **Edit only files you own** (table below). Need a change elsewhere? Put it in your report
   with the exact file, function and change.
3. **Do not run** `npm install`, `npm start`, `npm test`, `npm run electron|pack|dist`, or
   `scripts/rebuild-native.js`. They can swap the shared native SQLite binary under other
   workers. Run tests with `node --test test/<file>.test.js`.
4. **Never touch real user data.** Use new temp directories, and set `SGT_CACHE_DIR` to a temp
   directory whenever the server or project code runs. Delete only the temp directory you made.
5. No new dependencies. No telemetry. The app must keep working offline.
6. Verify the review finding against the current code before fixing it; some may be resolved.
7. Each fix gets a regression test that fails without it. Report what you ran and what failed.

## Wave 1 ownership

| Worker | Files |
|---|---|
| Desktop | `electron/**`, `build/**`, `scripts/build-installer.js`, `scripts/doctor.js`, `.github/workflows/**`, `test/update-utils.test.js`, new `test/desktop-*.test.js` |
| Write-back and tags | `src/services/exifwriter.js`, `keywords.js`, `recommend.js`, new `src/services/xmp.js`, new tests for these |
| Library engine | `src/db/**`, `src/config.js`, `src/runtime-paths.js`, `src/services/{project,scanner,importer,fsbrowse,thumbnails,hashing,imagedecode}.js`, `test/isolation.test.js`, `test/hashing.test.js`, `test/imagedecode.test.js`, new tests for these |
| Dates and places | `src/services/{metadata,geocode,naming,rollups,journeys,spatial,clustering}.js`, `scripts/build-countries.js`, `data/countries.json`, their existing tests, new tests for these |
| Video | `src/services/exportvideo.js`, new `src/services/video/**`, new tests for these |
| Orchestrator | `src/api/**`, `src/index.js`, `src/services/{grouping,segments}.js`, `public/**`, `package.json`, `README.md`, `Docs/**`, `test/state-guards.test.js`, `test/grouping.test.js`, `test/segments.test.js` |

## Database contract (Library engine implements)

Versioned migrations with `PRAGMA user_version`, each in one transaction. Before migrating a
non-empty older catalog, write a consistent backup to
`.smartgallery/backups/gallery-v<old>-<timestamp>.db` using SQLite's own backup or
`VACUUM INTO`. Refuse a catalog newer than the app with `errorCode: 'CATALOG_TOO_NEW'`.

New `photos` columns:

| Column | Meaning |
|---|---|
| `date_local TEXT` | Wall clock where taken, `YYYY-MM-DDTHH:MM:SS`, no zone. Indexed. Backfilled from `date_taken` + `tz_offset` |
| `tz_source TEXT` | How the offset was found |
| `favorite INTEGER NOT NULL DEFAULT 0` | |
| `hidden INTEGER NOT NULL DEFAULT 0` | Hidden from normal browsing |
| `added_at TEXT` | UTC ISO, when first indexed |

`date_taken` stays UTC and is used only for ordering and gap maths. Display, day/month/year
buckets and filters use `date_local`.

New tables:

- `meta(key TEXT PRIMARY KEY, value TEXT)`
- `albums(id INTEGER PRIMARY KEY, name TEXT NOT NULL, cover_photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`
- `album_photos(album_id, photo_id, position INTEGER NOT NULL, PRIMARY KEY(album_id, photo_id))`, cascading
- `event_edits(photo_id INTEGER PRIMARY KEY, kind TEXT NOT NULL)`, cascading. `kind` is `'split'` (always break before this photo) or `'merge'` (never break before it)
- `event_meta(photo_id INTEGER PRIMARY KEY, title TEXT, cover_photo_id INTEGER)`, cascading. Attached to the first photo of an event
- `photo_tag_suppressions(photo_id, tag_id, PRIMARY KEY(photo_id, tag_id))`, cascading
- `memory_hides(kind TEXT, key TEXT, PRIMARY KEY(kind, key))`

`photos.file_path` stays absolute. When a project opens at a different location from
`meta.base_dir`, all stored paths are rebased in one transaction before anything else runs.
Photo ids, tags, favourites, albums and edits must survive this and must survive rescans.

`project.json` gains a stable random `id`. `project.getActive()` returns `{ id, baseDir, name }`.
If a copied project shares an id with another at a different path, that is acceptable: image
URLs also carry the content hash.

## Service contracts

- `extractMetadata()` also returns `date_local` and `tz_source`. *(Dates)*
- `scanDirectory(path, { onProgress, signal })`, `importFolders({ sources, onProgress, signal, allowDuplicates })`,
  `importFiles({ files, subdir, onProgress, signal, allowDuplicates })`. *(Library)*
- `importer.estimate({ sources, files })` returns `{ photos, bytes, unsupported, freeBytes, enough }`. *(Library)*
- `project.createProject({ baseDir, name })` indexes nothing itself. The server starts a scan
  afterwards, so indexing in place means "create, then scan". *(Library)*
- Progress events *(Library)*:
  `{phase:'discovery', found}`, `{phase:'copy', copied, attempted, total}`,
  `{phase:'ingest', processed, total, unchanged, added}` (`total` counts only files needing work),
  `{phase:'batch', added, updated}` after each committed batch, `{phase:'issue', issues}` with a running count.
- Scan summary: `{ added, updated, moved, missing, skipped, failed, thumbnailFailed, cancelled,
  unreachable: [paths], ignored: {ext: count}, issues: [{path, stage, reason}] (max 200) }`.
  Imports add `{ copied, skippedDuplicate, copyFailed }`. An aborted signal resolves with
  `cancelled: true` and keeps every batch already committed.
- Thumbnail tiers: `GRID` (fits 400x400), `PREVIEW` (fits 1600x1600, on demand), `LARGE`
  (2048, on demand). `MICRO` stays accepted as an alias of `GRID`. `resolveThumbnail(id, tier)` is unchanged. *(Library)*
- `writeTagsToJpeg(filePath, tagNames, { expectedHash })` returns `{ file_size, mtime }`. Writes
  only XMP `dc:subject`; every other byte of metadata and image data is unchanged, or it
  throws and leaves the original untouched. *(Write-back)*
- `recommend(photoId)` and `regenerateFolderTags()` keep their signatures; the latter respects
  `photo_tag_suppressions`. *(Write-back)*
- `journeys.segmentTrack(points)` is exported for the map and the video. *(Dates)*
- `exportMp4({ photoIds, filters, excludeIds, secondsPerPhoto, aspect, quality, transition,
  motion, background, title, musicPath, signal, onProgress })`. `photoIds` wins over `filters`
  and its order is preserved exactly. No hidden photo cap. *(Video)*
- Error objects carry `errorCode`. Added codes: `VALIDATION_ERROR`, `BUSY`, `ALREADY_A_PROJECT`,
  `PERMISSION_DENIED`, `DISK_FULL`, `METADATA_UNSUPPORTED`, `CATALOG_TOO_NEW`, `CATALOG_UNREADABLE`, `CANCELLED`.

## Later waves

Wave 2 is the server API, search, selection and albums. Wave 3 is the interface. Wave 4 is
memories, benchmarks, end-to-end checks and documentation. Ownership is reassigned before each.
