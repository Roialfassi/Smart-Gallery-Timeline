# Feature Reviews — Index

Eight independent reviewers each looked at one feature area of the current `ux-improvements`
working tree and wrote suggestions. No code was changed. **117 suggestions in total.**

| # | Area | File | IDs | Count |
|---|---|---|---|---|
| 1 | Projects & Import | [01-projects-and-import.md](01-projects-and-import.md) | PI-1…15 | 15 |
| 2 | Scanning, Metadata & Thumbnails | [02-scan-metadata-thumbnails.md](02-scan-metadata-thumbnails.md) | SM-1…14 | 14 |
| 3 | Timeline & Grouping | [03-timeline-and-grouping.md](03-timeline-and-grouping.md) | TL-1…15 | 15 |
| 4 | Map, Journeys & Places | [04-map-journeys-places.md](04-map-journeys-places.md) | MP-1…14 | 14 |
| 5 | Tagging, Recommendations & Write-back | [05-tagging-and-writeback.md](05-tagging-and-writeback.md) | TG-1…15 | 15 |
| 6 | Slideshow & MP4 Export | [06-slideshow-and-export.md](06-slideshow-and-export.md) | SE-1…14 | 14 |
| 7 | Desktop App, Installer & Updater | [07-desktop-installer-updater.md](07-desktop-installer-updater.md) | DK-1…14 | 14 |
| 8 | App Shell, Filters & UX | [08-app-shell-and-ux.md](08-app-shell-and-ux.md) | UX-1…16 | 16 |

---

## Cross-cutting themes (found by more than one reviewer)

These are the same underlying issue seen from different features. Fixing it once closes all
the listed IDs.

| Theme | IDs | Notes |
|---|---|---|
| **UTC shown instead of the photo's local time** | SM-1, TL-1, SE-9 | 08:00 Tokyo shows as the previous evening; New Year's Eve photos are filed in the wrong year. Needs a local wall-clock column used for display, day buckets, filters and rollups. |
| **Image cache collides across projects** | PI-1, UX-1 | `/api/thumb/:id` is cached 24h, and every project numbers its photos from 1. Add the content hash (or project id) to image URLs. |
| **Project folder isn't portable** | PI-3, SM-2 | Paths are stored as absolute paths, so moving or copying the folder (or the drive getting a new letter) duplicates every photo on refresh. |
| **Arrow and Esc keys hijacked while typing a tag** | TL-8, TG-5, UX-4 | The lightbox key handler ignores the focused input. A one-line guard fixes it. |
| **Filters and view state leak across project switch** | PI-8, UX-2 | The new project opens on "No photos match", and the launcher has no Back. |
| **Hidden map reloads on every filter click** | MP-1, UX-9 | `app.js:139` calls `refresh()` instead of `invalidate()`, so the map opens at the wrong zoom and the click fires wasted queries. |
| **Grid uses 800 px previews; 1 GB cache too small** | SM-9, TL-7, UX-16 | Add a grid-sized tier and size the cache to the library. |
| **Offline geocoder misses coasts and microstates** | SM-7, MP-5 | Manhattan, SF, Hong Kong, Venice and Monaco get no country. Fixes: nearest-border tolerance, check small countries first, treat (0,0) as no GPS. |
| **Local API has no Host/Origin check** | DK-1, PI-14 | Exposed to DNS rebinding and to other local users. A Host allowlist is a quick first step. |
| **Large imports show nothing until the end** | PI-6, SM-8 | Commit in batches, report progress relative to the import, and make the work resumable. |
| **Server blocks during scans** | DK-7, SM-13 | Move the engine to a worker or Electron `utilityProcess`. |
| **No selection or "act on this group"** | TL-11, UX-10, SE-2, TG-7 | One selection model unlocks bulk tagging, "make a video of this trip" and "show on map". |
| **No search or jump-to-date** | TL-6, UX-5, MP-13 | The server already supports a `search` filter. |
| **View state not in the URL; Back is broken** | TL-4, UX-8 | Reload or Back loses the zoom level, the open group and the scroll position. |

---

## Bugs, ranked by severity

### Critical (data loss or security)
- **TG-1**: write-back silently wipes all EXIF (camera, date, GPS) when piexifjs can't parse it.
- **TG-2**: even a successful write-back drops `OffsetTime*`, unknown tags and the user's caption, and garbles non-ASCII text.
- **DK-6**: the uninstaller runs `RMDir /r "$INSTDIR"` on a user-chosen folder (`build/installer.nsi:42,79`), so installing into `D:\Apps` then uninstalling deletes all of `D:\Apps`. *(Verified.)*
- **DK-1 / PI-14**: the local API can be reached via DNS rebinding and by other local users.
- **DK-3**: the updater runs a downloaded `.exe` with no hash or signature check.
- **SM-3**: an unreadable folder (permissions, a sleeping network drive) is treated as deleted, so its photos vanish.

### High (wrong results users will see)
- **SM-1 / TL-1 / SE-9**: UTC instead of local time.
- **PI-1 / UX-1**: wrong thumbnails after switching projects.
- **PI-3 / SM-2**: moving a project duplicates every photo.
- **SE-1**: the MP4 export silently keeps only the first 80 photos.
- **TL-3**: wrong auto-names ("York", "Roll", "Los", "Paris, Israel").
- **SM-4**: rotated portrait photos are cropped in the grid.
- **DK-2**: clicking the Leaflet link or dropping a file replaces the app with a foreign page.
- **UX-3**: the lightbox prev/next list is shared global state and gets clobbered.
- **MP-1 / UX-9**: map opens at the wrong view after filtering.
- **DK-4**: the updater can hang forever.

### Medium
- **SE-4**: background music isn't wired up.
- **SE-10**: the Crossfade checkbox does nothing.
- **TG-6**: a failed write-back still saved the tag.
- **TG-13**: a removed folder tag comes back.
- **TG-10**: keywords mangle non-ASCII names (`Zürich` → "rich").
- **TG-11**: a bind-variable crash on folders with more than 32,766 photos.
- **SM-10**: a `0000:00:00` date becomes 1899.
- **MP-9**: DBSCAN runaway queue; not reachable from the UI today.
- **PI-9**: a failed open leaves the server half-open.
- **PI-10**: recent projects on unplugged drives are deleted from the list.
- **DK-11**: pre-release tags break update ordering.

---

## Biggest feature opportunities

1. **Unified selection and scope.** Covers TL-11, UX-10, SE-2 and TG-7: select photos, or a whole group, then tag, play, export or map it.
2. **Smart search and jump-to-date.** Covers UX-5, TL-6 and MP-13.
3. **Better grouping for everyday libraries.** TL-2: add calendar-aware breaks on top of gap detection.
4. **Video that people want to share.** Covers SE-3, SE-5, SE-7 and SE-8: motion and crossfades, 9:16/1:1, 1080p/4K, title cards, a blurred background behind portrait photos.
5. **Favorites, ratings and hide/trash.** UX-6.
6. **Map as a way to browse.** Covers MP-2, MP-3, MP-4 and MP-6: "photos in this area", thumbnail markers, assigning a location to photos without GPS, trip-colored tracks.
7. **Tag management.** Covers TG-8 and TG-14: rename, merge, autocomplete, and people/places/events.
8. **Duplicates and RAW+JPEG pairs.** SM-14 and PI-4.
9. **Non-blocking, signed and logged desktop app.** Covers DK-5, DK-7, DK-8 and DK-10.

---

## Quick wins (high impact, small effort), as listed by each reviewer

- **Projects:** PI-1, PI-2 (index in place), PI-7, PI-8, PI-9, PI-10 (bug)
- **Scan:** SM-3, SM-4, SM-5 (partial), SM-6 (DST), SM-7, SM-10, SM-11, SM-12
- **Timeline:** TL-8, TL-3 (partial), TL-12, TL-10, first steps of TL-5 / TL-4 / TL-6
- **Map:** MP-1, MP-5, MP-8, MP-9 (if Places stays), MP-14
- **Tagging:** TG-1, TG-3, TG-5, TG-6, TG-10, TG-13, TG-4 (partial)
- **Export:** SE-1, SE-7, SE-9, SE-10, SE-12
- **Desktop:** DK-2, DK-4, DK-6, DK-8, DK-11, DK-1 (Host allowlist part)
- **Shell:** UX-1, UX-2, UX-3, UX-9, UX-13, UX-16, UX-4 (input guard), UX-11 (contrast and labels)

---

## Open decisions for the owner

These came up in several reviews and should be decided before implementing:

1. **Write-back strategy.** Switch to XMP sidecar or embedded XMP and leave EXIF byte-identical (TG-1/2)? Should removing a tag also update the file (TG-9)?
2. **The Places/DBSCAN backend.** No UI calls it any more. Revive it as a Places layer, or delete it (MP-10)?
3. **Project model.** Allow indexing a folder in place without copying (PI-2)? Store paths relative to the project root (PI-3/SM-2)?
4. **Grouping semantics.** Keep pure gap-based grouping, or add calendar boundaries at coarser zoom levels (TL-2)?
5. **Frontend architecture.** Move to native ES modules and a tiny store (UX-15) before the larger UX features, or after?
6. **Update trust.** Code-sign the installer (it costs money), or start with an Ed25519 signature check only (DK-3)?

## Notes on how the reviews were run
- Reviewers read the code. Some reproduced bugs with throwaway scripts in temp folders. No repo files other than these docs were written.
- The Scan reviewer's cleanup ran `rm -rf /tmp/tmp.*`, which may have removed unrelated `tmp.*` folders from the Windows user Temp directory. The repo was not affected.
