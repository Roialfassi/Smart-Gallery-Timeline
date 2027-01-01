# Release readiness, Phase 5

30 December 2026. **About candidate 1. For the current one read [RELEASE-DECISION.md](RELEASE-DECISION.md).**

**Release candidate:** `dist-installer/rc/Smart Gallery Timeline Setup 0.2.0-rc.1.exe` (208 MB, not
signed). `package.json` still says 0.1.0; the number for the release is yours to choose.

**Verdict:** ready for you and a few people you know to try. Before a public release, somebody has to
judge the suggestions and stories, and it should be installed on a clean computer.

## Acceptance

| Requirement | State |
|---|---|
| All automated tests | 395 of 395 pass on the finished code |
| Browser walkthroughs | All three pass, 52 steps; also the desktop app (`electron-check`) |
| A regression test for each defect | Yes, in `test/` or in a walkthrough, as noted below |
| No known critical loss of data | None known. One was found and fixed (1) |
| No silent damage to the catalog | None found when ending the app 41 times during nine kinds of job |
| Clear recovery | Backups are offered when the catalog is damaged or missing |
| Nothing personal sent without a yes | Yes, since (2). The installed app does ask GitHub for a new version once a day unless turned off in Help; that carries nothing about you or your photos beyond the internet address |
| Search p95 under 200 ms | Yes with 25,761 real photos; borderline with 100,000 on a busy computer |
| Warm opening under 1 s | Yes, worst 802 ms with 100,000 |
| Not slower than Phase 4 | Yes, after (10) and (11) |
| Installer verified | Yes, on this computer, under another product name |
| Human satisfaction | **Not evaluated. Nobody has judged the results yet** |

## What was found and fixed

| # | Issue and what it meant for the user | How to reproduce | Cause | Correction | Verified by | What remains |
|---|---|---|---|---|---|---|
| 1 | **Albums, tags and stories could seem gone** after a power failure while a backup was put back | End the app between the two renames, open the library | Without `gallery.db` an empty catalog was started without a word | The interrupted step is finished at the next opening; a missing catalog with backups offers those | `test/backups.test.js`, `interrupt-check` (7 moments) | A missing catalog **without** any backup still starts empty |
| 2 | **Opening any map told Esri which places** the photos are from, without asking | Open the map with the network log on | Street pictures were loaded straight away | Country outlines from the app; streets only after a yes, and off again in Settings | `ui-check` | Without streets you can't zoom in below country level |
| 3 | Theme, recent searches and other settings were forgotten at each start of the installed app | Set dark, restart | Another port each time, so another store in the browser | The same port is used again if it is free | `test/desktop-shell.test.js`, `installer-check` | If another program takes the port, they are forgotten once |
| 4 | Dated by their files, photos copied together looked like one burst and could be called superfluous | Copy photos without dates into a folder, Review photos | The copying time was taken for the time of the picture | Such dates no longer count as evidence | `test/curation.test.js` | They are still sorted by that date, and marked so |
| 5 | Search by content was sure about things that aren't there | "a kangaroo" without one | Everyday words that mean the same competed with the search | Those are left out; new limits, tested once on new photos | `evaluate-search`, `test/content-search.test.js` | 2 of 36 still wrong; more with lookalikes |
| 6 | Searches in Hebrew or Chinese showed wrong photos | Search in Hebrew | The model learned English | It says so and asks for English | `test/content-search.test.js` | Spanish, French and German work worse than English, without a warning |
| 7 | TIFF scans were left out without a message | Open a folder with .tif | Not in the list of formats | Added | `test/imagedecode.test.js`, a real TIFF | Tags for them stay in the catalog |
| 8 | On a full disk: "database or disk is full", an internal error; half a copy could stay behind | Let the catalog reach its limit | Errors from the disk were passed on as they were | Plain words for a full disk, a read-only folder, a missing drive, a busy or a damaged catalog | `test/backups.test.js` with SQLite's own refusal | A disk that is really full wasn't tried |
| 9 | Half-made backups, as large as the catalog, stayed after a crash during an upgrade | End the app during the upgrade | Only the next backup removed them | Removed at the next opening | `test/backups.test.js`, `interrupt-check` | None known |
| 10 | The map opened slower than in Phase 4 (made in this phase) | `bench-ui` | 834 separate outlines, each drawn again at every zoom | Three, coarser from far away | Phase 4 beside it | None known |
| 11 | Search by content slower than in Phase 4 (made in this phase) | `bench-discovery` | Synonyms compared with every photo | Only with those that can still win; the same 2,268 results | Phase 4 beside it | None known |
| 12 | Stories opened with a dull, dark or upright photo | Story from mixed photos | The sharpest photo was taken | It should fill the frame and be lively; marked photos go first | `test/stories.test.js`, videos looked at | Whether people like the choice |
| 13 | "United States" as the title for 24 years of photos; "2006 – 2024, 10 days"; "Singapore, Singapore" | Story from the whole library | A few located photos spoke for all | A place only if it fits; no count of days over years; no name twice | `test/stories.test.js` for the title | None known |
| 14 | Old tiles stayed on screen, or grey ones appeared, after quick changes | Two searches in quick succession | Tiles were lost between two updates | They are kept track of | `ui-check` | None known |
| 15 | "Undo" vanished when other news arrived | Press "Not this" while a scan ends | News replaced each other | Other news waits | `ui-check-phase4` | None known |
| 16 | Licences of FFmpeg and others weren't shown | Look for them in the app | Never written | Settings, Licences | `test/desktop-installer.test.js` | See the remaining issues |

Also: the story editor keeps the scenes under the preview on small windows, Home is centred on wide
ones, drafts are compared side by side with the changes in words, and camera names are readable.

## Interruptions

`scripts/interrupt-check.js`, with 101 real photos and a catalog of 60,000. The app is killed, started again
and the job repeated. Each time the catalog was sound, the originals were unchanged and the job completed.

| Job | Moments | | Job | Moments |
|---|---|---|---|---|
| Importing copies | 5 | | Making a video | 3 |
| Reading a folder | 3 | | Upgrading the catalog | 7 |
| Photo analysis | 5 | | Making a backup | 3 |
| Reading for content search | 3 | | Putting a backup back | 7 |
| Making a story | 5 | | | |

Killing a program isn't a power failure: what Windows holds in its own memory survives. The app
flushes the files that matter, but a real power cut wasn't tried. Half-made copies (`.sgt-….part`) stay up to
ten minutes after a crash during an import, and go with the next scan after that.

## The installer

Install of the last commit, use, upgrade with migration, analysis, a video, searching by content and
the map without internet, going back, restoring the backup, upgrading, uninstalling, installing once more: all
passed. 9 photos compared byte for byte after each step. An already installed Smart Gallery Timeline
was not touched. Setup refuses a folder that holds something else, also what someone left in the
app's own folder; it says so.

## The six styles

A 30-second video of each was made from the same 60 photos and looked at, picture by picture: nothing is cropped away,
upright photos stand whole, titles and captions are readable, order follows the dates, no photo appears
twice, music fades out. Classic, Cinematic and Documentary show photos before a blurred ground and differ mainly in type,
bars and title; Journal, Minimal and Family are clearly distinct. Real music and the beat were not tried:
the sound was a test tone, and pictures don't follow the beat. In the title pictures, a photo is behind the text
on purpose and may be cropped.

## Not tested

| What | Why |
|---|---|
| External USB hard disk, slow storage | None connected |
| A real network drive | Only this computer's own share |
| 8 GB of memory, a slower processor | This computer has 16 GB |
| A full disk | Imitated through SQLite and file errors |
| 100,000 real photos | 25,761 was the most available |
| A clean Windows computer | None; Windows Home has no Sandbox |
| A signed update | No signing key is set up |
| Your own photos | Not opened without your permission |
| What people think of it | Needs people: `HUMAN-EVALUATION.md` |
