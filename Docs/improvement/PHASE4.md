# Phase 4: finding by content, better choices, better stories

Last updated 2026-12-29. Uncommitted on `main`. Computer for all timings: i7-10870H, 16 GB, Windows 11.

## What there is now

| Area | State | Checked by |
|---|---|---|
| Search by content | Optional. 40 MB download after consent, every file checked by SHA-256, resumable. Processor only, in low-priority processes. Pause, continue, delete. Results apart from exact matches; never tags | `test/content-search.test.js`, `ui-check-phase4` |
| Review photos | Three settings for how readily photos are put together, reasons per group, compare with one zoom, wrong group, "meant to be dark/soft", preferences learned from at least 8 choices, with a reset | `test/curation.test.js`, `ui-check-phase4` |
| Stories | Locked scenes, drafts to compare and restore, six styles, transition per scene, chapters to jump to, music volume and fades, four export presets, expected size and time | `test/stories.test.js`, `ui-check-phase4` |
| Large stories | No limit of 20,000 photos: every photo is considered, with a share for each year, for places, named events, favorites and own choices | `test/stories.test.js` |
| Backups | Weekly, before updates and on request; put back from Settings, or offered when the catalog is damaged | `test/backups.test.js`, `ui-check-phase4` |
| "How good are the suggestions?" | Off until turned on; counts in the library only; can be copied as totals or deleted | `test/curation.test.js`, `ui-check-phase4` |
| Faces | A separate prototype in `prototypes/faces`, not in the app | `test/faces-prototype.test.js` |

The catalog is now version 5; the version 4 file is backed up first and an older app refuses the new
one. The six styles are drawn by the browser for the preview and by `sharp` for the video;
`ui-check-phase4` compares the two for a title, a chapter and a photo.

## Speed

**Search suggestions.** The slower typing noted in Phase 3 was not a regression: 80 samples per version,
alternating, 100,000 photos. From the last key press until the list is painted:

| | Before Phase 3, median / p95 | Now, median / p95 |
|---|---|---|
| Whole query at once | 73 / 104 ms | 76 / 99 ms |
| Key by key | 65 / 99 ms | 69 / 107 ms |
| App just started, first searches included (160 samples) | p95 210 ms | 73 / **198 ms**, worst 230 |

About 50 ms is the deliberate pause for more typing. The rest is the server (19 / 54 ms); building
the list and layout take under 1 ms. The slow ones are the first two searches after a start with a
new browser profile, when the graphics code for the panel is compiled (80-150 ms of painting). So
the 200 ms target is met with a wide margin in use, and narrowly right after the first start.

**Pauses while scanning.** Frames of 150-400 ms come from the browser compiling its graphics code
when photos are first drawn in a new installation, not from the scan. First scan ever: 7 frames
over 50 ms, worst 400 ms, scripts blocked the page for at most 23 ms. Next scan in the same
window: 2 frames, worst 150 ms, no script. With the graphics card off they disappear. Nothing in
the app can move that work off the page, so the very first one remains.

| `bench-ui` | 1,000 | 10,000 | 50,000 | 100,000 |
|---|---|---|---|---|
| Warm first photo, median | 78 ms | 76 ms | 129 ms | 219 ms |
| Cold first photo | 536 ms | 567 ms | 624 ms | 980 ms |
| Typing p95 (few samples, first ones included) | 156 ms | 147 ms | 160 ms | 167 ms |
| Apply a search, p95 | 28 ms | 34 ms | 63 ms | 67 ms |
| Worst frame, steady scroll | 17 ms | 50 ms | 50 ms | 33 ms |
| Server memory | 86 MB | 121 MB | 203 MB | 369 MB |

| `bench-discovery` | 1,000 | 10,000 | 50,000 | 100,000 |
|---|---|---|---|---|
| First search, process starting | 1.1 s | 1.1 s | 1.7 s | 2.4 s |
| New words, median / p95 | 217 / 237 ms | 216 / 243 ms | 249 / 268 ms | 302 / 339 ms |
| Same words again | 16 ms | 16 ms | 63 ms | 110 ms |
| Ordinary search meanwhile, p95 | 17 ms | 17 ms | 22 ms | 26 ms |
| Search process (ends after 4 idle minutes) | 214 MB | 213 MB | 244 MB | 239 MB |
| Added to the catalog | 0.7 MB | 6.8 MB | 34 MB | 68 MB |

The process is normally started when the search box is opened, so the first row is mostly hidden.
Reading photos: 300 real ones in 14 s with three processes while nothing else was used, or
roughly 1.3 hours for 100,000 (calculated, not run). It gives way to browsing.

| 100,000 photos, analysed and described (made-up data) | Time | Server held at most |
|---|---|---|
| Suggestions, any setting | 2.3-2.4 s | 93 ms |
| Three-minute story from 2,000 / 20,000 / 100,000 | 0.1 / 0.7 / 3.1 s | 97 ms |
| Backup | 1.7 s | 12 ms |

The story from 100,000 has all 12 years and 12 cities among 46 photos.

## How often is search by content right?

TinyCLIP ViT-8M/16 (MIT) on ONNX Runtime Web 1.31.1 (MIT). COCO val2017 photos with their labels as
the truth. Limits were set on one half of the photos and words and then tried once on the other:

| Test half, 56 searches for something that is there | |
|---|---|
| Right among the first 5 / 10 | 84% / 79% |
| Found among the first 100 | 73% |
| Shown as "Likely": right / found | 89% of 543 / 17% |
| "Likely" and "Possible" together: right / found | 72% of 1,706 / 43% |

| Searches for something that is not there | "Likely" | "Possible" | "No confident match" |
|---|---|---|---|
| Never in the labels (17) | 3 | 9 | 5 |
| Rare things, their few photos taken out (6) | 2 | 0 | 4 |
| Common things taken out, similar scenes left (56) | 21 | 32 | 3 |

So "Likely" is right about nine times in ten when the thing exists, but **it doesn't reliably say
that something is absent**: 5 of 23 absent things got a "Likely" photo (a kangaroo, a snowman, golf, a
cactus, a graduation), and more when lookalikes are around. The page says that results are judged by
the pictures alone and some will be wrong. Small things (knife, bowl, carrot) are weak, and so was
"birthday cake" (3 right of the first 10). COCO labels leave out things that are visible, which counts
some right answers as wrong. COCO isn't a private photo library; expect other numbers there.

The larger TinyCLIP 40M/32 was not better on the first half (AUC .892 against .925) and needs
86 MB and 420 MB of memory.

## Similar photos

INRIA Holidays, the half not used for tuning, pairs taken within 10 minutes:

| Setting | Pairs found that are right | Of all right pairs, found |
|---|---|---|
| Only sure ones (as in Phase 3) | 90% | 24% |
| Balanced (default), without search by content | 91% | 34% |
| Balanced, with it | 92% | 71% |
| More, without / with | 93% / 81% | 45% / 92% |

"Right" there means the same scene, also from another side, so it is no proof that a photo is
superfluous. In 6 of 129 groups (balanced, with content) scenes were mixed. Different views of one place
are shown separately, only under "More", and never as superfluous. Identical files are always
found by their content. Looks, time, place, content, sharpness and light are used. Faces and
closed eyes are not looked at. Nothing is ever deleted or hidden.

## Faces: can it be done?

YuNet (MIT) finds faces, SFace (Apache 2.0) measures them. Labelled Faces in the Wild, people split in
two halves, limit chosen on one:

| Test half: 1,307 faces | |
|---|---|
| Groups that mix people | 0 of 283 |
| Pairs of the same person found | 96.3% |
| People in one piece | 270 of 280 |
| Faces reported in 500 COCO photos without people | 8 photos |
| Per photo and thread | 229 ms, p95 348 (six at once) |
| Memory per process | up to 306 MB |

Technically feasible. **Not recommended for the app yet:**

- LFW is easy: adult public figures, mostly facing the camera, large faces that a detector had found
  before (so "100% found" there says nothing). Children, siblings, ageing and small faces
  weren't tested, and those are what a family library consists of.
- The licences cover the model files. SFace's page doesn't settle the rights to the photos it was
  trained on; that needs an answer before distribution.
- The measurements are biometric data and are stored unencrypted in the prototype. That needs
  a decision about protection, consent of the people shown, and backups.

Merging, splitting, forgetting a person and deleting everything work. It uses none of the
search-by-content data, and the app contains no face code.

## Fixed on the way

- Some Canon RAW files showed no picture: their sensor data looks like a wide JPEG and was taken for
  the preview. Found with a real file.
- The story preview kept its old time when the scenes changed.

## Real files and the installed app

Three CR2, two NEF and one HEIC, all real: indexed, analysed, described and drawn in a story; files
unchanged. The packaged app was installed, upgraded from the last commit, used, rolled back, upgraded
and removed under another product name. The content model runs in Electron's own runtime (20 photos,
5 s including the start). The installer stays at 208 MB; it holds 0.1 MB for search by content.

## Not verified

- **Whether anybody likes the suggestions, stories or styles.** No person has judged them. Turn on
  "How good are the suggestions?" and use the app for that; until then nothing here says that
  the choices match anyone's taste.
- A real external drive and a clean Windows computer: neither was available. ARW, DNG, RAF, CR3.
- A complete reading of 100,000 real photos.
- The styles use Windows fonts; elsewhere the nearest font is used and wasn't looked at.
