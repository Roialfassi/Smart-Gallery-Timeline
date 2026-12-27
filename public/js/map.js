'use strict';

/*
 * The map. Photos are gathered into thumbnails per patch of screen, computed here from
 * two lists of coordinates, so only what is in view is ever drawn. Clicking a photo
 * opens it beside the map, which follows along while paging ("focus").
 */

const TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}';
const cssColor = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** A Leaflet map with the street tiles; without internet the photos still show on a plain ground. */
function makeMap(host, options = {}) {
  const map = L.map(host, { worldCopyJump: true, preferCanvas: true, zoomControl: false, minZoom: 2, ...options }).setView([25, 10], 2);
  L.tileLayer(TILES, { maxZoom: 18, attribution: 'Tiles © Esri' }).addTo(map);
  map.attributionControl.setPrefix(false);
  return map;
}

const MapView = (function () {
  const CELL = 76;
  let root;
  let map = null;
  let markers = null;
  let routes = null;
  let data = null; // { ids, x, y, lats, lons } with x/y as web-mercator 0..1
  let dirty = true;
  let seq = 0;
  let showing = new Map();
  let focus = -1; // index of the photo open beside the map
  let before = null;

  function build() {
    if (root) return;
    root = $('#view-map');
    root.innerHTML = `<div class="map-photo" hidden><img alt="" /><div class="map-photo-bar"><strong></strong><span class="muted"></span></div></div><div class="map-canvas"></div>
      <div class="map-tools"><span id="mapInfo" role="status"></span></div><div class="map-zoom"></div>`;
    map = makeMap($('.map-canvas', root));
    routes = L.layerGroup().addTo(map);
    markers = L.layerGroup().addTo(map);
    const tools = $('.map-tools', root);
    const toggle = button('Routes', { ic: 'route', cls: 'btn btn-small', title: 'Show or hide the routes between photos', run: () => { const on = !map.hasLayer(routes); if (on) routes.addTo(map); else routes.remove(); toggle.setAttribute('aria-pressed', String(on)); } });
    toggle.setAttribute('aria-pressed', 'true');
    tools.append(toggle, button('Select these', { ic: 'check', cls: 'btn btn-small', title: 'Select the photos in the visible area', run: () => Selection.set(inView().map((i) => data.ids[i])) }));
    $('.map-zoom', root).append(button('Zoom in', { ic: 'plus', cls: 'icon-btn', iconOnly: true, run: () => map.zoomIn() }), button('Zoom out', { ic: 'minus', cls: 'icon-btn', iconOnly: true, run: () => map.zoomOut() }),
      button('Show everything', { ic: 'globe', cls: 'icon-btn', iconOnly: true, run: fit }));
    const bar = $('.map-photo-bar', root);
    bar.prepend(button('Back to map', { ic: 'close', cls: 'icon-btn', iconOnly: true, run: leaveFocus }));
    bar.append(el('span', 'spacer'), button('Earlier photo', { ic: 'left', cls: 'icon-btn', iconOnly: true, run: () => step(-1) }), button('Later photo', { ic: 'right', cls: 'icon-btn', iconOnly: true, run: () => step(1) }),
      button('Open photo', { cls: 'btn btn-small', run: () => Viewer.open(data.ids[focus], data.ids, { onLeave: (id) => openFocus(data.ids.indexOf(id)) }) }));
    map.on('moveend', draw);
    document.addEventListener('keydown', (e) => {
      if (focus < 0 || App.view !== 'map' || Viewer.isOpen() || e.target.closest('input, dialog')) return;
      if (e.key === 'Escape') { e.stopPropagation(); leaveFocus(); }
      if (e.key === 'ArrowLeft') step(-1);
      if (e.key === 'ArrowRight') step(1);
    }, true);
  }

  async function load() {
    dirty = false;
    const mine = ++seq;
    const what = App.scope ? { ids: App.scope.ids } : { q: Search.q };
    $('#mapInfo').textContent = 'Loading…';
    let geo;
    let r;
    try { [geo, r] = await Promise.all([API.post('/api/geo/index', what), API.post('/api/routes', what)]); }
    catch (e) { dirty = true; toast(e.message, true); return; }
    if (mine !== seq) return;
    leaveFocus(true);
    const n = geo.ids.length;
    data = { ...geo, x: new Float64Array(n), y: new Float64Array(n) };
    for (let i = 0; i < n; i++) {
      const s = Math.sin((Math.max(-85, Math.min(85, geo.lats[i])) * Math.PI) / 180);
      data.x[i] = geo.lons[i] / 360 + 0.5;
      data.y[i] = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
    }
    routes.clearLayers();
    for (const t of r.tracks) L.polyline(t.line, { color: cssColor('--accent-strong'), weight: 2.5, opacity: 0.75, interactive: false }).addTo(routes);
    const none = $('.empty', root);
    if (none) none.remove();
    if (!n) root.append(emptyState({ ic: 'map', title: 'No places to show', text: 'None of these photos know where they were taken. Cameras and phones only record it when location is turned on.' }));
    $('#mapInfo').textContent = n ? `${photosText(n)}${r.stats.totalKm ? `, ${num(r.stats.totalKm)} km of routes` : ''}` : '';
    map.invalidateSize();
    fit();
    draw();
  }

  function fit() {
    if (!data || !data.ids.length) return;
    let [a, b, c, d] = [90, 180, -90, -180];
    for (let i = 0; i < data.ids.length; i++) { a = Math.min(a, data.lats[i]); c = Math.max(c, data.lats[i]); b = Math.min(b, data.lons[i]); d = Math.max(d, data.lons[i]); }
    map.fitBounds([[a, b], [c, d]], { padding: [70, 70], maxZoom: 14, animate: false });
  }

  function inView() {
    const b = map.getBounds();
    const [w, e, s, n] = [b.getWest(), b.getEast(), b.getSouth(), b.getNorth()];
    const out = [];
    for (let i = 0; i < data.ids.length; i++) if (data.lats[i] >= s && data.lats[i] <= n && data.lons[i] >= w && data.lons[i] <= e) out.push(i);
    return out;
  }

  /** Put the photos in view into a grid fixed to the ground, one thumbnail for each cell. */
  function draw() {
    if (!data || App.view !== 'map') return;
    const z = map.getZoom();
    const scale = 256 * 2 ** z / CELL;
    const b = map.getBounds().pad(0.15);
    const [w, e, s, n] = [b.getWest(), b.getEast(), b.getSouth(), b.getNorth()];
    const cells = new Map();
    for (let i = 0; i < data.ids.length; i++) {
      if (data.lats[i] < s || data.lats[i] > n || data.lons[i] < w || data.lons[i] > e) continue;
      const k = `${z}/${Math.floor(data.x[i] * scale)}/${Math.floor(data.y[i] * scale)}`;
      const cell = cells.get(k);
      if (!cell) cells.set(k, { list: [i], lat: data.lats[i], lon: data.lons[i] });
      else { cell.list.push(i); cell.lat += data.lats[i]; cell.lon += data.lons[i]; }
    }
    for (const [k, m] of showing) if (!cells.has(k) || cells.get(k).list.length !== m.count) { m.remove(); showing.delete(k); }
    for (const [k, { list, lat, lon }] of cells) {
      if (showing.has(k)) continue;
      const count = list.length;
      const label = count > 1 ? `${photosText(count)} here` : 'Photo';
      const m = L.marker([lat / count, lon / count], {
        title: label, alt: label, riseOnHover: true,
        icon: L.divIcon({ className: 'map-pin', iconSize: [54, 54], html: `<img src="${API.thumb(data.ids[list[count >> 1]])}" alt="" />${count > 1 ? `<b>${count > 999 ? `${Math.floor(count / 1000)}k` : count}</b>` : ''}` }),
      });
      m.count = count;
      m.on('click', () => open(list));
      m.addTo(markers);
      showing.set(k, m);
    }
    markFocus();
  }

  /** Open a cell: zoom in while that separates its photos, otherwise show them. */
  function open(list) {
    if (list.length === 1) { openFocus(list[0]); return; }
    const lats = list.map((i) => data.lats[i]);
    const lons = list.map((i) => data.lons[i]);
    const box = L.latLngBounds([Math.min(...lats), Math.min(...lons)], [Math.max(...lats), Math.max(...lons)]);
    if (map.getZoom() < 16 && map.getBoundsZoom(box) > map.getZoom()) map.fitBounds(box, { padding: [90, 90], maxZoom: 17 });
    else if (map.getZoom() < 16 && box.getNorthEast().distanceTo(box.getSouthWest()) > 30) map.setView(box.getCenter(), map.getZoom() + 2);
    else openFocus(list[0]);
  }

  async function openFocus(i) {
    if (i < 0) return;
    if (focus < 0) before = { center: map.getCenter(), zoom: map.getZoom() };
    focus = i;
    const pane = $('.map-photo', root);
    pane.hidden = false;
    root.classList.add('focused');
    map.invalidateSize({ animate: false });
    const img = $('img', pane);
    img.src = API.thumb(data.ids[i], 'PREVIEW');
    map.setView([data.lats[i], data.lons[i]], Math.max(map.getZoom(), 13), { animate: !matchMedia('(prefers-reduced-motion: reduce)').matches });
    markFocus();
    const [p] = await API.photos([data.ids[i]]).catch(() => []);
    if (!p || focus !== i) return;
    $('strong', pane).textContent = p.city || COUNTRY_NAME(p.country_code) || p.file_name;
    $('.muted', pane).textContent = fmtDate(localDate(p));
    img.alt = `${p.city || 'Photo'}, ${fmtDay(localDate(p))}`;
  }
  let spot = null;
  function markFocus() {
    if (spot) { spot.remove(); spot = null; }
    if (focus >= 0) spot = L.circleMarker([data.lats[focus], data.lons[focus]], { radius: 11, color: '#fff', weight: 3, fillColor: cssColor('--accent-strong'), fillOpacity: 1, interactive: false }).addTo(map);
  }
  function step(d) { const i = focus + d; if (i >= 0 && i < data.ids.length) openFocus(i); }
  function leaveFocus(quiet) {
    if (focus < 0) return;
    focus = -1;
    $('.map-photo', root).hidden = true;
    root.classList.remove('focused');
    map.invalidateSize({ animate: false });
    if (quiet !== true && before) map.setView(before.center, before.zoom);
    draw();
  }

  return {
    show() {
      build();
      map.invalidateSize({ animate: false });
      if (dirty) load(); else draw();
    },
    hide() { seq++; if ($('#mapInfo') && $('#mapInfo').textContent === 'Loading…') dirty = true; },
    refresh() { dirty = true; if (App.view === 'map') load(); },
    scopeChanged() { dirty = true; },
    ids: () => (data ? data.ids : []),
    pins: () => showing.size,
  };
})();
