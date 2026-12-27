# Map, Journeys & Places — Review

Scope: the **Map & Journeys** tab (`public/js/map.js`, map parts of `public/index.html` / `styles.css`), journey segmentation (`src/services/journeys.js`), spatial index + DBSCAN (`src/services/spatial.js`, `src/services/clustering.js`), offline geocoding (`src/services/geocode.js`), the keyword-itemset panel (`public/js/clusters.js`, which is now the "Keywords" panel inside Timeline), and the related routes (`src/api/server.js:355-431`). Reviewed against the working tree on `ux-improvements`.

## How it works today

- **One map, two layers.** `MapView.refresh()` fetches `/api/geo` and `/api/journeys` in parallel (`public/js/map.js:61-64`). It adds every geotagged photo as an identical 12px blue `divIcon` dot to a `markerClusterGroup` (`map.js:40-51`, `83-91`), draws each journey track as a polyline with a rotating hue (`map.js:74-80`), and calls `fitBounds` on all points (`map.js:93`).
- **Map Focus mode.** Clicking a marker shrinks the map into a right rail and shows the photo large. Prev/next walks the *chronological* geo list and `flyTo`s each photo (`map.js:116-153`). "Open full view" passes the geo list to the lightbox (`map.js:182-187`).
- **Journeys.** All filtered geotagged photos are sorted by time and split wherever the next photo is >80 km or >8 h away (`journeys.js:35-53`). Single-point segments are dropped from the tracks (`journeys.js:56-57`). The only summary is "N photos on the map · X km of routes" (`map.js:95-97`).
- **Filters.** Sidebar filters (year/country/camera/tag/tagsAll/search) go through the shared `buildFilters` (`src/api/queries.js:16-38`). Every filter change calls `MapView.refresh()` directly (`public/js/app.js:139`).
- **Tiles.** These are always loaded online from ArcGIS World_Street_Map. The URL is hard-coded in four places (`map.js:35`, `app.js:250`, `slideshow.js:29`, `timeline.js:288`). `config.paths.tileCacheDir` and `config.cache.TILE_MAX_BYTES` (`src/config.js:125,203`) are defined but nothing uses them.
- **Country.** It is resolved once at ingest by ray-casting against `data/countries.json`: 221 countries, outer rings only, RDP-simplified (`geocode.js:451-463`). Flags come from regional-indicator emoji plus the vendored Twemoji font (`public/js/api.js:86-101`).
- **DBSCAN "Places"** (`clustering.js:226-320`) has grid-index DBSCAN, Jaccard stable IDs and a rename endpoint (`server.js:414-429`). **The UI no longer calls any of it.** `POST /api/clusters`, `POST /api/clusters/:id/name`, the `cluster` filter (`queries.js:24`) and `GalleryApp.filterByCluster` (`app.js:463-467`) are all orphaned. The spatial role moved to the Space+Time grouping.
- **Apriori itemsets** (`clustering.js:326-394`) are mined over tags (mostly folder-derived) and shown as clickable chips in the Timeline's Keywords panel. Clicking one sets `tagsAll` and switches to Timeline (`app.js:468-472`).
- **Timeline groups already carry geography.** Each group has `centroid`, `bbox` and `km` (`src/services/grouping.js:113-128,160`), and the group detail view draws its own numbered-stop mini-map (`public/js/timeline.js:276-302`). The Map tab doesn't use any of this.

## Strengths

- Map Focus is a good interaction: the map stays visible and glides between photos, the sidebar collapses, and Esc and lightbox key ownership are handled carefully (`map.js:225-234`).
- Async races are handled well: `refreshSeq` in the map, `loadSeq` in the keywords panel, and `lbSeq` in the lightbox mini-map.
- The geocoder is fully offline with a bbox prefilter, and place names come from one shared source (`naming.js`), so the map, timeline and clusters agree.
- Leaflet and markercluster are vendored, so the app shell works offline. Co-located photos spiderfy instead of stacking.
- Journey thresholds come from a single config block, as documented.

## Suggestions

### MP-1 — Bug: filtering while the Map tab is hidden leaves the map at the wrong view (and fetches on every filter click)
- **Category:** Bug
- **Impact:** High · **Effort:** S
- **Problem:** `filtersChanged()` calls `MapView.refresh()` no matter which tab is visible (`public/js/app.js:139`). `refresh()` then calls `ensure()`, which creates the Leaflet map inside the `display:none` `#view-map` (`styles.css:149`), and calls `fitBounds(..., {padding:[40,40], maxZoom:12})` (`map.js:93`).
  - With a 0×0 container, Leaflet 1.9.4's `getBoundsZoom` computes a negative scale. `getScaleZoom` turns the resulting `NaN` into `Infinity`, and that is clamped to `maxZoom`. The map is therefore set to **zoom 12, centred on the bbox midpoint**.
  - `show()` then only calls `invalidateSize()` and does not refit, because `needsLoad` is already `false` (`map.js:203-207`).
  - Repro: open the app on Timeline, click a year or country chip, then open Map. A multi-city filter (Paris + California) lands at street level in the middle of the Atlantic.
  - Every filter click on Timeline also pays for two full geo queries (`/api/geo` + `/api/journeys`) whose results nobody sees. `refreshAll()` already does this correctly with `invalidate()` (`app.js:386`).
- **Proposal:** Change `app.js:139` to `window.MapView.invalidate()`. That function already refreshes only when `state.view === 'map'` (`map.js:208-211`). As defence in depth, have `refresh()` skip `fitBounds` when `map.getSize().x === 0` and set a `needsFit` flag that `show()` handles after `invalidateSize()`.
- **Open questions:** None.

### MP-2 — Add a way back from the map to the photos: "Photos in this area"
- **Category:** Feature / UX
- **Impact:** High · **Effort:** M
- **Problem:** The map is browse-only. Today you can only reach photos from the map by clicking one dot at a time; Map Focus pages through the *whole* filtered world in time order (`map.js:127-133`). There is no "show me everything I shot around Kyoto", which is the main reason to open a photo map. A markercluster click only zooms in. There is also no `bbox` filter in `buildFilters` (`queries.js:16-38`), so the Timeline can't be narrowed by area.
- **Proposal:**
  1. Add `bbox=minLat,minLon,maxLat,maxLon` to `buildFilters`. Split it into two ranges when `minLon > maxLon` (antimeridian). `idx_photos_coords` already exists (`schema.sql:88`).
  2. Add a floating **"N photos in view"** pill to the map toolbar. It updates on `moveend` and is counted client-side from `geoPhotos`. Clicking it opens a bottom drawer: a horizontally scrolling strip of MICRO thumbnails for the visible photos. Clicking a thumbnail enters Map Focus scoped to *that* subset.
  3. On a markercluster click (`clusterclick`), show a popup with a 2×2 thumbnail collage, a count and the date range, plus **View these** (enter Focus with those markers) and **Show in Timeline** (set `filters.bbox` with the label "📍 Area near Kyoto, Japan", then `switchView('moments')`).
- **Open questions:** Should the bbox filter be a removable sidebar chip like the others? (I'd say yes; it fits the existing active-filter chips at `app.js:150-162`.)

### MP-3 — Use photo thumbnails as markers and cluster icons
- **Category:** UX
- **Impact:** High · **Effort:** M
- **Problem:** Every photo is the same blue dot (`map.js:40-45`), and clusters use markercluster's default green/yellow/orange count bubbles. The map shows *where* but not *what*, so finding "the beach photo" means hovering dozens of date tooltips. Every photo-map product people know (Apple, Google, Lightroom) shows the picture on the map.
- **Proposal:**
  - Pass `iconCreateFunction` to `L.markerClusterGroup`. Render a 44px rounded MICRO thumbnail of the cluster's *best* child (first, or most central) with a count badge in the corner.
  - At max zoom or for singletons, render a 36px thumbnail marker. Keep the blue dot when the photo count is very high and the zoom is low (see MP-8).
  - `/api/geo` already returns `id`, so `API.thumb(id,'MICRO')` is enough. The `<img loading="lazy">` inside a `divIcon` loads only when the marker is actually rendered.
- **Open questions:** Should the cover be the earliest photo, the one nearest the cluster centroid, or a favourite once favourites exist?

### MP-4 — Places without GPS: show the gap and let users fix it
- **Category:** Feature
- **Impact:** High · **Effort:** L
- **Problem:** Photos without coordinates silently don't exist on the map. The toolbar shows only the geotagged count (`map.js:95-97`); the not-on-map count is never shown. There is no way to assign a location. The lightbox shows "GPS —" and no map (`app.js:236,240`), even though the information to *infer* a location is usually there: phone photos taken an hour before and after a DSLR shot have GPS.
- **Proposal:**
  1. **Coverage line:** "1,204 photos · 312 on the map · **892 without location** ›". The link opens a filtered Timeline (`filters.noGps=1`, a new `buildFilters` clause `latitude IS NULL`).
  2. **Suggested location:** for a no-GPS photo, find the nearest geotagged photos before and after it in time (two indexed queries on `date_taken`). If both are within ~2 h and <5 km apart, suggest their interpolated point. In the lightbox, show "📍 Probably near Montmartre, Paris (from 6 photos taken within 40 min) [Use this] [Pick on map]".
  3. **Pick on map / bulk assign:** in the lightbox mini-map or in a Timeline multi-select, click a point on the map to set the location.
  4. Store new columns `location_source ('exif'|'manual'|'inferred')`. Re-run `countryForCoord` and the rollups. DB-only by default, with optional EXIF GPS write-back reusing the atomic JPEG writer.
  5. Draw inferred and manual markers hollow, so users can tell them apart from real GPS.
- **Open questions:** Should GPS ever be written back into files? (Writing location into files is more privacy-sensitive than tags.) Should inferred locations be applied automatically above a confidence threshold, or only suggested?

### MP-5 — Reliability: the offline geocoder misses coastal shots, enclaves and microstates; no Null Island guard
- **Category:** Reliability / Bug
- **Impact:** High · **Effort:** S–M
- **Problem:** I probed `countryForCoord` with real landmarks:
  - **`null`** (photo gets no country, no flag, and drops out of the country filter): Golden Gate Bridge, Statue of Liberty, Hong Kong Central, Venice, Positano, Monaco.
  - **Wrong country:** Maseru, Lesotho returns **ZA**. Rings are outer-only (`geocode.js:410-413`), so South Africa's ring contains Lesotho, and the first match wins (`geocode.js:455-461`).
  - **Missing from the dataset:** VA, SM, MC and MO. The Vatican returns `IT`.

  Coastal, harbour, island and lake photos are exactly where people take travel photos, so this hurts the country filter, flags and `placeName` labels.

  Separately, `metadata.js:144-145` accepts `(0,0)` as a valid fix. Some apps and stripped files write 0/0, which puts markers off West Africa and forces `fitBounds` out to world zoom.
- **Proposal:**
  1. Sort `dataset.countries` by bbox area, ascending, once in `load()`. Enclaves then match before their host (fixes LS, and VA/SM once added).
  2. Add a **nearest-border fallback**: if no ring contains the point, compute point-to-segment distance against countries whose bbox, padded by ~0.3°, contains the point. Accept the nearest one within ~25 km.
  3. Regenerate `countries.json` with Natural Earth "map units" or add the microstates.
  4. Treat `|lat|<1e-6 && |lon|<1e-6` as no GPS in `metadata.js`.
  5. Ship a one-shot "re-geocode all" migration so existing catalogs benefit (`UPDATE photos SET country_code=?` in a transaction, then rebuild the rollups).
  6. Add unit tests for the landmarks above.
- **Open questions:** Is a slightly larger `countries.json` acceptable? It is 3.3 MB today.

### MP-6 — Trip storytelling: journeys colored and labeled by trip, linked to the Timeline
- **Category:** Feature / UX
- **Impact:** High · **Effort:** M
- **Problem:** The 8 h rule splits a 5-day Paris trip into five or more unrelated polylines, each with an arbitrary hue (`map.js:77`). Tracks have no tooltip, popup, direction or legend. The 80 km breaks leave flights as unexplained gaps.

  Meanwhile the Timeline's Space+Time grouping already knows the trips, with `place`, date label, `bbox`, `centroid` and `km` (`grouping.js:113-160`). Nothing on the map uses it, and nothing in the Timeline jumps to the map: the group header has no "Show on map" (`timeline.js:256-273`).
- **Proposal:**
  - **Map side:** fetch `/api/groups?mode=spacetime&step=<current>` (lightweight list, no photos) alongside the geo data. Color each track by the group it falls in, and add a collapsible **Trips legend** on the map: `🇫🇷 Paris, France · May 4–7, 2024 · 38 km`.
    - Hovering a row highlights its tracks and dims the rest.
    - Clicking a row runs `fitBounds(group.bbox)` and scopes Map Focus to that trip.
    - Draw >80 km hops between consecutive segments of the same trip as thin dashed geodesic arcs ("flights"), so the story reads continuously.
    - Add small arrowheads or numbered stop markers, reusing the `stop-marker` style from `timeline.js:292`.
  - **Timeline side:** add a **"Show on map ›"** button to the group detail header. It sets a `map.pendingFocus = {bbox, groupId}` and calls `switchView('map')`.
  - **Optional "Play trip":** animate along the track at a fixed speed, flying to each stop and showing its cover. The slideshow already does the glide-pan.
- **Open questions:** Should the legend follow the Timeline's granularity slider position, or always use the "Trip" tier?

### MP-7 — Offline maps: cache tiles, centralize the tile source, and add a vector fallback
- **Category:** Feature / Reliability
- **Impact:** High · **Effort:** M
- **Problem:** The app is pitched as local-first, but every map (Map tab, lightbox mini-map, slideshow, group detail) goes blank grey offline (README "Network use"). The tile URL is copy-pasted four times (`map.js:35`, `app.js:250`, `slideshow.js:29`, `timeline.js:288`). The planned tile cache (`config.paths.tileCacheDir`, `TILE_MAX_BYTES`, `plan/features.md` §2) is unimplemented. Nothing tells the user why the map is empty: there are no `tileerror` handlers.
- **Proposal:**
  1. Add a `GET /api/tiles/:z/:x/:y` proxy. Serve from `<project-or-cache>/tiles/z/x/y.png` when present; otherwise fetch upstream, store it, and serve. Use an LRU sweep by `atime` against `TILE_MAX_BYTES`. Every area you've browsed online then works offline. Optionally add a "Download map for this trip" action that pre-fetches tiles for the trip bbox at zoom 3–14.
  2. Create one `MapTiles.layer(opts)` helper in `api.js` used by all four maps, plus the attribution the ArcGIS layer requires.
  3. **Offline fallback basemap:** if `tileerror` fires repeatedly or `navigator.onLine === false`, add a canvas `L.geoJSON` of `data/countries.json` with land fill and borders, served by a new `/api/countries.geojson`. It's crude but readable, and markers and tracks stay meaningful. Show a small "Offline — showing simplified map" badge.
  4. Reuse the same outlines as the backdrop of the MP4 journey panel, which is drawn on a flat `#14171e` rectangle today (`exportvideo.js:79-81`).
- **Open questions:** Should the tile cache be per-project (portable with the folder) or app-wide? I'd say app-wide. Check Esri's tile terms for caching and redistribution; OSM-based providers have explicit policies.

### MP-8 — Performance at 50k geotagged photos: chunked markers, lazy tooltips, one payload
- **Category:** Performance
- **Impact:** High · **Effort:** S
- **Problem:** For 50k photos:
  - `refresh()` builds 50k `L.marker`s, each with an eagerly bound tooltip and a click closure (`map.js:83-90`), then calls `addLayers` without `chunkedLoading` (`map.js:47-51`). This freezes the main thread for seconds.
  - `/api/geo` and `/api/journeys` run nearly the same query and ship the same coordinates twice (`server.js:355-364`, `journeys.js:20-26`).
  - Tracks use Leaflet's default SVG renderer, which means thousands of SVG paths.
  - Toggling "Show routes" re-fetches both endpoints, refits bounds and exits Focus (`map.js:217`).
- **Proposal:**
  - Set `chunkedLoading: true` (and `chunkProgress` for a small progress bar).
  - Drop per-marker `bindTooltip`. Use one `clusterLayer.on('mouseover', e => …)` that builds the tooltip lazily from `e.layer.options.photoIdx`. Same for click.
  - Make one endpoint `/api/map?…` return `{photos, segments:[[startIdx,endIdx],…], stats}`, with segments as index ranges into `photos`. Drop the duplicated `name`, `country` and `date` fields per track point.
  - Use `L.canvas()` for the `trackLayer` polylines.
  - Make the journey toggle add or remove `trackLayer` locally without a refetch.
- **Open questions:** None.

### MP-9 — Bug (latent, severe): DBSCAN has a runaway queue that is super-cubic on dense data
- **Category:** Bug / Performance
- **Impact:** Med (no UI calls it today, but `POST /api/clusters` is reachable and it's the advertised Phase-2 feature) · **Effort:** S
- **Problem:** In `spatial.js:173-187`, every core point pushes *all* not-yet-assigned neighbours onto `queue` (`:180`). Points are marked assigned only when dequeued, so the same point is enqueued once per neighbour. On top of that, `queue.shift()` (`:175`) is O(n). I measured photos within 100 m of each other, eps 300 m:
  - **200 points: 0.24 s**
  - **400 points: 2.9 s**
  - **1,000 points: 167 s**

  A normal "home" location with a few thousand photos would hang the server, which is single-threaded, so the whole UI blocks.

  Other problems in `computeSpatialClusters`:
  - The grid cell is `max(0.05°, eps)`, about 5.5 km at the default 300 m eps (`spatial.js:155`), so city-dense data degenerates to a linear scan per query.
  - It loads members with an N+1 query per existing cluster (`clustering.js:247`).
  - **Data-loss bug:** a *filtered* recompute (the `body` filters are passed into `buildFilters`, `clustering.js:233`) deletes every existing cluster at that radius that didn't match the *filtered* subset (`clustering.js:271-275`). That includes their `custom_named` user-chosen names.
- **Proposal:**
  - Mark points as "queued/assigned" when they are *pushed*, not when popped. Use a read index (`for (let k=0;k<queue.length;k++)`) instead of `shift()`. Set the grid cell to ~`eps` in degrees.
  - Load memberships with one `SELECT cluster_id, photo_id FROM photo_clusters JOIN clusters …`.
  - Either refuse filtered recomputes for persisted clusters, or delete only clusters whose members are all inside the filtered set.
  - Add a dense-blob regression test to `test/spatial.test.js` (e.g. 5k points in under 1 s).
- **Open questions:** These are only worth doing if MP-10 decides to keep Places.

### MP-10 — Decide the fate of the orphaned "Places" (DBSCAN) backend: revive it as a Places layer or delete it
- **Category:** Code quality / Feature
- **Impact:** Med · **Effort:** S (delete) / M (revive)
- **Problem:** The orphaned pieces are:
  - `computeSpatialClusters`, the rename route, the `clusters`/`photo_clusters` tables, the `cluster` filter (`queries.js:24`) and `filterByCluster` (`app.js:463-467`).
  - The `cluster` slot in `EMPTY_FILTERS` (`app.js:75`).
  - README and `plan/features.md` §3A, which still advertise a proximity slider and renaming.

  None of these are reachable from the UI; `clusters.js` is now only the keyword panel. That is dead code with a latent hang (MP-9), and the docs describe behaviour users can't find. At the same time, *named, renamable places* is exactly what this tab lacks: users can't call a spot "Grandma's house" and filter by it.
- **Proposal:** I'd revive it as a **Places** overlay on the Map tab:
  - A toggle "Show places" draws translucent circles at cluster centroids, labeled with the `placeName` and a count.
  - Clicking a place opens the MP-2 drawer.
  - A pencil icon renames it via the existing endpoint (`custom_named` survives recomputes through the Jaccard matching).
  - Places feed the map search (MP-13) and the Timeline's group titles: prefer a custom place name over a folder keyword when a group's centroid falls inside one.
  - Compute at one fixed radius (e.g. 300 m), incrementally after each scan instead of on request.

  If the owner doesn't want this, delete the route, service functions, filter and tables (with a migration), and update the README.
- **Open questions:** Revive or remove? If revived, should there be a user-facing radius slider (the original spec says 50 m–50 km) or one fixed radius?

### MP-11 — Apriori itemsets: redundant scans and a Set allocation per transaction per candidate
- **Category:** Performance
- **Impact:** Med · **Effort:** S
- **Problem:** `wordItemsets` loads **every** `photo_tags` row in the catalog regardless of filters (`clustering.js:334-336`). `countItemset` then builds `new Set(t)` for every transaction for every candidate (`clustering.js:353-360`). With 50k photos and ~40 frequent tags, that is about 780 pairs × 50k, roughly 39M Set constructions, re-run on every filter change while the panel is open (`app.js:141`). The L3 join also skips Apriori's subset pruning (`:382` checks only singletons).
- **Proposal:**
  - Filter in SQL (`WHERE pt.photo_id IN (SELECT id FROM photos WHERE ${where})`).
  - Build *vertical* tid-lists once: `Map<tag, Uint8Array|Set<photoId>>`. Pair support is then the intersection of the two smaller sets, and triple support is the pair's tid-list intersected with the third tag.
  - Prune triples whose three 2-subsets aren't all frequent.
  - Cache the result by filter key until the next `refreshAll`.
- **Open questions:** For the product side: most tags are folder-derived, so itemsets often just restate folder names ("paris + 2024"). Is the panel pulling its weight, or should it become "related tags" for the active tag filter?

### MP-12 — Journey correctness: estimated dates, export mismatch, antimeridian
- **Category:** Reliability
- **Impact:** Med · **Effort:** S
- **Problem:**
  - (a) Photos whose date came from a file name or mtime (`date_source` `filename`/`file`) are ordered into tracks as if they were exact (`journeys.js:20-26`). A copied-in batch with today's mtime draws a long false line.
  - (b) The MP4 exporter has its own segmentation that breaks on distance only (`exportvideo.js:64-70`), so the video's track differs from the map's, despite the comment "matches journey logic".
  - (c) A track crossing ±180° (Fiji, Aleutians, Pacific cruises) draws across the whole world. `SpatialIndex.within` also doesn't wrap longitude (`spatial.js:129-130`).
  - (d) Segments are ordered `date_taken, id`, but `/api/geo` orders by `date_taken` only (`server.js:361`). With burst shots in the same second, Focus order and track order can differ.
- **Proposal:**
  - Export `segmentTrack(points)` from `journeys.js`, use it in `exportvideo.js`, and exclude `date_source <> 'exif'` from tracks (still shown as markers).
  - Unwrap longitudes within a segment: add or subtract 360 when `|Δlon| > 180`.
  - Wrap `cj` in `within`.
  - Add `, id ASC` to `/api/geo`.
- **Open questions:** Should estimated-date photos be hidden from the map, or shown with a distinct (hollow) marker?

### MP-13 — Offline place search on the map
- **Category:** Feature / UX
- **Impact:** Med · **Effort:** S–M
- **Problem:** The only way to find "my photos from Lisbon" is panning, or the Country chip (country-level only). The search filter matches file and folder names (`queries.js:33-36`) but doesn't move the map.
- **Proposal:**
  - Add a search box to the map toolbar that autocompletes over three local sources:
    1. Place labels of trips and groups (`placeName`).
    2. Custom Places from MP-10.
    3. Country names from `countries.json`.
  - Picking a result calls `fitBounds` on its bbox and opens the MP-2 drawer.
  - The sources are already in memory server-side, so the endpoint can be `/api/places/search?q=` returning `{label, flag, bbox, count}`.
- **Open questions:** Bundle a small offline city gazetteer (GeoNames cities15000, about 2 MB) for city-level search even without folder keywords?

### MP-14 — "Where I've been" overlay: visited countries + stats
- **Category:** Feature
- **Impact:** Med · **Effort:** S
- **Problem:** Country data is computed for every photo and flags render nicely, but the map never shows the big-picture answer to "where have I been". The only summary is a km total (`map.js:95-97`).
- **Proposal:**
  - Add a "Countries" toggle that shades visited countries with the `countries.json` polygons (same `/api/countries.geojson` as MP-7). Opacity scales with photo count. Clicking a country applies the country filter.
  - Add a stats strip: `🇫🇷🇮🇹🇯🇵🇺🇸🇬🇧 5 countries · 23 trips · 1,840 km`.
  - It respects the year filter, so "2024 in places" works for free.
- **Open questions:** None.

## Quick wins

High impact, small effort:

- **MP-1**: one-line fix for wrong map view and wasted fetches.
- **MP-5**: Null Island guard, smallest-bbox-first ordering, nearest-border fallback.
- **MP-8**: `chunkedLoading`, lazy tooltips, local route toggle, canvas renderer.
- **MP-9**: if Places stays, the enqueue-once fix removes a server hang.
- **MP-14**: visited-countries overlay reuses data already on disk.
