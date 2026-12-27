# Phase 2: product experience

Last updated 2026-12-27. Work is uncommitted on `ux-improvements`.

## Done

| Area | What there is now | Checked by |
|---|---|---|
| Search | One box for places, dates, holidays, tags, cameras, folders, file names, events, albums and favorites, combined freely; suggestions, recent searches, counts, removable tokens. The filter panel edits the same search. | `test/search.test.js`, `ui-check` |
| Timeline | Virtualized rows, date ruler and jump by year and month, sticky date, photo size, groups by day, event, month or year; the place on screen is kept when any of these change | `ui-check`, `bench-ui` |
| Events | Rename, cover, split, merge; kept after a rescan and matched by time when photos are added or removed | `test/events-albums.test.js`, `ui-check` |
| Selection | One selection for every view: single, range, event, search. Favorite, album, tags, map, slideshow, video, export copies. Order is kept | `ui-check` |
| Main path | Search for Italy, open the trip, select photos, create a video, watch it | `ui-check` |
| Start | Browse a folder without copying, or make a library with copies; previews while a drive is away; find a moved folder | `test/linked-library.test.js`, `ui-check` |
| Home | On this day, trips, forgotten memories, favorites, recently added, year in review, places, collections; each can be hidden | `test/memories.test.js`, `ui-check` |
| Look | New layout, light and dark, SVG icons, empty and error states, 1024 × 640 | `ui-check` screenshots |
| Demo | 46 CC0 or public domain photographs, license checked on each Wikimedia Commons page; sources in `assets/demo/photos.json` | `ui-check` |
| Catalog | Version 3 (cities, lasting event corrections), with a backup before upgrading | `test/library-db.test.js` |

Checks on 2026-12-27: 316 tests pass, 19 of 19 browser steps pass without page errors, the
desktop app starts (`--smoke-test`) and passes `scripts/electron-check.js`.

## Measurements

Intel i7-10870H (8 cores), 16 GB memory, WD SN530 NVMe SSD, Windows 11, Node 24.18, headless
Chrome at 1400 × 900. Libraries are made by `scripts/bench-library.js`: the catalog rows and
thumbnails are synthetic. One run per size, two for 100,000 (the worse value is shown).

| `scripts/bench-ui.js` | Target | 1,000 | 10,000 | 50,000 | 100,000 |
|---|---|---|---|---|---|
| Cold start, first photo | – | 721 ms | 795 ms | 811 ms | 1,241 ms |
| Warm open, first photo (median / worst) | < 1 s | 67 / 82 ms | 88 / 201 ms | 131 / 155 ms | 210 / 317 ms |
| Suggestions while typing, p95 (includes the typing pause) | < 200 ms | 172 ms | 189 ms | 178 ms | 174 ms |
| – slowest of 20 | – | 182 ms | 200 ms | 202 ms | 265 ms |
| Apply a search or filter, p95 | < 200 ms | 19 ms | 34 ms | 90 ms | 87 ms |
| Select a photo, slowest of 12 | < 100 ms | 97 ms | 74 ms | 38 ms | 58 ms |
| Steady scrolling | ~60 fps | 60 | 59 | 59 | 57 |
| – slowest frame | – | 17 ms | 67 ms | 67 ms | 183 ms |
| Drag through the whole library | ~60 fps | 60 | 60 | 60 | 60 |
| Most elements on the page | bounded | 446 | 563 | 546 | 556 |
| Page memory / server memory | bounded | 2 / 86 MB | 6 / 118 MB | 8 / 254 MB | 11 / 321 MB |
| Thumbnails fetched and decoded per second | – | 704 | 738 | 757 | 729 |
| Open Home / Map | – | 39 / 141 ms | 67 / 261 ms | 105 / 543 ms | 160 / 986 ms |
| Requests by hidden views | 0 | 0 | 0 | 0 | 0 |

`scripts/bench-scan.js`, 1,500 real JPEG files of about 0.2 MB: first photo on screen 2.3 s after
choosing the folder, all in 12.5 s (120 per second). While scanning, a search took 10 ms
(median), 28 ms (p95), 305 ms at worst; the slowest frame was 483 ms. Switching to a
library of 10,000 photos took 99–372 ms, of 100,000 photos 695–1,122 ms.

## Known limits

- Targets are met on this computer only; no slower machine, hard disk or real external drive was
  measured. An unplugged drive was imitated by renaming the folder.
- Selecting in the 1,000-photo run was close to its limit (97 ms), and one frame of 67–183 ms
  remains in each longer scroll. Neither cause is known.
- Opening the map with 100,000 photos takes about a second.
- Server memory grows with the library (about 320 MB at 100,000), because search and Home use a
  list held in memory.
- Real camera files are larger than the demo's, so a first scan will be slower per photo.
- The installer was not built or installed in this phase.
- Searching for a country finds photos taken inside it, so "Italy" leaves out Vatican City. The
  trip itself shows both.

## Left to decide

- `public/vendor/markercluster/` is no longer used and can be removed.
- `public/js/clusters.js` was removed; its tag combinations are now in the filter panel.
