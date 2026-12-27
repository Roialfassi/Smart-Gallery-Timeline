# Timeline & Grouping — Review

Scope: the Timeline tab (`public/js/timeline.js`, the tile and lightbox code in `public/js/app.js`), the grouping engine (`src/services/grouping.js`, `naming.js`), the legacy `segments.js` / `rollups.js` / `queries.js` paths, and the `/api/groups*` routes in `src/api/server.js`. Reviewed against the working tree on `ux-improvements`. `node --test test/grouping.test.js` passes (8/8). I checked the naming and grouping claims below by calling the real functions with `node -e`.

## How it works today

- **One engine, one slider.** `/api/groups` loads every filtered photo once (`grouping.js:187-197`). It caches the rows by catalog signature plus filter key, then re-segments them in O(n) for each `(mode, step)` (`grouping.js:208-222`). A group breaks when the time gap is above `tau(step)`. In Time + Place mode it also breaks when the jump from the last GPS photo is above `delta(step)` (`grouping.js:68-87`). Both thresholds grow monotonically, so zooming only nests groups and never reshuffles them (tested in `test/grouping.test.js:76-98`).
- **Slider.** 25 steps, log-interpolated between 4 named tiers: Event (2 h / 1 km), Trip (3 d / 50 km), Month (12 d / 400 km), Year (90 d / 3000 km) (`config.js:93-102`). Default step 8 is "Trip".
- **Three displays.**
  - *Cards* (rail, newest first, `timeline.js:179-220`).
  - *All photos* (the spine, oldest to newest, every photo inline). It loads via `withPhotos=1` (`timeline.js:224-252`) and is the automatic default when the library has 400 photos or fewer (`timeline.js:30, 484`).
  - *Detail*: one group, split into days or GPS "stops", with a resizable Leaflet route map and Newer/Older buttons (`timeline.js:256-327`).
- **Naming** (`naming.js`). The title is the most common single folder keyword plus the dominant country ("Tokyo, Japan"). Time + Place uses it whenever the group has any GPS. Time mode uses it only when 60% or more of the photos share the keyword (`grouping.js:145`). Otherwise the title is a scale-aware date label: day, then range, then season, then year (`naming.js:76-95`).
- **Photo grid.** Justified flex rows at 180 px height (`app.js:174-198`). Every tile loads the 800 px PREVIEW thumbnail.
- **Lightbox.** Full-size image plus a metadata/tag/mini-map panel. Arrows and Esc are bound globally (`app.js:424-429`). Prev/next walks `state.photos`, which the spine or detail view rebinds (`timeline.js:156-160`).
- **Keyset pagination, rollups and calendar** (`queries.js:40-63, 77-88, 123-148`; `rollups.js`) still exist server-side. **The Timeline UI calls none of them.** There is no infinite scroll: the spine and detail views render their whole photo set in one pass.
- **View state** (mode, step, display, open group) lives only in module variables. It is not in the URL and not in localStorage.

## Strengths

- The nested-boundary design is clean. It is tested for monotonicity, and the pure `segmentByScale` is easy to reason about and fast enough to re-run per slider step.
- Async hygiene is good: `loadSeq` / `navSeq` / `lbSeq` stop stale responses from painting over newer state (`timeline.js:48-49, 304-316`; `app.js:203, 227`).
- The justified grid uses real aspect ratios and does not crop. The route map with numbered stops in detail view is a nice touch.
- Filters keep the grouping intact, and the empty state offers "Clear filters".
- GPS-less photos inherit position (carry-forward), so they don't break up a stay.

## Suggestions

### TL-1 — Bug: every time, day header and date filter uses UTC instead of the photo's local time
- **Category:** Bug
- **Impact:** High · **Effort:** M
- **Problem:** `date_taken` is stored as true UTC: wall clock minus the offset (`metadata.js:158-160`), and the original offset is kept in `tz_offset`. Everything user-facing then reads the UTC value as if it were local time:
  - `fmtDate` / `fmtTime` / `fmtDateRange` force `timeZone: 'UTC'` (`app.js:49-71`).
  - Day buckets use `p.date_taken.slice(0, 10)` (`timeline.js:119`).
  - Group labels use `getUTC*` (`naming.js:76-95`).
  - Year/month/day filters and the calendar use `substr(date_taken, …)` (`queries.js:20-22, 123-147`).
  - Rollups use `getUTCFullYear` (`rollups.js:12-21`).

  Example: a photo shot at 08:00 in Tokyo (+09:00) shows as **11:00 PM on the previous day**. A 10 PM dinner in New York shows as 3 AM the next day. A photo taken at 00:30 on New Year's Day in Israel is filed under the **previous year**. The comment at `metadata.js:83` ("date-only names sit at local noon so a timezone shift can't move the day") is a workaround for exactly this. The bug is invisible only when the photo's offset is +00:00.
- **Proposal:** Add a stored or generated column `date_local` (wall-clock ISO, i.e. `date_taken + tz_offset`) and index it. Keep **sorting and gap math** on UTC `date_taken`, which is correct for the segmentation. Use `date_local` for day bucketing, display, filters, the calendar, rollups and `dateRangeLabel`. On the client, render the wall clock by parsing `date_local` and formatting with `timeZone: 'UTC'`, which is the trick already in use, now applied to the right value. Add a test: `{EXIF 2024-05-12 08:00 +09:00}` must show "May 12, 08:00".
- **Open questions:** Show the offset in the tile tooltip ("08:00 JST")? Backfill `date_local` with a migration, or recompute on the next scan?

### TL-2 — Grouping collapses everyday libraries into a few giant groups; the tier names are misleading
- **Category:** UX / Feature
- **Impact:** High · **Effort:** M
- **Problem:** Breaks are pure gap thresholds (`grouping.js:76`). A typical phone library has photos on most days, so gaps rarely exceed `tau`. I simulated 3 years of home photos taken on ~75% of days (2.7k photos) with `segmentByScale`:

  | step | tier label | groups | longest group |
  |---|---|---|---|
  | 4 | Trip | 749 | 2 days |
  | 8 (default) | Trip | **19** | **204 days** |
  | 12 to 24 | Month / Year | **1** | **the whole 3 years** |

  So "Month" and "Year" do not mean a month or a year. The slider has a cliff between steps 4 and 8, and the top half of the range does nothing. The demo library (5 trips separated by long gaps) hides this. The old engine handled it with home detection plus month/week bucketing (`segments.js:224-301`), so this is a regression for non-trip photos.
- **Proposal:** Add nested **calendar caps** to the boundary rule:
  - At step s, also break when two adjacent photos fall in different calendar units `U(s)`: none for Event, day for Trip, ISO-week or month for Month, year for Year.
  - Calendar units nest (day ⊂ month ⊂ year), so the boundary set is still monotonic and the existing nesting test still holds. Add the dense-library case above as a test.
  - Use local days for this (TL-1).
  - Optional: make `tau` density-relative, e.g. break where the gap is above k × the rolling median gap. That gives "events" in dense periods without fragmenting sparse ones.
- **Open questions:** Should Time + Place keep a "home" concept (as `segments.js` did), so home periods group by calendar while trips stay whole across month boundaries? A trip crossing Jun 30 → Jul 1 should probably not split at the Month tier. One option: calendar caps apply only when the run is at home.

### TL-3 — Auto-names produce wrong places ("Roll", "York", "Los", "Paris, Israel") and over-coarse dates
- **Category:** Bug
- **Impact:** High · **Effort:** S–M
- **Problem:** I ran `naming.place()` on realistic folders:
  - `Camera Roll` → **"Roll, United States"**. "camera" is a stopword, and the share is 1.0, so this title appears even in Time mode.
  - `New York 2023` → **"York, United States"**. "new" is a stopword (`keywords.js:18`).
  - `Los Angeles` → **"Los, United States"**. Tokens are counted individually, and the first one wins ties (`naming.js:48-56`).
  - `WhatsApp Images` → "Whatsapp, Israel".
  - 97 home photos plus 1 photo in `Paris trip` → **"Paris, Israel"** (share 0.01). Time + Place names the group with *any* keyword, because the 0.6 share gate applies only to Time mode (`grouping.js:145`). The country comes from a separate majority vote (`naming.js:43`), so the keyword and the country can disagree.
  - `dateRangeLabel('Jun 28', 'Jul 3')` → **"Summer 2024"** and `Mar 30 – Apr 2` → "Spring 2024". Any cross-month span gets collapsed into a season, even a 5-day trip (`naming.js:90`). Seasons are also hard-coded to the Northern Hemisphere (`naming.js:67-69`).
- **Proposal:**
  1. Use **phrases, not tokens**. When one folder covers 60% or more of the group, use its cleaned full name: strip dates, digits and noise, keep the original casing ("New York", "Tokyo Japan Adventure").
  2. Add a noise list for folders that are never places: camera roll, whatsapp, screenshots, downloads, telegram, instagram, export.
  3. Apply the share gate in **both** modes. Below it, fall back to the country, or to "France & Italy" when there are two or three countries.
  4. Never pair a keyword with a country unless the photos carrying that keyword are mostly in that country.
  5. In `dateRangeLabel`: use day ranges (`Jun 28 – Jul 3, 2024`) up to ~31 days, and a season only when the span is 45 days or more.
  6. Add naming test cases for each example above.
- **Open questions:** Allow user renames of groups? Groups depend on scale, but a custom name could attach to a photo range (first id to last id) and show whenever a group's range covers it, mirroring `clusters.custom_named`.

### TL-4 — The timeline loses your place: on zoom, on Back from a group, and on browser Back
- **Category:** UX
- **Impact:** High · **Effort:** M
- **Problem:**
  - **Zoom:** every slider `change` re-renders, and the spine resets to the top (`timeline.js:251, 399, 501-505`). The engine guarantees that zooming only merges or splits, but the UI throws that continuity away.
  - **Back from detail:** `backToOverview` → `enterOverview(false)` **refetches the whole spine** (`loadWhole` runs on every entry, `timeline.js:485-488`), re-renders it and sets `scrollTop = 0`. Open group #40, press "All groups", and you are back at the oldest photo. The rail re-renders too (`timeline.js:213-220`) and does not restore its scroll position.
  - **Browser Back / mouse back button:** opening a group pushes no history entry. Only the tab is in the hash (`app.js:270-272`), so Back leaves the Timeline entirely.
  - **Reload:** mode, step and display are lost. They are module variables (`timeline.js:33-43`), and only the map width is persisted.
- **Proposal:**
  - **Anchor-preserving zoom.** Before reloading, record the first visible tile's photo id (or the first visible card's `start`). After the reload, scroll so the group or tile containing it is at the same offset. Nesting makes "the group containing photo X" unique.
  - **Cache the spine DOM** (or at least `wholeGroups`) and the scroll offset across detail round-trips. Skip `loadWhole` when the key (mode, step, filters) hasn't changed.
  - **Put state in the URL**, e.g. `#moments?mode=spacetime&step=12&view=whole&g=<groupId>`. Use `history.pushState` for opening a group and `replaceState` for slider moves. Mirror mode/step/display to localStorage as defaults. Esc in detail view = Back.
- **Open questions:** Should "Open ›" in the spine go to detail at all, or expand the group inline? Inline expansion avoids losing context.

### TL-5 — Performance: the spine and detail views render the entire set at once
- **Category:** Performance
- **Impact:** High (at 10k+ photos) · **Effort:** M–L
- **Problem:**
  - "All photos" is one click away at any library size (`timeline.js:390-391`). It fetches `buildGroups` with **every photo row inlined** (`server.js:400`). That is ~14 columns plus `t` per photo, roughly 15 MB of JSON at 50k photos.
  - It then builds every tile synchronously: ~5 DOM nodes and one 800 px image request each, so ~250k nodes (`timeline.js:224-252`, `app.js:181-198`). This repeats on every slider release and every Back (TL-4).
  - `renderWhole` does a linear `groups.findIndex` inside the group loop (`timeline.js:239`), which is O(G²) at the Event tier.
  - Detail view renders all photos of a group at once (`timeline.js:323`). With TL-2's default grouping, one group can hold thousands.
  - The Cards view at Event scale can produce thousands of cards with 6 images each.
  - The keyset API that was built for this (`queries.js:40-63`, `/api/timeline`) is unused.
- **Proposal:**
  1. **Quick step:** set `content-visibility: auto; contain-intrinsic-size: auto 600px` on `.whole-seg` / `.day-group`, and replace the `findIndex` with a `Map` from id to index.
  2. **Proper fix:** render the spine from the **cards list only** (already lightweight). Each group gets a placeholder section with an estimated height. Estimate per group: `Σ(aspect × rowH) / containerWidth × (rowH + gap)`, using per-group aspect sums that the server can add to the card.
  3. Fetch photos per group through the existing `/api/groups/photos` when a section approaches the viewport (IntersectionObserver). Unmount sections far off-screen.
  4. Drop `withPhotos=1` from the default path.
  5. Do the same windowing for Cards (append in batches of ~100) and for large detail groups (chunk day blocks).
- **Open questions:** Keep the 400-photo auto-switch to the spine once windowing lands? With windowing, the spine could become the default at any size, as in Google Photos.

### TL-6 — No way to jump to a date or find a photo
- **Category:** Feature / UX
- **Impact:** High · **Effort:** M
- **Problem:**
  - There is no date scrubber, no "jump to date" and no search box. The only date control is the sidebar Year chip, which *filters* (and loses context) rather than *jumping*.
  - The server already has what a scrubber needs: `/api/calendar` (year/month/day counts, `queries.js:123-148`; `API.calendar` is defined but never called, `api.js:76-81`) and materialized rollups (`/api/rollups`, also unused).
  - `buildFilters` supports `search` over file and folder names (`queries.js:33-36`), but nothing in the UI sets it.
- **Proposal:**
  - Add a **right-edge scrubber** on the spine and rail, as in Google Photos. Year labels are spaced by photo count (from rollups or the calendar). Hover shows "May 2023". Click or drag scrolls to the first group whose `end` is on or after that date.
  - Add a **"Go to date"** popover, using the calendar levels.
  - Add a **search field** in the toolbar wired to `state.filters.search` (debounced). Because filters keep the grouping, results stay grouped.
  - Once windowing (TL-5) exists, "jump" means loading the target section first.
- **Open questions:** Use rollups (pre-materialized, but they need TL-1's local-time fix) or a live `GROUP BY` (cheap with an index on `date_local`)? If the scrubber doesn't use rollups, delete them (TL-15).

### TL-7 — Grid tiles load 800 px previews, which churn the 1 GB thumbnail cache at scale
- **Category:** Performance
- **Impact:** Med–High · **Effort:** S–M
- **Problem:**
  - Each 180 px-tall tile requests PREVIEW at 800 px (`app.js:191`). That is 5–10× the bytes and decode memory a 270×180 tile needs.
  - At 50k photos, PREVIEW plus MICRO is about 5 GB, far over `THUMBNAIL_MAX_BYTES = 1 GB` (`config.js:105`). `enforceLruEviction` runs after every scan and deletes ~80% of thumbnails (`thumbnails.js:192-218`).
  - Scrolling into older years then triggers on-demand re-renders from the originals (`thumbnails.js:178-184`), including HEIC/RAW decodes. Each re-render evicts something else on the next scan.
- **Proposal:**
  - Add a **GRID tier**, ~400 px on the long edge (~25–35 KB), generated at scan time and used for tiles and the strips on Cards.
  - Keep PREVIEW for covers and the lightbox placeholder. Use `srcset` with `sizes` set to the tile width so HiDPI screens can upgrade.
  - Make the cache cap proportional to the library (or a setting). Never evict the grid tier.
- **Open questions:** Disk budget per 10k photos the owner is comfortable with?

### TL-8 — Bug: the lightbox steals arrow and Esc keys while you type a tag
- **Category:** Bug
- **Impact:** Med · **Effort:** S
- **Problem:**
  - The global keydown handler (`app.js:424-429`) runs whenever the lightbox is open. Pressing ←/→ to move the cursor in the tag input (`tagging.js:19`) **jumps to another photo** and loses the typed text. Esc closes the whole lightbox instead of the autocomplete.
  - Deep-linking `?photo=<id>` for a photo not in `state.photos` sets `lbIndex = -1` (`app.js:208`). After that, → jumps to the first photo of the list and ← clamps to 0.
  - The lightbox has no `role="dialog"`, no focus trap, and does not return focus to the tile on close.
- **Proposal:**
  - At the top of the handler, add `if (e.target.closest('input, textarea, select, [contenteditable]')) return;` (for Esc: blur the input first).
  - When `lbIndex === -1`, disable the nav buttons.
  - Add `role="dialog" aria-modal="true"`, focus the close button on open, and restore focus to the originating tile on close.

### TL-9 — The grid can't be used from the keyboard
- **Category:** UX
- **Impact:** Med · **Effort:** S–M
- **Problem:**
  - Photo tiles are plain `div`s with a click handler: no `tabindex`, no role, empty `alt` (`app.js:181-198`). A keyboard user cannot open a single photo.
  - Detail view has no Esc / Backspace to go back, and no keys for the previous or next group (`timeline.js:256-274`). Cards are focusable (`timeline.js:204-209`), which is good.
  - The slider is native, but each arrow-key press fires `change` and therefore a full reload (`timeline.js:399`).
- **Proposal:**
  - Make tiles `<button>`s, or give them `tabindex=0` and `role="button"`, with `aria-label` = "Photo, May 12 2024 08:14, Tokyo".
  - Add a roving tabindex with arrow-key movement inside a day grid.
  - In detail: Esc = back, `[` / `]` (or PageUp / PageDown) = newer / older group.
  - Debounce slider reloads (~150 ms) so keyboard zooming feels continuous.

### TL-10 — Chronology runs in different directions across the three displays
- **Category:** UX
- **Impact:** Med · **Effort:** S
- **Problem:**
  - Cards list newest first (`grouping.js:218`).
  - The spine reverses that to oldest → newest and opens **scrolled to the oldest photo** (`timeline.js:233, 251`).
  - Detail labels the buttons "‹ Newer" / "Older ›" (`timeline.js:262-263`), while lightbox → in the spine moves to *newer*.

  For a 400-photo library (the default spine), the first screen shows the oldest photos, not the most recent, which most users came for.
- **Proposal:** Pick one direction. Either option works:
  - (a) Apple Photos style: oldest → newest everywhere, opening scrolled to the bottom (newest), with the scrubber (TL-6) for going back.
  - (b) Google Photos style: newest first everywhere.

  Align the detail button labels and the lightbox arrows with whichever direction is chosen.
- **Open questions:** Which convention does the owner prefer? The README promises an "oldest-to-newest spine", which argues for (a).

### TL-11 — No selection or group-level actions
- **Category:** Feature
- **Impact:** Med–High · **Effort:** M–L
- **Problem:**
  - You can't select photos, a day or a group. Tagging is one photo at a time inside the lightbox (`app.js:243`).
  - Slideshow and MP4 export run only over the sidebar *filters* (`slideshow.js:38`, `server.js:498-505`).
  - So "play this trip" or "tag this whole weekend" is impossible, even though the group is exactly the right unit for it.
- **Proposal:**
  - **Step 1 (S–M):** add `from` / `to` (ISO) to `buildFilters`. Add detail-header actions: **▶ Play**, **Show on map**, **Export video**, **Tag all…**. Each scopes the existing feature to the group's `[start, end]` plus the active filters.
  - **Step 2 (L):** Google Photos-style selection: a check on tile hover, shift-click range, and "select all" on day and group headers. A sticky selection bar offers Tag, Play, Export and Clear. The server accepts `ids[]` for bulk tag and sequence.
- **Open questions:** Should bulk tagging allow EXIF write-back on mixed-format selections (JPEG only, `config.js:117`)?

### TL-12 — The slider gives no feedback until you let go
- **Category:** UX
- **Impact:** Med · **Effort:** S
- **Problem:** During a drag, only the nearest tier word changes colour (`timeline.js:375-379`). The user can't tell where the meaningful steps are. TL-2 showed that on a dense library steps 12–24 all produce one group, and 4 → 8 jumps from 749 to 19 groups. The result count only updates after release (`timeline.js:348`).
- **Proposal:**
  - Have `listGroups` also return `countsByStep` (25 × O(n) on the cached rows, a few ms even at 50k). Show a live "≈ 142 groups" readout while dragging, plus a tiny sparkline of group count per step behind the track, so dead zones are visible.
  - If several steps give identical boundaries, the client could snap past duplicates.

### TL-13 — The lightbox viewing experience is thin
- **Category:** UX
- **Impact:** Med · **Effort:** M
- **Problem:**
  - Navigating sets `img.src` to the full original (`app.js:222`). The previous photo stays on screen with no loading indicator until the new one decodes, and neighbours are not preloaded.
  - There is no position or context ("12 / 340 · Tokyo, Japan"), no zoom or pan, and no way to hide the fixed 360 px info panel. The stage is permanently `calc(100vw - 400px)` wide (`styles.css:262-269`).
  - There is no "Show in timeline" to jump from a photo opened via the map or a deep link to its group.
- **Proposal:**
  - Show the PREVIEW (already cached) immediately, then swap in the original on `load`. Preload the next and previous originals.
  - Add a counter plus the group title in the header, and an **ⓘ** toggle (key `i`) that collapses the panel to give a full-bleed image.
  - Add wheel / double-click zoom with drag-pan, and Home / End.
  - Add a "Show in timeline" link that opens the group containing the photo at the current step. Nesting makes that lookup unambiguous.

### TL-14 — Cover photos are just "the first photo with GPS"
- **Category:** UX
- **Impact:** Low–Med · **Effort:** S
- **Problem:** `coverId` takes the first geotagged photo, else the first photo (`grouping.js:100-103`). For many groups that is the arrival shot, a boarding pass or a receipt. Screenshots and estimated-date files (`date_source = 'file'`) are eligible too.
- **Proposal:**
  - Score each candidate: prefer photos near the temporal middle, with EXIF dates (not `date_source = 'file'`), from a camera (`camera_model` present), not PNG screenshots, and of decent resolution.
  - Let users pin a cover, stored by photo id and applied to any group that contains it.

### TL-15 — Code quality: dead paths, duplicated logic, expensive cache key
- **Category:** Code quality
- **Impact:** Low–Med · **Effort:** M
- **Problem:**
  - **Dead or legacy code.** `segments.js` (the old Moments engine plus `/api/segments*`, `server.js:381-392`, and `config.timeline`) is unused by the UI. It survives only because `grouping.js:9` imports `catalogSignature` from it. `/api/timeline` (keyset), `/api/rollups` and `API.calendar` are also unused, while the README still advertises "keyset-paginated timeline … materialized rollups".
  - **Duplication.**
    - `PHOTO_COLS` is defined 3× (`queries.js:12`, `grouping.js:28`, `segments.js:31`).
    - `uniqueCountries`, `coverId` and `previewIds` are each defined twice, in `grouping.js` and `segments.js`.
    - Stop clustering exists twice with separate constants: `timeline.js:31, 85-97` and `segments.js:102-126` / `config.timeline.TRIP_STOP_RADIUS_KM`.
  - **Naming drift.** `MomentsView`, `#view-moments` and `seg-*` ids for what is now "Timeline".
  - **Cache key cost.** `catalogSignature` runs full scans on every `/api/groups*` request: `MAX(mtime)` with no index, plus `TOTAL(...)` over all of `photo_tags` and `photo_clusters` (`segments.js:181-193`).
  - **Group ids** are `mode:index:start` (`grouping.js:148`). Any import of older photos shifts every id, which hurts URL state (TL-4).
- **Proposal:**
  - Move `catalogSignature` into a small `catalog-version.js`. Better still, replace it with a `meta.catalog_generation` integer that the scanner, tag, cluster and import writers increment.
  - Delete `segments.js`, its routes and `config.timeline` (or keep the routes deliberately and document them). Then either wire the keyset, rollups and calendar endpoints into TL-5 / TL-6, or remove them and update the README.
  - Share the row and card helpers. Compute stops server-side once, with one radius constant.
  - Use the first photo id as the group id: unique per scale thanks to nesting, and stable across later imports.
  - Add tests for `makeCard` / `place` / `dateRangeLabel` covering the TL-1 and TL-3 cases, and a DB-backed `listGroups` → `groupPhotos` round-trip.

## Quick wins

High or medium-high impact, small effort:

- **TL-8**: guard the lightbox key handler against inputs. One line fixes a data-losing annoyance.
- **TL-3** (partial): share gate in both modes, a noise-folder list, and day ranges instead of seasons under ~45 days.
- **TL-12**: `countsByStep` plus a live group-count readout.
- **TL-10**: one chronological direction, opening at the newest photos.
- **TL-5** step 1: `content-visibility: auto` on spine sections and a `Map` in place of `findIndex`.
- **TL-4** (partial): skip `loadWhole` when nothing changed, and keep the spine's `scrollTop` across opening a group.
- **TL-6** (partial): a search box wired to the existing `search` filter.
