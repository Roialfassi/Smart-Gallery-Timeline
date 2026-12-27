# App Shell, Filters & UX — Review

Scope: the SPA shell (`public/index.html`, `public/css/styles.css`, `public/js/app.js`, `public/js/api.js`), the cross-cutting patterns in the other `public/js/*.js` modules, and the API error contract in `src/api/server.js` / `src/api/queries.js`. This review covers the working tree on `ux-improvements`. Feature internals (timeline grouping, map, tagging, slideshow, import, desktop) are left to the other reviewers. They come up here only where they touch shell concerns.

## How it works today

- **No build step, classic scripts.** `index.html:269-279` loads Leaflet, then `api.js` → `app.js` → feature modules in a fixed order. They share state through globals (`state`, `$`, `el`, `esc`, `toast`, `API`, `COUNTRY_*`), and each feature module exposes a `window.X` object (`MomentsView`, `MapView`, `Slideshow`, `Keywords`, `Tagging`, `Projects`, `FolderBrowser`). `window.GalleryApp` (`app.js:474`) is the shell's public surface.
- **Boot.** `boot()` (`app.js:447`) asks `/api/projects/active`. With no open project it shows the launcher overlay (`projects.js:66`). Otherwise it loads stats, picks the view from `location.hash`, and opens `?photo=<id>` after a fixed 400 ms delay (`app.js:459-460`).
- **Routing** is just the active tab in the hash (`switchView`, `app.js:270`; `hashchange`, `app.js:433`). Filters, the open group, the lightbox, the slider and the mode are not in the URL.
- **Filters.** `state.filters` (`app.js:7`) holds one value per dimension: year, country, camera, tag, plus the hidden `cluster` and `tagsAll` (tag combos). Clicking a chip calls `toggleFilter` → `filtersChanged` (`app.js:136`), which pushes the change to each view by name. Each view re-fetches with the filters as query params. The server applies them in one place: `buildFilters` (`queries.js:16`).
- **Sidebar facets** come from `/api/stats` (`queries.js:90`): global counts per year, country, camera and tag. They don't react to the other active filters. The stats card (Photos / Geotagged / Countries) is global too.
- **Search.** There is no search UI. `buildFilters` already supports a `search` param (`queries.js:33`, LIKE on file and folder name), but nothing sends it.
- **Lightbox** (`app.js:200-266`) is global. Prev/next walk `state.photos`, which is a single mutable list that whichever view rendered last overwrites. Stale detail responses are dropped with an `lbSeq` counter.
- **Async races** are handled with hand-rolled sequence counters in every module: `lbSeq`, `loadSeq`, `navSeq`, `refreshSeq`, plus one each in slideshow and keywords. No request is ever aborted.
- **Feedback:** there is one toast slot (`app.js:34`) with an optional Undo action, a scan/import progress bar driven by SSE with a polling fallback (`followJob`, `app.js:310`), and inline empty states in the Timeline and Slideshow.
- **Styling:** a single light, Google-Photos-like theme built on CSS variables (`styles.css:19-44`). There are no `@media` queries, no dark theme, and no reduced-motion handling.

## Strengths

- The async guards are disciplined. Every view drops stale responses (`timeline.js:316`, `map.js:66`, `slideshow.js:40`, `app.js:227`), and `followJob` handles late subscribers and dropped streams carefully.
- XSS hygiene is consistent: untrusted strings go through `esc()` before `innerHTML`.
- The visual language is clean and coherent. It uses tokens for colour, radius and shadow, a justified grid, and calm empty states, and the Undo-able tag removal is a nice touch.
- There is a single server-side filter builder (`buildFilters`), so every view agrees on what "filtered" means.
- The server returns a structured error envelope (`err()`, `server.js:31`), and the frontend consistently shows `message`.

## Suggestions

### UX-1 — Images are cached by photo id across projects (wrong thumbnails after switching)
- **Category:** Bug
- **Impact:** High · **Effort:** S
- **Problem:** `/api/thumb/:id`, `/api/display/:id` and `/api/original/:id` are sent with `Cache-Control: public, max-age=86400` (`server.js:257, 270, 285, 290`). The URL is only the integer row id (`api.js:516, 519`). Every project DB numbers its photos from 1, so after **Switch → open another project**, the browser serves project A's cached images for project B's photos 1..N for up to a day. In the browser build the origin is always `127.0.0.1:4173`, so the stale cache also survives restarts. In Electron it lasts for the whole session. Re-scanning an edited file that keeps its id shows the old image too.
- **Proposal:** Make the URL content-addressed. Add `content_hash` (or a short prefix of it) to `PHOTO_COLS` in `queries.js:12` and `grouping.js:28`. Then build `API.thumb(p)` as `/api/thumb/${id}?size=…&v=${hash8}` and keep the long `max-age`, ideally `immutable`. A fallback that works without touching the payloads is to add `?p=<projectId>` (for example a hash of `baseDir`) to every image URL. A second fallback is to send `Cache-Control: no-cache` and rely on the ETag/Last-Modified that `sendFile` already sets. That costs one 304 round-trip per tile.
- **Open questions:** Is a cache-busting `v=` acceptable for exports and shared links, or should ids become globally unique (`<project>/<id>`)?

### UX-2 — Switching projects leaks filters and view state, and "Switch" is a dead end
- **Category:** Bug / UX
- **Impact:** High · **Effort:** S
- **Problem:** `activate()` (`projects.js:95`) and `demo()` (`projects.js:123`) call `refreshAll()`, but they never reset `state.filters`, `state.filterLabels`, `tagsExpanded`, the lightbox list, the Keywords panel or the slideshow export panel. If project A had `2023 + 🇫🇷 France + #beach` active, project B opens straight into "No photos match these filters", and the old chips are still in the sidebar. Separately, **Switch** (`projects.js:168`) opens the launcher overlay and hides the project chrome (`hideActiveChrome`). The launcher has no close button and no Esc handler, so the only way back to the current project is to re-open it from Recents, which re-runs `refreshAll`.
- **Proposal:** (a) Add a `resetSession()` in app.js that clears filters, labels, `tagsExpanded`, `state.photos`/`lbIndex`, closes the lightbox, and calls each view's `reset()`. Call it from `activate()` and `demo()`. (b) When a project is active, give the launcher a "‹ Back to *ProjectName*" button and Esc/backdrop-click to dismiss. Make dismissal restore the chrome and do nothing else. (c) Remember filters per project instead (see UX-8): key `localStorage` by `baseDir`, so returning to a project restores where you were.
- **Open questions:** Should filters be restored per project, or always start clean?

### UX-3 — The lightbox prev/next list is shared global state and gets clobbered
- **Category:** Bug
- **Impact:** High · **Effort:** S
- **Problem:** `openLightbox(id)` looks up `id` in `state.photos` (`app.js:208`). That list is overwritten by whichever view rendered last: `bindLightboxList` in `timeline.js:156`, or `openInLightbox` in `map.js:182`. When you come back to a Timeline group that is already open, `show()` returns early without re-binding (`timeline.js:512`). Reproduce it like this: open a group → Map tab → click a marker → "Open full view" → close → Timeline tab → click a photo in the group. The arrows now walk the whole map's geo list instead of the group. If the photo has no GPS, `lbIndex` is `-1`, and `lbNav(+1)` jumps to `geoPhotos[0]` (`app.js:262`: `max(0, -1+1)`). The `?photo=` deep link (`app.js:460`) has the same issue: it fires after a blind 400 ms delay, often before any list is bound.
- **Proposal:** Pass the list explicitly as `openLightbox(id, list)`, and store it on the lightbox instead of in `state`. `tile(p, list)` (`app.js:181`) closes over its list. Map Focus passes `geoPhotos`. The deep link passes `[await API.photo(id)]`, or the photo's group. When `lbIndex === -1`, disable prev/next instead of clamping. Delete `state.photos`/`state.byId`.
- **Open questions:** None. This is a straightforward fix.

### UX-4 — The keyboard model: arrows hijack the tag input, layering is ad hoc, and there are no shortcuts
- **Category:** Bug / UX
- **Impact:** High · **Effort:** M
- **Problem:** The lightbox key handler (`app.js:424-429`) doesn't check `e.target`. Pressing ← or → to move the caret in the **"Add a tag…"** input (`tagging.js:19`) changes the photo and discards what you typed. Esc layering is spread across four independent document listeners: lightbox (`app.js:424`), Map Focus (`map.js:228`, which uses the capture phase as an ordering trick, as its comment explains), the folder browser (`folderbrowser.js:166`), and none at all for the import dialog or launcher. There are no global shortcuts: no tab switching, no search focus, no Space for play/pause, no help overlay.
- **Proposal:** Write one `keys.js` dispatcher with a layer stack: `modal > lightbox > mapFocus > view > global`. Layers push and pop on open and close, and the top layer gets first refusal. Ignore events whose target is `input, textarea, select, [contenteditable]`, except Esc, which first blurs the field. Suggested bindings:
  `1/2/3` tabs · `/` or `Ctrl+K` search · `←/→` prev/next · `Esc` close the top layer · `Space` play/pause (Slideshow) · `F` favorite · `0-5` rating · `H` hide (UX-6) · `I` toggle the info panel · `?` shortcut cheat-sheet.
- **Open questions:** Single keys or `g t`-style chords? Single keys are simpler and are what most photo apps use.

### UX-5 — A smart search box that turns "Paris 2023 beach" into filters
- **Category:** Feature
- **Impact:** High · **Effort:** M
- **Problem:** The fastest way to find a photo is missing. The backend already has `search` (`queries.js:33`), but there is no input. Today, finding "beach photos in France in 2023" means three chip clicks across three sidebar sections.
- **Proposal:** Put a search field in the topbar between the tabs and the project chip, focused by `/`. Parse the text client-side against the vocabulary you already have in `window.__stats`:
  - `\d{4}` → year, and `2022-2024` → a range (needs `from`/`to`, see UX-7). Month names → month.
  - Country names → code. Build a reverse map from `stats.countries` with `COUNTRY_NAME` (`api.js:571`). Also match city or cluster names if they exist.
  - Exact camera model or tag names → `camera` / `tag` (`tagsAll` when there are several).
  - Leftover words → free text. Extend `buildFilters.search` to match tag names too, not only file and folder (`queries.js:34`).
  As you type, show recognised tokens as removable chips inside the field (`📅 2023 · 🇫🇷 France · #beach · "sunset"`), plus a dropdown of suggestions ("Tag: beach (34)", "Country: France (120)"). Pressing Enter applies them through the same `state.filters`, so every tab respects the search for free.
- **Open questions:** Should "Paris" match folder names only, or should we add offline city-level geocoding later? Should search replace the sidebar filters or AND with them? I'd recommend AND, with the chips appearing in the sidebar's Active row.

### UX-6 — Favorites, ratings and hide/trash
- **Category:** Feature
- **Impact:** High · **Effort:** M
- **Problem:** There's no way to mark the good shots or get rid of the bad ones. That's the most common curation task in any gallery. The `photos` table has no rating or visibility column (`schema.sql`), and slideshow/export always use *everything* that matches the filters.
- **Proposal:**
  - Schema: add `rating INTEGER DEFAULT 0` (0-5, where favourite means rating ≥ 1 or a dedicated heart) and `hidden INTEGER DEFAULT 0`. `buildFilters` gets `fav=1`, `minRating=n` and `hidden=1|all`, and excludes hidden photos by default.
  - UI: a heart and stars in the lightbox panel header and as a hover affordance on tiles. Keys `F`, `0-5` and `H` (UX-4). An "★ Favorites" toggle chip at the top of the sidebar. A "Hidden (n)" entry at the bottom of the sidebar to review or restore them.
  - Trash: in Electron, use `shell.trashItem(file_path)` (recoverable), then mark the row `status='missing'` or purge it. In the browser build, offer only Hide. Pair every destructive action with the existing Undo toast (`app.js:34`).
  - Slideshow/MP4 gain a "Favorites only" switch, which is just `fav=1` in `activeFilters()`.
- **Open questions:** Should the rating be written to JPEG XMP/EXIF `Rating` through the existing atomic writer (`exifwriter.js`) so other apps see it? Should Trash delete files from the project folder, or only from the catalog?

### UX-7 — Make the sidebar a real faceted filter, with live stats
- **Category:** UX / Feature
- **Impact:** High · **Effort:** M
- **Problem:** Facet counts are global (`queries.js:97-112`). After selecting `2023`, the Countries list still shows all-time counts, and you can click your way into empty combinations. Each dimension takes only one value (`toggleFilter`, `app.js:120`), so "France **or** Italy" is impossible. There's no date-range filter, so you can't say "this trip" or "summer 2023". Cameras and countries never collapse, unlike tags (`app.js:93-95`). The stats card (`index.html:40-44`) shows global totals that don't change when you filter, and it isn't clickable. `stats.missing` is computed (`queries.js:113`) but never shown. Small inconsistency: the country and camera facet counts don't require `date_taken IS NOT NULL`, but `buildFilters` does, so counts can exceed the results.
- **Proposal:**
  - `/api/stats?…filters` computes each facet with **all other** filters applied (standard faceting). Show zero-count chips greyed out or hide them.
  - Multi-select within a dimension (OR) and AND across dimensions. Send `country=FR,IT` and change `buildFilters` to `IN (…)`.
  - Add `from`/`to` (ISO dates) to `buildFilters`. This also unlocks UX-10 and the year ranges in UX-5.
  - Collapse every facet list past ~8 entries, with "Show all" and a filter-within-facet input for long camera and tag lists.
  - Stats card: "**34** of 1,204 photos · 12 geotagged · 2 countries". *Geotagged* opens Map, *Countries* scrolls to the facet. Add a "⚠ 3 missing on disk" line when `missing > 0`, and "17 dates estimated" (`date_source != 'exif'`) as a review queue.
- **Open questions:** Would a fuller "Overview" dashboard (photos per year, top places, "on this day") be worth a home screen, or is the live stats card enough? The card is cheaper and keeps the 3-tab model.

### UX-8 — Put the full state in the URL and make Back behave
- **Category:** UX / Reliability
- **Impact:** Med · **Effort:** M
- **Problem:** Only the tab is in the hash (`app.js:272`). Reloading, or the Electron app relaunching, loses filters, the slider and mode, the open group, and the open photo. Back moves between tabs but doesn't close the lightbox or leave a group. `switchView` never closes the lightbox, so Back can change the tab *underneath* an open lightbox. Group detail and lightbox aren't history entries, so the mouse Back button often leaves the app context entirely in a browser.
- **Proposal:** Write a small router that serialises `#/timeline?year=2023&country=FR&mode=spacetime&step=8&group=<id>&photo=123`. Use `pushState` for opening a group or the lightbox, so Back closes them. Use `replaceState` for filter and slider changes, so they don't flood history. On boot, parse the URL and apply it once the views are ready. This replaces the 400 ms `setTimeout` in `app.js:460`. Mirror the last URL per project into `localStorage` so the desktop app reopens where you left off.
- **Open questions:** Should filter changes be undoable with Back (pushState) or not (replaceState)? Most photo apps use replaceState.

### UX-9 — Every filter click silently re-queries the hidden map
- **Category:** Bug / Performance
- **Impact:** Med · **Effort:** S
- **Problem:** `filtersChanged()` calls `MapView.refresh()` (`app.js:139`), unlike `refreshAll()`, which calls `MapView.invalidate()` (`app.js:386`). So every chip click on the Timeline creates the Leaflet map inside the `display:none` `#view-map` (`map.js:55`) and fetches `/api/geo` and `/api/journeys`, even if the user never opens the Map. `fitBounds` then runs against a 0×0 container (`map.js:93`). That's Leaflet's known hidden-container problem: wrong zoom, or NaN-LatLng errors. When the tab is finally opened, `show()` only calls `invalidateSize` because `needsLoad` is already false (`map.js:206`), so the bad fit sticks.
- **Proposal:** Change `app.js:139` to `MapView.invalidate()`. Better still, fold both fan-out lists into one subscription (UX-14), so they can't drift apart again. In `show()`, re-fit bounds the first time the map becomes visible after a background refresh.
- **Open questions:** None.

### UX-10 — Give "scope" a first-class meaning: play or map *this group*, plus multi-select
- **Category:** Feature / UX
- **Impact:** Med · **Effort:** L
- **Problem:** The only selection model is "everything matching the filters". After opening a trip in the Timeline detail, the Slideshow tab still plays the whole library, and Map shows everything. There's no Ctrl/Shift-click on tiles, so you can't batch-tag, favourite, hide or slideshow a hand-picked set.
- **Proposal:**
  - Short term (S/M): add "▶ Play" and "🗺 Show on map" buttons to the group detail header (`timeline.js:258`) and to whole-view banners. Each sets a temporary `from`/`to` filter (UX-7) labelled with the group title ("📍 Paris, May 2023 ✕"), then switches tabs. One concept, and every view already respects it.
  - Long term (L): a selection layer with a checkbox on tile hover, Shift-range and Ctrl-toggle. A contextual action bar replaces the topbar actions: "12 selected · Tag · ★ · Hide · ▶ Slideshow · Clear". Selection is a `Set` of ids in the store, and Slideshow/Export accept `ids=` as well as filters.
- **Open questions:** Should the selection persist across tabs, or clear on tab change? I'd recommend persisting it, with a visible "n selected" pill.

### UX-11 — Accessibility pass: focusable tiles, focus management, ARIA state, contrast
- **Category:** Accessibility
- **Impact:** High · **Effort:** M
- **Problem:**
  - **Photo tiles can't be reached by keyboard.** `tile()` builds a `div` with only a click listener (`app.js:182, 196`), and the `<img>` has no `alt`. Group cards do it right (`timeline.js:204-209`).
  - **Focus is lost on every filter click.** `renderChips` rebuilds the chip DOM (`app.js:110`), so a keyboard user who presses Enter on a chip lands on `<body>`.
  - **Dialogs aren't dialogs.** The lightbox, import dialog, folder browser and launcher (`index.html:184, 195, 217, 235`) have no `role="dialog"`/`aria-modal`. They don't move focus in, trap Tab, or return focus to the opener. Tab from the lightbox walks the sidebar behind it.
  - **State is conveyed by colour only.** Tabs have no `role="tab"`/`aria-selected` (`index.html:20-24`). Filter chips and the segmented toggles (`index.html:83-91`) have no `aria-pressed`. The granularity slider has no `aria-valuetext` (it should say "Trip", not "8").
  - **Icon-only buttons are unlabelled:** `#impClose`, `#fbClose` (✕) and `#ssPrev`/`#ssNext` (‹ ›) (`index.html:155-156, 219, 237`).
  - **Contrast:** `.fb-selected.fb-warn` uses `--warn #f9ab00` on white, about **2:1** (`styles.css:388`). `--muted-2 #80868b` is about 3.7:1 and is used for 10-12 px text (`styles.css:345, 371`). Both fail WCAG AA.
  - Error toasts use `role="status"` (`app.js:36`). They should use `role="alert"`, and the scan bar (`#scanStatus`) isn't a live region. Map flyTo, crossfades and the sidebar collapse ignore `prefers-reduced-motion`.
- **Proposal:** Make tiles `<button class="photo-tile" aria-label="IMG_1234 · 12 May 2023 · France">` with `alt=""` on the inner img. Arrow-key roving focus within a day row is a nice extra. Re-render chips by diffing classes instead of `innerHTML=''`, or restore focus to the chip with the same `data-key`. Add one `openDialog(el, {returnFocus})` helper for all four overlays. Add `aria-pressed`/`aria-selected`/`aria-valuetext` where `.active` is toggled today. Darken warn text to `#b06000` and `--muted-2` to `#6b7075`. Add a `@media (prefers-reduced-motion: reduce)` block that zeroes the transitions and passes `{animate:false}` to Leaflet.
- **Open questions:** Is a keyboard-only and screen-reader smoke test feasible in CI? An axe-core run in Playwright would do it.

### UX-12 — Responsive layout and a dark theme
- **Category:** UX
- **Impact:** Med · **Effort:** M
- **Problem:** `styles.css` has **no `@media` queries at all**. The Electron window allows widths down to 1024 px (`electron/main.js:64`). The Timeline toolbar is a non-wrapping flex row (`styles.css:400`) whose contents (240 px slider, two segmented toggles, hint, Tag combos) add up to roughly 1,000 px. With the 256 px sidebar (`styles.css:117`) it only gets about 770 px, so it squeezes and wraps text. In the Slideshow, the 480 px map column (`styles.css:298`) leaves about 290 px for the photo at that width. The lightbox hard-codes `right: 380px` and `calc(100vw - 400px)` (`styles.css:262-268`). There's no dark theme. Photo apps are usually dark-first (the lightbox and map stage already are), and the Electron window's `backgroundColor: '#0e1014'` (`main.js:66`) flashes dark before the light UI paints.
- **Proposal:**
  - Breakpoints: below about 1200 px, let `.moments-toolbar` wrap and shrink the slider. Make the sidebar collapsible (a ☰ toggle in the topbar, state saved in localStorage, reusing the existing `.map-focus` collapse CSS at `styles.css:122`). Below about 1100 px, switch the slideshow grid to `1fr 34%` and let the lightbox panel become an overlay drawer toggled with `I`.
  - Dark theme: the tokens are already there. Add `@media (prefers-color-scheme: dark) { :root{…} }` plus a manual Light/Dark/System toggle via `[data-theme]`. First replace the hard-coded light values: `#fff` in `.seg-toggle-btn.active` (`styles.css:404`) and `.scan-status .bar` (111), `rgba(255,255,255,0)` in the `.day-header` gradient (156), the scrollbar greys (61-62), the inline `background:#1a73e8` in `map.js:42`, and the inline `style=` attributes in `tagging.js:18, 39, 66`. Add `<meta name="color-scheme" content="light dark">`. Set the Electron `backgroundColor` from `nativeTheme.shouldUseDarkColors`. ArcGIS has a dark-grey basemap for map tiles.
- **Open questions:** Should dark be the default? I'd recommend following the system setting.

### UX-13 — Loading, error and empty states, and a better toast
- **Category:** UX
- **Impact:** Med · **Effort:** S
- **Problem:** Views show nothing while loading. Timeline, Map and Slideshow stay blank until the fetch resolves, so a 400-photo spine looks like a broken app for a moment. On failure the pane stays blank and a 3-second toast is the only clue (`timeline.js:468`, `map.js:65`, `slideshow.js:39`). There's no retry. Empty states are inconsistent: the Timeline offers a "Clear filters" button (`timeline.js:164-168`), the Slideshow shows static text pointing "on the left" (`index.html:176-179`), and Map shows an empty world with only a toolbar note (`map.js:97`). The toast has a single slot, so a new message replaces a pending **Undo** (for example removing a tag and then adding one, `tagging.js:107` then `:93`). Errors vanish after 3 s and can't be dismissed or re-read.
- **Proposal:** Add a shared `ui.state(host, {kind:'loading'|'empty'|'error', title, body, actions})` helper. Use skeleton tiles or cards for loading (grey `--surface-3` blocks sized like the justified grid). Errors render inline with **Retry**. Empty states always offer the relevant action: Clear filters, Import, or "Show photos without location". Give the toast a small queue: Undo toasts stick around until superseded by another Undo or 8 s pass, errors persist with a ✕ until dismissed, and timers pause on hover.
- **Open questions:** None.

### UX-14 — API layer: typed errors, real cancellation, global handling, and a consistent server contract
- **Category:** Reliability / Code quality
- **Impact:** Med · **Effort:** M
- **Problem:**
  - `API.get`, `post` and `del` are three copies of the same code (`api.js:2-32`), and they throw a plain `Error(message)`, which drops `errorCode`, `status` and `details`. The UI therefore can't react to `NO_ACTIVE_PROJECT` (`server.js:227`) by showing the launcher, or to `WRITE_LOCK_FAILED` with a "busy, retry" message. A dead server shows the raw "Failed to fetch".
  - Cancellation is reimplemented with six sequence counters, and superseded requests still run to completion on the server. That matters for heavy `/api/groups?withPhotos=1` calls while the user drags the slider.
  - Modules bypass the layer: `map.js:26` has its own `qs`, and there are raw paths in `map.js:62-63`, `tagging.js:62, 89, 102` and `slideshow.js:186`.
  - Server side, error codes are misused. `INVALID_IMAGE_FORMAT` covers plain validation errors (`server.js:153, 220, 240, 305, 388, 405, 423, 455, 466`), and `WRITE_LOCK_FAILED` means "folder is already a project" (`server.js:156`). Unknown `/api/*` routes fall through to Express's HTML 404 (`server.js:537`). Malformed JSON bodies become a 500 `INTERNAL_ERROR` through the generic handler (`server.js:542`).
- **Proposal:**
  - Add one `API.request(path, {method, body, signal})` that throws `ApiError{status, code, message, details}` and maps `TypeError` to `code:'OFFLINE'`.
  - Add a `latest()` helper: `const load = latest(); load((signal) => API.get(url, {signal}))`. It aborts the previous call and resolves only for the newest one. It replaces `loadSeq`/`refreshSeq`/`navSeq`/`lbSeq`.
  - Add a global `onApiError` hook: `NO_ACTIVE_PROJECT` → `Projects.showLauncher()`, and `OFFLINE` → a persistent "Can't reach the gallery engine — Retry" banner.
  - Move every endpoint into `api.js` (`geo`, `journeys`, `addTag`, `removeTag`, `recommendations`, `exportMp4`).
  - Server: add `VALIDATION_ERROR` (400), `CONFLICT`/`BUSY` (409) and `NOT_FOUND` codes. Add a JSON 404 for `/api/*`. Map `entity.parse.failed` to 400. Update `plan/features.md` §7 to match.
- **Open questions:** Would changing error codes break any external consumers, such as the CLI or a future mobile client? A frontend audit shows nothing reads `errorCode` today.

### UX-15 — Frontend structure: ES modules, a tiny store, and dead-code removal
- **Category:** Code quality
- **Impact:** Med · **Effort:** M
- **Problem:** `app.js` (480 lines) mixes formatting helpers, filters/sidebar, lightbox, routing, the job/SSE plumbing and the scan UI. Modules depend on script order and implicit globals, and they mix `GalleryApp.esc` and the bare `esc` (`map.js:87`, `timeline.js:73`). Helpers are duplicated: `$`/`el` are redefined in `timeline.js:21-28`, and `projects.js:14-17` has its own `esc`, which **doesn't escape `'`**. The ArcGIS tile URL appears four times (`app.js:250`, `map.js:35`, `timeline.js:288`, `slideshow.js:29`). The filter fan-out exists twice and has already drifted (`filtersChanged`, `app.js:136-142`, vs `refreshAll`, `app.js:383-389`, which caused UX-9). Tag edits refresh the sidebar but not the views, so removing the active `#tag` filter's tag from a photo leaves it on screen (`tagging.js:96, 106`). Dead code: `filterByCluster` and the `cluster` filter (`app.js:463`), `API.calendar` (`api.js:556`), and the unused endpoints `/api/timeline`, `/api/rollups`, `/api/segments*`, `/api/calendar`, `/api/directories` and `POST /api/clusters`. There are no frontend tests.
- **Proposal:** Move to native `<script type="module">`. This still needs no build step. Suggested layout: `core/{api,store,router,keys}.js`, `ui/{lightbox,sidebar,toast,dialog,state,jobs}.js`, `util/{dom,format,geo}.js` (shared `esc`, `el`, `haversine`, `TILE_URL`, `makeMap()`), and `views/{timeline,map,slideshow}.js`. A ~40-line store (`get`, `set`, `subscribe(selector, fn)`) holds `filters`, `scope`, `selection` and `catalogVersion`. Views subscribe and stay lazy when hidden, replacing the hand-written fan-outs, and tag edits bump `catalogVersion`. Delete or flag the dead endpoints. Add a handful of `node --test` + jsdom tests for the pure parts: the search parser (UX-5), the URL (de)serialiser (UX-8), and `fmtDateRange`.
- **Open questions:** Should this be one refactor PR, or migrate one module at a time? Module at a time works, because modules can still publish `window.X` during the transition.

### UX-16 — Grid performance: right-size the thumbnails and skip offscreen rendering
- **Category:** Performance
- **Impact:** Med · **Effort:** S
- **Problem:** Every grid tile requests the **PREVIEW (800 px)** rendition (`app.js:191`), even though tiles are about 180 px tall (about 270 px wide for 3:2). The auto "All photos" spine shows up to 400 photos (`timeline.js:30`, `WHOLE_MAX`), so a first visit generates and decodes up to 400 800-px JPEGs. MICRO (150 px) is too soft for this size, so there's no good tier in between. The spine also mounts every tile at once. Leaflet and markercluster are parsed on boot even though Timeline is the default tab (`index.html:9-11, 269-270`). That's minor locally.
- **Proposal:** Add a ~400 px `GRID` tier (or `srcset` with MICRO/GRID/PREVIEW plus `sizes="270px"`) and `decoding="async"`. Add `content-visibility: auto; contain-intrinsic-size: auto 600px;` to `.day-group` and `.whole-seg`. This CSS-only change cuts layout and paint for offscreen days with no virtualisation code. Optionally lazy-load Leaflet the first time a map is needed.
- **Open questions:** What's an acceptable disk budget for an extra thumbnail tier? Roughly 25-40 KB per photo.

## Quick wins

High impact or high-value fixes that are small to do: **UX-1**, **UX-2**, **UX-3**, **UX-9**, **UX-13**, **UX-16**. The input-guard part of **UX-4** (ignore arrow keys inside inputs, a one-line fix) and the contrast and label fixes in **UX-11** are also quick.
