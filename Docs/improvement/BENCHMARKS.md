# Benchmarks, Phase 5

30 December 2026. i7-10870H, 16 GB, one internal NVMe SSD, Windows 11 Home, Node 24.18.

**Read this first.** While these were taken the processor ran at its base speed (2.2 GHz) and other
programs used it. Absolute times are therefore higher than in Phase 4. Whether something got slower
was decided by running the Phase 4 code and this one in turn on the same computer.

## Against the targets

| Target | Result | Met? |
|---|---|---|
| Ordinary search, p95 under 200 ms | 25,761 real photos: server 42 ms, plus about 50 ms typing pause. 100,000 made-up photos, key press to painted list: 193 and 209 ms (Phase 4 code beside it: 164 and 199) | Yes with 25,000 photos. **Borderline with 100,000** on a busy computer; 99 to 107 ms when it was quiet, in Phase 4 |
| Opening a library again in under 1 s | 25,761 real photos: 188 to 400 ms to the first photo. 100,000 made-up: 385 to 648 ms, worst 802 | Yes |
| Not slower than Phase 4 | See below. Two slowdowns were found and removed | Yes, within what 40 to 80 samples can show |

## Real photos

`scripts/real-check.js`. 25,761 different photographs: 812 camera originals of 2 to 5 MB from INRIA
Holidays and 24,949 smaller ones from COCO. Not a private library, and most have no date or place.

| | |
|---|---|
| Reading all of it the first time | 231 s, 112 photos a second |
| Answers from the app meanwhile, p95 | 149 ms |
| Server memory at most while reading | 400 MB |
| Looking for changes afterwards | 1.0 s |
| Opening until the first photo is seen (4 times) | 400, 202, 243, 188 ms |
| Ordinary searches, server only, median / p95 | 24 / 42 ms |
| Page memory after 6 and 12 rounds of browsing | 36.9 and 37.1 MB, 1,459 elements both times |
| Server memory after 6 and 12 rounds | 462 MB both times |
| The folder afterwards | Names, sizes, dates and 300 files byte for byte the same |

One round is 25 jumps through the timeline, 12 photos in the viewer, the map, albums, Home and two
searches. Memory levels off; hours of use were not tried.

101 camera originals alone (about 3 MB each): 43 to 47 a second.

### A network path

1,001 photos through Windows file sharing (`\\localhost\c$`) and directly. This tests the code for network
paths, **not** the speed or the failures of a real network.

| | Shared | Direct |
|---|---|---|
| Reading | 108 a second | 133 a second |
| Looking for changes | 0.5 s | 0.1 s |
| Opening again | 32 to 41 ms | 27 to 45 ms |

### Formats

Two CR2, two NEF, one HEIC, a TIFF, a PNG and a 54-megapixel JPEG: all read, all shown correctly.
TIFF was silently left out before. ARW, DNG, RAF, ORF, RW2 and CR3 were not tried.

## 100,000 made-up photos, this version and Phase 4 in turn

| `bench-ui`, two runs each | Now | Phase 4 |
|---|---|---|
| Opening again, median | 385, 648 ms | 397, 391 ms |
| Typing p95 (few samples) | 275, 185 ms | 276, 278 ms |
| Applying a search, p95 | 141, 251 ms | 148, 135 ms |
| Steady scrolling | 60 a second | 60 a second |
| Server memory | 372, 358 MB | 350, 364 MB |

The second run of this version was slower in places than the first; the spread is as large as the
difference.

| Map with 100,000 photos | Now | Phase 4 |
|---|---|---|
| First opening, with the slow outlines | 3.6, 2.0 s | 1.3, 1.5 s |
| First opening, after the fix | **1.8, 1.6 s** | 1.8, 2.8 s |

| Searching by content, 100,000 photos | New words, median / p95 | Same words again |
|---|---|---|
| Before the fix | 636 / 728 ms | 262 ms |
| After the fix | **555 / 634, 521 / 607 ms** | 188, 184 ms |
| Phase 4, in the same series | 560 / 731, 508 / 609 ms | 233, 182 ms |

On a quiet computer Phase 4 had 302 / 339 ms.

## The search model, for real

`scripts/model-check.js` downloads the 40 MB from the public addresses into an empty folder.

| | |
|---|---|
| Stopped halfway, connection broken | Continues where it was; every file is checked by SHA-256 |
| A damaged file | Noticed, repaired by downloading that file |
| Pause and continue reading photos | Continues without starting over |
| First search, process starting (316 photos) | 1.5 s |
| New words, median | 728 ms on the busy computer |
| Reading photos | 7 a second on the busy computer; about 21 when quiet, in Phase 4 |
| Removed | Files and descriptions are gone; ordinary search is unaffected |

## How often search by content is right

`scripts/evaluate-search.js`. The limits for "Looks like" and "Might be" were chosen on the 5,000 COCO
val2017 photos and then tried **once** on 4,000 others from train2017 with other words. These are the
numbers of that single try.

| 107 searches for something that is there | |
|---|---|
| Right among the first 5 / 10 | 80% / 76% |
| "Looks like": right | 94% of 1,037 |
| Everything shown: right | 79% of 3,624 |

| By kind | Searches | Right among the first 10 | "Looks like": right |
|---|---|---|---|
| Things | 78 | 77% | 95% of 705 |
| Indoors | 7 | 84% | 96% of 137 |
| Food | 8 | 73% | 90% of 104 |
| Outdoors | 6 | 70% | 96% of 75 |
| Celebrations | 5 | 62% | 63% of 16 |
| Night | 3 | 77% | none shown |

Celebrations and night rest on very few searches. The worst: fork, knife and spoon (nothing right in ten), mouse.

| Size of the thing in the picture | Photos in which it was found |
|---|---|
| Under 1% | 9% |
| 1 to 5% | 13% |
| 5 to 20% | 27% |
| Larger | 41% |

| Searches for something that is not there | "Looks like" | "Might be" only | Nothing |
|---|---|---|---|
| Never in the photos (36) | 2 (a lobster, fencing) | 22 | 12 |
| Its own photos taken out, lookalikes left (107) | 26 | 67 | 14 |

In Phase 4, 5 of 23 absent things were shown as sure; now 2 of 36. The words and photos differ, so this is
an indication, not a proof of the size of the improvement. With lookalikes in the library it is
still sure of something wrong in a quarter of the searches.

| Language | Right among the first 10 (English, same searches: 86%) |
|---|---|
| French | 59% |
| Spanish | 51% |
| German | 27% |
| Chinese | 3% |
| Hebrew | 0% |

The model learned English. Other scripts now get an explanation instead of wrong photos.

The 4,000 photos have been used up as a test. A new calibration needs new ones.
