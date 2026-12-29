# Phase 3: curation, stories, release readiness

Last updated 2026-12-29. Uncommitted on `main`.

## What there is now

| Area | State | Checked by |
|---|---|---|
| Tests | Only `test/*.test.js` are tests; helpers live in `test-support/` | `test/discovery.test.js` |
| Scope and counts | Actions say whether they use the matching photos or the whole event, with numbers. Matches, event size and selection are separate counts | `ui-check` |
| Timeline rows | Rows are divided for the most even heights; small groups share a row | `test/rows.test.js` |
| Photo analysis | Off, when needed (default) or in the background. A separate low-priority process that gives way to browsing, can be stopped, continues where it was, and is versioned. Its data can be deleted; decisions stay | `test/curation.test.js`, `ui-check-stories` |
| Review photos | Similar shots, bursts, duplicates, blurry, very dark, too bright, small. Choose another best, dismiss, bring back, protect | same |
| Best of an event | A varied selection over days and places | same |
| Stories | From an event, album, search or selection. 30 s, 1 min, 3 min or own length; title cards, animated route, chapters, captions, music, three shapes, undo, preview, MP4 | `test/stories.test.js`, `ui-check-stories` |
| Home | Offers a first story until one exists or it is turned down | `test/stories.test.js` |
| Installer | Install, upgrade, rollback, restore and uninstall on the real packaged app | `scripts/installer-check.js` |

Nothing deletes, hides or changes a photo. Quality (sharpness, light, size) and importance
(favorites, choices, covers, albums) are separate; importance always wins. "Protect" keeps a
photo out of the warnings (blurry, dark and so on) and only slightly raises its rank.

Catalog version 4 adds `photo_analysis`, `photo_choices`, `suggestion_dismissals` and
`stories`. The old catalog is backed up first. An older app refuses a version 4 catalog; to go
back, put the newest `gallery-v3-*.db` from the catalog's `backups` folder in place of
`gallery.db`, and move `gallery.db-wal` and `gallery.db-shm` away. Changes made after the
upgrade are then lost.

## Recommendation quality

Measured on INRIA Holidays (812 real photos; tuned on half, tested on the other half).

- Similar shots taken within 30 minutes: about 93% of the pairs found are the same scene, but
  only about 20% of all same-scene pairs are found. Most misses are different views. The
  threshold prefers missing a pair over a wrong one.
- Blur: about 95% of photos blurred by 2 px are flagged and about 1% of ordinary ones, among
  them mist and soft light. Light motion blur is mostly missed.
- Dark photos are often meant to be dark (sunsets, stars), so this is only a hint.

These numbers say nothing about taste. **No person has yet judged the suggestions on a private
library**; that is the open step before calling the selection good.

## Measurements

i7-10870H, 16 GB, Windows 11. The machine was not idle, so old and new code were run
alternately; compare within a row, not with Phase 2's table.

| 100,000 photos (`bench-ui`) | Before Phase 3 (2 runs) | Now (3 runs) |
|---|---|---|
| Warm first photo, median | 265, 264 ms | 268, 260, 280 ms |
| Cold first photo | 1,470, 1,266 ms | 1,316, 3,284, 1,317 ms |
| Typing p95 (20 samples) | 169, 126 ms | 308, 186, 216 ms |
| Search request alone, p95 (291 samples each) | 74.6 ms | 74.0 ms |
| Apply a search p95 | 254, 112 ms | 109, 125, 112 ms |
| Slowest frame, steady scroll | 50, 83 ms (first pass) | 17, 17, 17 ms (second pass; first pass 200 ms) |
| Elements on the page | 559, 563 | 852, 859, 844 |
| Server memory | 372, 318 MB | 369, 355, 361 MB |

The scrolling row is not like for like: the old script measures the first pass, when the
browser compiles its graphics code. Typing in the browser was slower in all three runs although
the server answers equally fast; with 20 samples the cause is open.

| 1,500 new files (`bench-scan`, 3 alternating runs) | Before Phase 3 | Now |
|---|---|---|
| First photo | 2.7, 3.5, 3.1 s | 2.6, 3.1, 2.9 s |
| Photos per second | 101, 95, 106 | 95, 100, 100 |
| Search p95 while scanning | 146, 66, 26 ms | 81, 74, 91 ms |
| Slowest frame | 250, 283, 532 ms | 316, 283, 467 ms |

Long frames during a scan remain. Most contain no script. Fewer image threads (16, 2, 1) made
no clear difference; graphics compilation is the likely but unproven cause.

| New work | Result |
|---|---|
| Analysis, app left alone | 16-27 photos/s, about 2 cores at low priority, 3 processes of 70-115 MB |
| Analysis while the app is used constantly | 1 photo/s; request p95 22.4 ms (22.6 ms without) |
| Analysis data | about 385 bytes per photo |
| Suggestions, 100,000 photos | 2-2.5 s in a separate thread; the server is held up about 0.15 s (was 2 s) |
| Story draft | 2,000 photos: about 0.1 s; 20,000 and more: 0.55 s, during which the server waits |
| One-minute story, 720p | 33 s to make, 13 MB |
| Thumbnail / analysis from the file | 12 MP 64 / 96 ms, 27 MP 78 / 110, 50 MP 122 / 164, 108 MP 195 / 254; two real iPhone photos 160 / 252 |
| Installer | 208 MB; installs in about 12 s |

The 12-108 MP files are enlarged photos, which decode faster than real ones of that size.

## Not verified

- A real external drive: none was connected. `subst` imitated one: unplugged in the middle of a
  scan (31 photos read, none marked missing, a rescan found all 250), browsed while away, and
  found again under another letter. Files were unchanged.
- HEIC and RAW speed, and a wide range of cameras: only two camera originals could be had.
- A clean Windows computer: the installer ran under another product name on this one.

## Local discovery: prototype, not in the app

270 Holidays photos, `onnxruntime`, 4 threads, 8-bit models. Runtime: 66 MB.

| Model | License | Download | Per photo | Memory | Text query |
|---|---|---|---|---|---|
| TinyCLIP ViT-8M | MIT | 24 MB | 38 ms | 264 MB | 26 ms |
| CLIP ViT-B/32 | MIT, as stated by the converted model's page | 153 MB | 62 ms | 402 MB | 9 ms |
| SigLIP base 224 | Apache 2.0 | 211 MB | 217 ms | 461 MB | 58 ms |
| MobileCLIP S0 | "other", to be read first | 55 MB | not tried | | |

Judged by eye from the top eight of 12 searches, without labels: all three do well on sunsets,
mountains with a lake and ruins, and mostly on boats and crowds. SigLIP is best at fish, CLIP
worst at snow. None can say "nothing found": for "a red car" none of the photos returned shows
one, yet each model still returned eight. Automatic tags would need a tested cut-off for that.

Faces: YuNet (MIT, 0.2 MB) took 13 ms per photo and SFace (Apache 2.0, 39 MB) 23 ms per face.
It found 71 faces, a statue and a carving among them; 62 were under 40 px wide in the 640 px
picture it looks at, too small to recognise reliably. Grouping by person was not tested.

Recommendation: TinyCLIP as an optional download for searching by content, with results shown
as "looks like", and no automatic tags or faces yet. It needs a new dependency and a model
download, so it waits for a decision.
