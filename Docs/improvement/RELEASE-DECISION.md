# Release candidate 6: decision

1 January 2027. `dist-installer/rc6/Smart Gallery Timeline Setup 0.2.0-rc.6.exe`

| For | Decision | Because |
|---|---|---|
| **You, on this and other computers of yours** | **GO** | Every check that could be made here passes |
| **A few people you know (private beta)** | **NO-GO until two things are done**, then GO | 1. Install this file once on a clean Windows computer (list below). 2. Decide about the FFmpeg source, which the GPL asks for whenever the installer is passed on (`LICENSING.md`, A) |
| **Everybody (public release)** | **NO-GO** | The two above; no signature; Esri's terms; no licence for the app; nobody has judged the suggestions yet; no USB hard disk or network drive tried |

For the beta, turning streets off or settling Esri's terms (`LICENSING.md`, B) is advised as well.

## The file

| | |
|---|---|
| Version | 0.2.0-rc.6, the same in the installer's name, the program, `package.json`, About and Settings |
| Size | 208,459,277 bytes |
| SHA-256 | `d43cd4dd81cc4375a32a843c524dd911fc78e4f1fde5034038396efe4813f4cc` |
| Signature | None |
| Source | `16d1afd` and 153 uncommitted files; fingerprint `4dce0f28d7d543e9…` |
| Contents | 1,153 files, the same as the ones tested |
| Built with | Windows 11 Home 26300, Node 24.18.0, Electron 43.3.0, electron-builder 26.15.3, NSIS 3.04 |

Everything else is in `RELEASE.json` beside the installer; `RELEASING.md` says how it is made.

## What changed since candidate 5

Agreed with the owner on 1 January: the map always stays, to look (Show) or to say where and when (Tag).

| # | What | Checked by |
|---|---|---|
| 1 | The map is always in the bar on the left. It opens in Show when a photo has a place, otherwise in Tag | `ui-check-noplaces` |
| 2 | Show: trips in order of time under the map, named like "Italy, September 2023"; go there, look inside, Play; by trips, days, months, years or everything. Photos without a place are groups of their own that follow the same steps, and can be left out | `ui-check-map`, `test/places.test.js` |
| 3 | Tag: accept a suggestion, type a city or country, click the map, or drag photos onto it. The app fills in nothing by itself | `ui-check-map`, with a real mouse drag |
| 4 | Dates: a day, month or year for photos without a real date; a wrong camera clock put right. Photos known only to the month or year stay out of "on this day" and holidays | `ui-check-map`, `test/places.test.js` |
| 5 | Recorded places and dates can be corrected, removed and brought back. Every change can be undone until the app closes (the last 20) | The same |
| 6 | Kept in the catalog only (schema 8); no photo file is written to. It survives reading again and moving the library | The same; every file compared |

**Candidate 5 refuses a library once this one has opened it.** 0.1.0 doesn't check, so don't go back to it. The backup made before the upgrade can be used with them.

Writing places and dates into the photo files is agreed for the release after this one.

With 100,000 made-up photos the groups take 0.8 s the first time and 0.1 to 0.3 s afterwards, tagging a group 0.3 s, tagging all
100,000 at once about 8 s.

## What changed between candidates 4 and 5

Asked for by the owner on 30 December. The photos in question have no locations at all.

| # | What got in the way | Now | Checked by |
|---|---|---|---|
| 1 | Nothing to look at while a library is read | Its photos are shown as they come in, with progress, tips and a heart. "Look around now" ends it at any time. From 60 photos on; for later additions a button offers it | `ui-check-noplaces` |
| 2 | What the app is good for was hidden in menus | Home begins with "What would you like to do?" on the user's own photos. Calendar, Stories and Clean up are in the bar on the left; the first screen names four uses | `ui-check-noplaces` |
| 3 | Closing a large photo was abrupt | It returns to its thumbnail while the page reappears, and the page can be used at once. A mouse's back button and Alt+Left close it. Without motion when Windows is set so | `ui-check-noplaces` |
| 4 | Without locations: no trips, no story suggestion, dates as names, an empty map | Events take their folder's name; Big days, the same month through the years, folder collections and filters, a calendar; the map steps aside | `test/places.test.js`, `ui-check-noplaces` |
| 5 | Photos without a location could never get one | An event, selection or photo can be given a city, offline, with suggestions from folder names. Kept in the catalog only (schema 7), never replaces a recorded place, survives reading again, can be undone | `test/places.test.js` |

The catalog gets a new version, so candidate 4 and older can't open a library once this one has. The backup made before the
upgrade can.

## What changed between candidates 2 and 4

These came from the first real use, by the owner, of version 0.1.0 on a folder with 2,668 photos.

| # | What got in the way | Now | Checked by |
|---|---|---|---|
| 1 | A library made by 0.1.0 and never read stayed empty when opened | It is read | `ui-check` |
| 2 | New photos only appeared after "Look for changes" | The app looks by itself when a library is opened and when you come back to the window. It says something only if there is news, and gives way at once to anything you start | `ui-check`, `test/linked-library.test.js` |
| 3 | Every start led to the first screen | The library that was open last opens. If that ended the app before, it doesn't try again by itself | `ui-check` |
| 4 | The desktop app had its own list of folders | Windows' own folder window | **Not automated: the window belongs to Windows** |
| 5 | Dragging a folder onto the window did nothing | It opens, or is copied into a library with copies | `electron-check`, with a real drop |
| 6 | Right-click on a photo did nothing | A menu with what can be done with it, or with the whole selection | `ui-check` |
| 7 | Photos lying directly in the library's folder gave every event the name of that folder | Such events are named after their place or date | `test/event-names.test.js` |
| 8 | The first screen had two equal choices; messages such as "Up to date: 46 new" | One clear first choice; "46 photos added" | Looked at |
| 9 | The program, Setup and shortcuts had the default icon | The app's own | `test/desktop-installer.test.js` |

Candidate 3 was never handed over.

## What changed since candidate 1

| # | What could happen | Now | Checked by |
|---|---|---|---|
| 1 | **A library whose catalog was lost, without a backup, opened empty without a word** | Only a person's choice can begin a new catalog. The app says what is missing and offers its backups, a copy kept elsewhere, trying again, or starting again from the photos. What is left of the old one is kept | `test/recovery.test.js`, `recovery-check` |
| 2 | The same when the app's own folder for a library, or `.smartgallery`, was deleted altogether | The list of recent libraries still knows it, so the app says so | The same |
| 3 | A log file left over from a lost catalog could be mixed into a backup that was put back | It is set aside first | `test/recovery.test.js`, fails without the change |
| 4 | Two computers could open one library on a shared drive at the same time, which can damage the catalog | The second is refused and told which computer has it. After sleep, the one that lost it closes the library | `test/recovery.test.js`, also with two real programs |
| 5 | Choosing the photos under a new drive letter made a second, empty library | The app recognizes them and offers the library it has | `test/recovery.test.js`, `recovery-check` |
| 6 | A backup copied to another drive could only be used by moving files by hand | "Look for a backup in another folder" | `recovery-check` |
| 7 | An upgrade from 0.1.x that was cut off while old files were removed: Setup refused to run again | Setup can be run again | `test/desktop-installer.test.js`, failed before the change |
| 8 | Menus and messages said *project*, the rest of the app *library* | One word everywhere | Walkthroughs |
| 9 | Licence texts of three small packages were missing | Added; a test looks for others | `test/desktop-installer.test.js` |

## Failures and what happens

| Case | Result | How it was tried |
|---|---|---|
| Restore interrupted | Finished or undone at the next opening | Killed at 7 moments |
| Backup missing or damaged | Said so; never used; the library stays as it was | Tests |
| Library moved, renamed, another drive letter | Found again with albums and tags | Tests; `subst` drives |
| Drive pulled out while photos are read | What was read stays, nothing is called deleted, the rest is read later | `subst` drive, **not a real USB drive** |
| Another drive under the old letter | Photos of the library stay; the right ones are back with the right drive | `subst` drives |
| Read-only folder | Refused in plain words, nothing changed | Rights taken away with `icacls` |
| Disk full | Refused in plain words, nothing half-saved | SQLite's and file errors, **not a really full disk** |
| Library opened twice | The second is refused | Two programs; the other computer was **imitated** |
| Upgrade of the catalog interrupted | Finished at the next opening, with a backup | Killed at 7 moments |
| Setup interrupted | Library and photos untouched, Setup can be run again | Killed three times |

## Checks

| Check | Result |
|---|---|
| Automated tests | 422 of 422 |
| Walkthroughs in a real browser | 5 of 5 |
| Recovery with drives that disappear and change letters | 7 of 7 steps |
| Program ended by force during nine kinds of job | Recovered every time. Reading for searches by content was left out this time; it passed for candidate 1 |
| Search model, real download, broken off and damaged | Passed for candidate 2; not changed since |
| Libraries made by 0.1.0 and by candidate 5, opened by this version | Same photos, coordinates and tags; places given in candidate 5 kept; a backup made first. Two corrections to what 0.1.0 had stored: summer time (28 demo photos, the time shown stays) and Vatican City, which it counted as Italy |
| Desktop app | Passed |
| Installer: install, use, three cut-off upgrades, upgrade, offline use, going back, uninstall, install again | Passed, every photo identical after each step |

Two faults in the map were found by looking at its pictures and corrected before the build: the list of places could open below the
visible part of the panel, and an old "Undo" stayed on screen after undoing with the button.

## Acceptance

| Requirement | State |
|---|---|
| No known critical loss of data | Met |
| No silent replacement of a catalog | Met, with one limit: if the app's whole data folder is deleted, nothing is left that could tell |
| No unexpected transmission | Met. Streets, the search model and the check for updates are the only three uses of the internet |
| Installing and removing verified | Met here; **not on a clean computer** |
| Obligations towards others written down | Met as a document. **They aren't fulfilled yet**, see `LICENSING.md` |
| Release can be repeated | For candidate 2 a second build gave the same files; not repeated for this one. From a fresh checkout: not tried, nothing is committed |
| Clear recovery instructions | Met: in the app, the README and the beta guide |
| Performance | As in `BENCHMARKS.md`; not measured again as a whole. With 100,000 made-up photos without places Home took 0.3 s and the calendar 1.3 s for 6,000 days |
| What isn't verified is listed | Below |

## Not verified

- **This very file has not been run through Setup.** Smart Gallery Timeline 0.1.0 is installed on this computer with your
  libraries, and installing over it is your decision. Instead the file was unpacked and compared: it holds
  exactly the files that were installed, upgraded, used and removed under another product name.
- A clean Windows computer. Windows Home has no Sandbox. In its place, the installed app ran with only Windows' own folders in the search path
  and without internet, and no program in it needs the Visual C++ runtime.
- USB hard disk, real network drive, two real computers, a really full disk, a power cut, 8 GB of memory.
- Your own photos, and what people think of the app.
- A signed update; there is no key yet.

## On a clean Windows computer, 15 minutes

1. Copy the installer to it and follow the beta guide, page 1. Does Windows' warning match the description?
2. Turn the internet off. Start the app, open the demo photos, search for `Italy`, open a photo.
3. Browse a folder of your own. Clean up. Make a short story and save the video.
4. Settings, Backups, **Back up now**, delete an album, put the backup back.
5. Internet on: Settings, **Find by what photos show**, then search for `beach`.
6. Uninstall in Windows' settings. Install again. Is everything still there?
