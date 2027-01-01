'use strict';

/*
 * Maps. On the map page photos are gathered into thumbnails per patch of screen, computed here
 * from two lists of coordinates, so only what is in view is ever drawn. Clicking a photo
 * opens it beside the map, which follows along while paging ("focus").
 */

const TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}';
const cssColor = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/**
 * Every map starts with the outlines that come with the app. Streets are pictures fetched from
 * Esri, which then knows the area shown and so, roughly, where photos were taken. That needs a
 * yes first: Streets.on is null until the user has answered.
 */
const Streets = (function () {
  const maps = new Map(); // Leaflet map -> its street layer, or null
  const FINEST = 6; // the outlines are too coarse to come closer than this
  let outlines = null;
  const on = () => Prefs.get('streets') === true;

  async function ground(map) {
    outlines = outlines || API.get('/api/outlines').catch(() => { outlines = null; return []; });
    const countries = await outlines;
    if (!maps.has(map)) return; // closed meanwhile
    const pane = map.createPane('ground');
    pane.style.zIndex = 150;
    const renderer = L.svg({ pane: 'ground', padding: 0.5 });
    const land = (rings, turn = 0) => L.polygon(turn ? rings.map((r) => r.map(([lat, lon]) => [lat, lon + turn])) : rings, { pane: 'ground', renderer, className: 'map-land', interactive: false, smoothFactor: 1.5 });
    // Every zoom places every point again. From far away, and on the copies of the world to the left
    // and right, a tenth of them looks the same.
    const rings = countries.flat();
    const rough = rings.map((r) => { let last = [99, 0]; return r.filter((p) => { const keep = Math.abs(p[0] - last[0]) + Math.abs(p[1] - last[1]) > 0.7; if (keep) last = p; return keep; }); }).filter((r) => r.length > 2);
    for (const turn of [-360, 360]) land(rough, turn).addTo(map);
    const far = land(rough);
    let near = null;
    const choose = () => {
      const close = map.getZoom() >= 4;
      if (close) { near = near || land(rings); near.addTo(map); far.remove(); } else { far.addTo(map); if (near) near.remove(); }
    };
    map.on('zoomend', choose);
    choose();
  }
  function paint(map) {
    const layer = maps.get(map);
    if (on() && !layer) maps.set(map, L.tileLayer(TILES, { maxZoom: 18, attribution: 'Tiles © Esri' }).addTo(map));
    if (!on() && layer) { layer.remove(); maps.set(map, null); }
    const question = $('.map-ask', map.getContainer());
    if (question) question.hidden = Prefs.get('streets') !== null;
  }
  function set(value) { Prefs.set('streets', value); for (const map of maps.keys()) paint(map); }
  const askFirst = () => {
    const d = dialog({ title: 'Show streets on maps?', cls: 'small',
      body: '<p>Street maps are pictures from Esri, loaded over the internet. Esri sees which area a map shows, so roughly where those photos were taken. Your photos are never sent.</p><p class="muted">Without streets, maps show countries only. You can change this in Settings.</p>',
      actions: [button('Countries only', { run: () => { set(false); d.close(); } }), button('Show streets', { cls: 'btn btn-primary', run: () => { set(true); d.close(); } })] });
  };
  return {
    set, on, ask: askFirst,
    /** How close to come at most: without streets there is nothing to see any closer. */
    zoom: (z) => (on() ? z : Math.min(z, FINEST)),
    add(map) {
      maps.set(map, null);
      map.on('unload', () => maps.delete(map));
      const question = button('Show streets…', { ic: 'map', cls: 'btn btn-small map-ask', run: askFirst });
      L.DomEvent.disableClickPropagation(question);
      map.getContainer().append(question);
      ground(map);
      paint(map);
    },
  };
})();

/** A Leaflet map with countries, and streets if the user agreed to them. */
function makeMap(host, options = {}) {
  const map = L.map(host, { worldCopyJump: true, preferCanvas: true, zoomControl: false, minZoom: 2, ...options }).setView([25, 10], 2);
  map.attributionControl.setPrefix(false);
  Streets.add(map);
  return map;
}

/*
 * The map has two sides over the same groups, which run in order of time in the strip below it.
 * Show follows them through time and place and never changes anything. Tag asks, group by group,
 * where and when the photos were taken (tag.js).
 */
const MapView = (function () {
  const CELL = 76;
  const CARD = 176; // width of one card in the strip, with its gap
  const LEVELS = [['all', 'Everything'], ['year', 'Years'], ['month', 'Months'], ['trip', 'Trips'], ['day', 'Days']];
  const DEEPER = { all: 'year', year: 'month', month: 'trip', trip: 'day' };
  const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  let root;
  let map = null;
  let markers = null;
  let routes = null;
  let strip = null;
  let dirty = true;
  let seq = 0;

  let mode = 'show'; // or 'tag'
  let by = 'trip';
  let needs = 'place'; // what Tag lists: 'place', 'date' or 'all'
  let trail = []; // groups looked into, outermost first: { title, ids, by }
  let place = null; // library, search and scope the trail belongs to
  let wanted = null; // a photo whose group should be opened after loading

  let data = null; // { ids, x, y, lats, lons, at } with x/y as web-mercator 0..1 and at: id -> index
  let dataKey = null;
  let facts = { total: 0, located: 0, noDate: 0 };
  let groups = [];
  let active = -1;
  let shown = []; // indexes into data of the photos on the map
  let allRoutes = null;
  let showing = new Map();
  let focus = null; // id of the photo open beside the map
  let before = null;
  let run = 0; // the showing that is playing, or 0
  let runs = 0;

  function build() {
    if (root) return;
    root = $('#view-map');
    root.innerHTML = `<div class="map-head"></div>
      <div class="map-mid"><div class="map-photo" hidden><img alt="" /><div class="map-photo-bar"><strong></strong><span class="muted"></span></div></div>
        <div class="map-stage"><div class="map-canvas"></div><div class="map-card" hidden></div><div class="map-zoom"></div></div>
        <aside class="tag-panel" aria-label="Where and when" hidden></aside></div>
      <div class="map-strip"><div class="strip-scroll" role="group" aria-label="Photos in order of time"><div class="strip-inner"></div></div></div>`;
    by = Prefs.get('mapBy');
    map = makeMap($('.map-canvas', root));
    routes = L.layerGroup();
    if (Prefs.get('mapRoutes')) routes.addTo(map);
    markers = L.layerGroup().addTo(map);
    $('.map-zoom', root).append(button('Zoom in', { ic: 'plus', cls: 'icon-btn', iconOnly: true, run: () => map.zoomIn() }), button('Zoom out', { ic: 'minus', cls: 'icon-btn', iconOnly: true, run: () => map.zoomOut() }),
      button('Show everything', { ic: 'globe', cls: 'icon-btn', iconOnly: true, run: () => fit(true) }));
    const bar = $('.map-photo-bar', root);
    bar.prepend(button('Back to map', { ic: 'close', cls: 'icon-btn', iconOnly: true, run: () => { stop(); leaveFocus(); } }));
    build.step = [button('Earlier photo', { ic: 'left', cls: 'icon-btn', iconOnly: true, run: () => step(-1) }), button('Later photo', { ic: 'right', cls: 'icon-btn', iconOnly: true, run: () => step(1) })];
    bar.append(el('span', 'spacer'), ...build.step, button('Open photo', { cls: 'btn btn-small', run: () => { stop(); Viewer.open(focus, stepping(), { onLeave: (id) => openFocus(id) }); } }));
    buildHead();
    buildStrip();
    map.on('moveend', draw);
    map.on('click', (e) => { if (mode === 'tag') ask(e.latlng, e.originalEvent); });
    drops($('.map-canvas', root));
    document.addEventListener('keydown', keys, true);
  }

  function keys(e) {
    if (App.view !== 'map' || Viewer.isOpen() || e.target.closest('input, textarea, dialog') || document.querySelector('dialog[open], .popup:popover-open')) return;
    if (e.key.toLowerCase() === 'z' && (e.ctrlKey || e.metaKey) && mode === 'tag') { e.preventDefault(); TagPanel.undo(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey || mode === 'tag') return;
    const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (e.key === 'Escape' && (run || focus !== null || active >= 0)) { e.stopPropagation(); if (run) stop(); else if (focus !== null) leaveFocus(); else select(-1); }
    if (d && focus !== null && !run) { e.preventDefault(); step(d); } else if (d && groups.length && !e.target.closest('.map-canvas')) { e.preventDefault(); stop(); leaveFocus(true); select(Math.max(0, Math.min(groups.length - 1, active < 0 ? (d > 0 ? 0 : groups.length - 1) : active + d)), { focusCard: !!e.target.closest('.map-strip') }); }
  }

  /* ----------------------------------- head ------------------------------------ */

  function buildHead() {
    const head = $('.map-head', root);
    build.mode = segmented([['show', 'Show'], ['tag', 'Tag']], mode, (v) => App.go(`map/${v}`), 'What the map is for');
    build.mode.classList.add('map-mode');
    build.level = segmented(LEVELS, by, (v) => level(v), 'Group photos by');
    build.level.id = 'mapLevel';
    build.trail = el('nav', 'map-trail');
    build.trail.setAttribute('aria-label', 'Looking inside');
    build.info = el('span', 'muted map-info');
    build.info.id = 'mapInfo';
    build.info.setAttribute('role', 'status');
    build.open = button('', { ic: 'pin', cls: 'btn btn-small', title: 'Show or leave out photos without a place', run: () => { Prefs.set('mapUntagged', !Prefs.get('mapUntagged')); reload(); } });
    build.needs = segmented([['place', 'No place'], ['date', 'No real date'], ['all', 'Everything']], needs, (v) => { needs = v; active = -1; reload(); }, 'Which groups');
    build.undo = button('Undo', { ic: 'refresh', cls: 'btn btn-small', title: 'Undo the last change (Ctrl+Z)', run: () => TagPanel.undo() });
    const more = button('More', { ic: 'more', cls: 'icon-btn', iconOnly: true, run: () => menu(more, [
      { label: Prefs.get('mapRoutes') ? 'Hide routes' : 'Show routes', ic: 'route', run: () => { Prefs.set('mapRoutes', !Prefs.get('mapRoutes')); if (Prefs.get('mapRoutes')) { routes.addTo(map); drawRoutes(); } else routes.remove(); } },
      { label: 'Select the photos in this area', ic: 'check', disabled: !shown.length, run: () => { const b = map.getBounds(); Selection.set(shown.filter((i) => b.contains([data.lats[i], data.lons[i]])).map((i) => data.ids[i])); } },
      { label: 'Streets on maps…', ic: 'map', run: () => Streets.ask() },
    ]) });
    build.more = more;
    head.append(build.mode, build.level, build.trail, el('span', 'spacer'), build.info, build.open, build.needs, build.undo, more);
  }

  function paintHead() {
    const tag = mode === 'tag';
    build.mode.set(mode);
    build.level.set(by);
    build.level.hidden = tag && needs === 'date'; // those go by folder
    build.open.hidden = tag || !facts.total || facts.located === facts.total;
    build.open.setAttribute('aria-pressed', String(Prefs.get('mapUntagged')));
    $('span', build.open).textContent = `Include ${num(facts.total - facts.located)} without a place`;
    build.needs.hidden = !tag || !!App.scope;
    build.needs.set(needs);
    build.undo.hidden = !tag || !TagPanel.canUndo;
    build.more.hidden = tag;
    build.trail.hidden = !trail.length;
    build.trail.replaceChildren();
    if (trail.length) build.trail.append(button(trail.length > 1 ? 'All' : 'All groups', { cls: 'link', run: () => climb(0) }), ...trail.flatMap((t, i) => [el('span', 'muted', '›'), i < trail.length - 1 ? button(t.title, { cls: 'link', run: () => climb(i + 1) }) : el('strong', '', esc(t.title))]));
    const open = facts.total - facts.located;
    build.info.textContent = !facts.total ? '' : tag ? (needs === 'date' ? `${photosText(facts.noDate)} without a real date` : `${num(open)} of ${photosText(facts.total)} without a place`) : `${photosText(facts.located)} on the map${build.km ? `, ${num(build.km)} km of routes` : ''}`;
  }

  /** Another distance, for the same photos. */
  function level(v) {
    const g = groups[active];
    wanted = g ? g.ids[0] : null;
    by = v;
    if (!App.scope) Prefs.set('mapBy', v);
    reload();
  }
  /** Look inside a group, one step closer. */
  function dig(g) {
    if (!DEEPER[by]) return;
    trail.push({ title: g.open ? (by === 'all' ? noPlace(g) : `${g.title}, no place yet`) : g.title, ids: g.ids, by });
    by = DEEPER[by];
    active = -1;
    wanted = mode === 'tag' ? g.ids[0] : null;
    reload(true);
  }
  function climb(n) {
    by = trail[n].by;
    wanted = trail[n].ids[0];
    trail = trail.slice(0, n);
    reload(true);
  }

  /* ---------------------------------- loading ---------------------------------- */

  /** Which photos the map is about: library, search, and the ones handed over. */
  const whose = () => JSON.stringify([API.project, Search.q, App.scope && App.scope.title, App.scope && App.scope.ids.length, App.scope && App.scope.ids[0]]);
  const filter = () => (trail.length ? { ids: trail.at(-1).ids } : App.scope ? { ids: App.scope.ids } : { q: Search.q });
  function reload(refit = false) { stop(); leaveFocus(true); if (refit) before = null; load(refit); }

  async function load(refit = false) {
    dirty = false;
    const mine = ++seq;
    const here = whose();
    if (here !== place) {
      const other = place && JSON.parse(place)[0] !== API.project;
      place = here;
      trail = [];
      active = -1;
      refit = true;
      dataKey = null;
      if (other) TagPanel.forget();
      by = App.scope ? 'all' : Prefs.get('mapBy');
      if (mode === 'tag' && App.scope) needs = 'all'; else if (needs === 'all') needs = 'place';
    }
    const what = filter();
    // While tagging, all photos stay on the map: a new group is often where an old one was.
    const on = mode === 'tag' ? { q: '' } : what;
    const key = JSON.stringify([API.project, mode === 'tag', trail.map((t) => [t.title, t.ids.length]), here]);
    build.info.textContent = 'Loading…';
    let geo;
    let r;
    try {
      [geo, r] = await Promise.all([key === dataKey ? data : API.post('/api/geo/index', on),
        API.post('/api/map/groups', { ...what, by, apart: mode === 'show', need: mode === 'tag' && needs === 'date' ? 'date' : undefined })]);
    } catch (e) { dirty = true; toast(e.message, true); return; }
    if (mine !== seq) return;
    const old = groups[active];
    if (geo !== data) { data = prepare(geo); shown = []; allRoutes = null; build.km = 0; } // `shown` counts in the old list
    dataKey = key;
    facts = r;
    groups = r.groups;
    if (mode === 'show' && !Prefs.get('mapUntagged')) groups = groups.filter((g) => !g.open);
    if (mode === 'tag' && needs === 'place') groups = groups.filter((g) => g.noPlace.length);
    active = pickActive(old);
    wanted = null;
    const none = $('.empty.whole', root);
    if (none) none.remove();
    if (!facts.total) { const e = emptyState({ ic: 'map', title: Search.q ? 'No photos match this search' : 'No photos yet', text: Search.q ? 'Remove a word from the search box, or start again.' : 'Add some photos first.' }); e.classList.add('whole'); root.append(e); }
    map.invalidateSize();
    paintHead();
    paintStrip();
    place_(refit);
    if (active >= 0) reveal(active);
  }
  function prepare(geo) {
    const n = geo.ids.length;
    const d = { ...geo, x: new Float64Array(n), y: new Float64Array(n), at: new Map(geo.ids.map((id, i) => [id, i])) };
    for (let i = 0; i < n; i++) {
      const s = Math.sin((Math.max(-85, Math.min(85, geo.lats[i])) * Math.PI) / 180);
      d.x[i] = geo.lons[i] / 360 + 0.5;
      d.y[i] = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
    }
    return d;
  }
  /** Which group is open after loading: the one asked for, the same one, or in Tag the next in line. */
  function pickActive(old) {
    if (!groups.length) return -1;
    if (wanted !== null) { const i = groups.findIndex((g) => g.ids.includes(wanted)); if (i >= 0) return i; }
    if (old) {
      const i = groups.findIndex((g) => g.id === old.id);
      if (i >= 0) return i;
      const first = old.ids[0];
      const same = groups.findIndex((g) => g.ids.includes(first));
      if (same >= 0) return same;
    }
    if (mode === 'show') return -1;
    // The freshest memories first, then back through time. Without dates: the largest folder first.
    if (needs === 'date') return Math.min(Math.max(active, 0), groups.length - 1);
    return active < 0 ? groups.length - 1 : Math.max(0, Math.min(active - 1, groups.length - 1));
  }

  /** Draw what belongs to the open group: its photos on the map and the card or panel. */
  function place_(refit) {
    const g = groups[active];
    const all = mode === 'tag' || !g || g.open;
    shown = all ? data.ids.map((_, i) => i) : g.ids.map((id) => data.at.get(id)).filter((i) => i !== undefined);
    paintCard();
    paintPanel();
    if (refit || (g && !g.open && mode === 'show')) fit(!refit);
    else if (mode === 'tag' && g) toGroup(g);
    draw();
    drawRoutes();
  }
  /** In Tag, come closer to a group that has places; otherwise the map stays where it is. */
  function toGroup(g) {
    const at = g.ids.map((id) => data.at.get(id)).filter((i) => i !== undefined);
    if (at.length) fly(at, Streets.zoom(11));
  }

  function select(i, { focusCard = false, quiet = false } = {}) {
    const was = groups[active];
    active = i;
    paintActive();
    if (i >= 0) reveal(i, focusCard);
    place_(i < 0 && was && !was.open && !quiet);
    paintHead();
  }

  /* ----------------------------------- strip ----------------------------------- */

  const noPlace = () => 'No place yet';
  function cardText(g) {
    if (g.open) return [noPlace(g), by === 'all' ? photosText(g.count) : `${num(g.count)} from ${g.title}`];
    if (by === 'all' && g.mixed) return ['With a place', photosText(g.count)];
    const lack = mode === 'tag' && g.noPlace.length && g.noPlace.length < g.count ? `, ${num(g.noPlace.length)} without a place` : '';
    return [g.title, `${photosText(g.count)}${lack}`];
  }
  const cards = new Map(); // index -> element, only those in view
  function buildStrip() {
    strip = $('.strip-scroll', root);
    build.play = button('Play', { ic: 'play', cls: 'strip-play', title: 'Go through them in order of time', run: () => (run ? stop() : play()) });
    $('.map-strip', root).prepend(build.play);
    strip.addEventListener('scroll', drawStrip);
    strip.addEventListener('wheel', (e) => { if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return; e.preventDefault(); strip.scrollLeft += e.deltaY; }, { passive: false });
    new ResizeObserver(() => { if (!root.hidden) { drawStrip(); map.invalidateSize({ animate: false }); } }).observe(strip);
  }
  function paintStrip() {
    for (const c of cards.values()) c.remove();
    cards.clear();
    $('.map-strip', root).hidden = !groups.length || (mode === 'tag' && groups.length < 2);
    build.play.hidden = mode === 'tag';
    $('.strip-inner', strip).style.width = `${groups.length * CARD}px`;
    drawStrip();
  }
  function drawStrip() {
    const a = Math.max(0, Math.floor(strip.scrollLeft / CARD) - 2);
    const b = Math.min(groups.length - 1, Math.ceil((strip.scrollLeft + strip.clientWidth) / CARD) + 2);
    for (const [i, c] of cards) if ((i < a || i > b) && !c.contains(document.activeElement)) { c.remove(); cards.delete(i); }
    for (let i = a; i <= b; i++) if (!cards.has(i)) { const c = stripCard(groups[i], i); cards.set(i, c); $('.strip-inner', strip).append(c); }
  }
  function stripCard(g, i) {
    const [title, sub] = cardText(g);
    const c = el('div', `strip-card${g.open ? ' open' : ''}`);
    c.style.left = `${i * CARD}px`;
    const year = g.start.slice(0, 4);
    if (by !== 'all' && by !== 'year' && !(mode === 'tag' && needs === 'date') && (!i || groups[i - 1].start.slice(0, 4) !== year)) c.append(el('em', '', year));
    const b = button(title, { cls: 'strip-btn', title: `${title}. ${sub}`, run: () => pressed(i) });
    b.dataset.group = g.id;
    b.setAttribute('aria-pressed', String(i === active));
    b.prepend(picture(API.thumb(g.cover)));
    $('img', b).draggable = false;
    if (g.open || (mode === 'tag' && g.noPlace.length)) b.append(el('i', '', icon('pin')));
    b.append(el('small', '', esc(sub)));
    b.addEventListener('dblclick', () => dig(g));
    if (mode === 'tag') {
      b.draggable = true;
      b.addEventListener('dragstart', (e) => TagPanel.startDrag(e, g.noPlace.length ? g.noPlace : g.ids));
      b.addEventListener('dragend', TagPanel.endDrag);
    }
    c.append(b);
    return c;
  }
  function paintActive() { for (const [i, c] of cards) $('.strip-btn', c).setAttribute('aria-pressed', String(i === active)); }
  function reveal(i, focusCard = false) {
    const x = i * CARD;
    if (x < strip.scrollLeft + 20 || x + CARD > strip.scrollLeft + strip.clientWidth - 20) strip.scrollTo({ left: x - strip.clientWidth / 2 + CARD / 2, behavior: still() || Math.abs(x - strip.scrollLeft) > 3000 ? 'instant' : 'smooth' });
    if (focusCard) { drawStrip(); setTimeout(() => { drawStrip(); const c = cards.get(i); if (c) $('.strip-btn', c).focus({ preventScroll: true }); }, still() ? 0 : 60); }
  }
  function pressed(i) {
    if (run) { play(i); return; }
    leaveFocus(true);
    if (mode === 'show' && i === active) select(-1); else select(i);
  }

  /* ------------------------------ the open group ------------------------------- */

  function paintCard() {
    const host = $('.map-card', root);
    const g = groups[active];
    const lost = mode === 'show' && !g && !trail.length && facts.total > 0 && !facts.located;
    host.hidden = mode !== 'show' || (!g && !lost);
    host.replaceChildren();
    if (host.hidden) return;
    if (lost) {
      host.append(el('h2', '', 'No place is known yet'), el('p', 'muted', 'Go through your photos by time below, or say where they were and watch the map fill up.'), button('Say where they were', { ic: 'pin', cls: 'btn btn-primary', run: () => App.go('map/tag') }));
      return;
    }
    const where = g.open ? '' : [...g.cities, ...(g.cities.length < 3 ? g.countries.map(COUNTRY_NAME) : [])].filter((x, i, all) => all.indexOf(x) === i && !g.title.startsWith(x)).join(', ');
    const sub = g.open ? (by === 'all' ? `${photosText(g.count)}, ${g.dateLabel}` : `${photosText(g.count)} from ${g.title}`) : [g.dateLabel === g.title ? '' : g.dateLabel, photosText(g.count), where].filter(Boolean).join(', ');
    host.append(el('div', 'map-card-head', `<h2>${esc(g.open || (by === 'all' && g.mixed) ? cardText(g)[0] : g.title)}</h2>`), el('p', 'muted', `${g.countries.slice(0, 4).map(COUNTRY_FLAG).join('')}${esc(sub)}`));
    $('.map-card-head', host).append(button('Show all groups', { ic: 'close', cls: 'icon-btn', iconOnly: true, run: () => { stop(); leaveFocus(true); select(-1); } }));
    const some = el('div', 'map-card-photos');
    some.append(...spread(g.ids, 6).map((id) => { const b = button('Open photo', { cls: 'shot', iconOnly: true, run: () => { stop(); Viewer.open(id, g.ids); } }); b.dataset.photo = id; b.append(picture(API.thumb(id))); return b; }));
    const row = el('div', 'row');
    if (DEEPER[by] && g.count > 1) row.append(button(`Look inside`, { ic: 'search', cls: 'btn btn-small', title: `See its ${LEVELS.find(([l]) => l === DEEPER[by])[1].toLowerCase()}`, run: () => dig(g) }));
    row.append(button(g.open ? 'Say where this was' : 'Correct this', { ic: g.open ? 'pin' : 'edit', cls: `btn btn-small${g.open ? ' btn-primary' : ''}`, run: () => { wanted = g.ids[0]; needs = g.open ? 'place' : 'all'; App.go('map/tag'); } }));
    host.append(some, row);
  }
  const spread = (list, n) => (list.length <= n ? list : Array.from({ length: n }, (_, i) => list[Math.floor((i * list.length) / n)]));

  function paintPanel() {
    const host = $('.tag-panel', root);
    host.hidden = mode !== 'tag';
    root.classList.toggle('tagging', mode === 'tag');
    if (host.hidden) return;
    const n = groups.length;
    TagPanel.show(host, groups[active] || null, {
      needs, by, index: active, count: n, located: (id) => data.at.has(id),
      previous: () => select((active - 1 + n) % n), next: () => select((active + 1) % n),
      back: App.scope ? () => history.back() : null,
    });
  }

  /* ------------------------------------ map ------------------------------------ */

  function bounds(list) {
    let [a, b, c, d] = [90, 180, -90, -180];
    for (const i of list) { a = Math.min(a, data.lats[i]); c = Math.max(c, data.lats[i]); b = Math.min(b, data.lons[i]); d = Math.max(d, data.lons[i]); }
    return [[a, b], [c, d]];
  }
  function fly(list, maxZoom = Streets.zoom(14), smooth = true) {
    if (!list.length) return;
    const card = $('.map-card', root);
    const options = { paddingTopLeft: [card.hidden ? 60 : Math.min(330, map.getSize().x / 3), 60], paddingBottomRight: [60, 60], maxZoom };
    if (smooth && !still()) map.flyToBounds(bounds(list), { ...options, duration: 0.9 }); else map.fitBounds(bounds(list), { ...options, animate: false });
  }
  function fit(smooth) { fly(shown, undefined, smooth); }

  /** Put the photos in view into a grid fixed to the ground, one thumbnail for each cell. */
  function draw() {
    if (!data || App.view !== 'map') return;
    const z = Math.round(map.getZoom());
    const scale = 256 * 2 ** z / CELL;
    const b = map.getBounds().pad(0.15);
    const [w, e, s, n] = [b.getWest(), b.getEast(), b.getSouth(), b.getNorth()];
    const cells = new Map();
    for (const i of shown) {
      if (data.lats[i] < s || data.lats[i] > n || data.lons[i] < w || data.lons[i] > e) continue;
      const k = `${z}/${Math.floor(data.x[i] * scale)}/${Math.floor(data.y[i] * scale)}`;
      const cell = cells.get(k);
      if (!cell) cells.set(k, { list: [i], lat: data.lats[i], lon: data.lons[i] });
      else { cell.list.push(i); cell.lat += data.lats[i]; cell.lon += data.lons[i]; }
    }
    const same = (m, list) => m.list.length === list.length && m.list[0] === list[0] && m.from === data;
    for (const [k, m] of showing) if (!cells.has(k) || !same(m, cells.get(k).list)) { m.remove(); showing.delete(k); }
    for (const [k, { list, lat, lon }] of cells) {
      if (showing.has(k)) continue;
      const count = list.length;
      const label = count > 1 ? `${photosText(count)} here` : 'Photo';
      const m = L.marker([lat / count, lon / count], {
        title: label, alt: label, riseOnHover: true,
        icon: L.divIcon({ className: 'map-pin', iconSize: [54, 54], html: `<img src="${API.thumb(data.ids[list[count >> 1]])}" alt="" />${count > 1 ? `<b>${count > 999 ? `${Math.floor(count / 1000)}k` : count}</b>` : ''}` }),
      });
      m.list = list;
      m.from = data;
      m.on('click', (ev) => { if (mode === 'tag') ask(L.latLng(data.lats[list[count >> 1]], data.lons[list[count >> 1]]), ev.originalEvent, count); else open(list); });
      m.addTo(markers);
      showing.set(k, m);
    }
    markFocus();
  }

  async function drawRoutes() {
    routes.clearLayers();
    if (mode !== 'show' || !map.hasLayer(routes)) return;
    const g = groups[active];
    const mine = seq;
    const now = active;
    const some = g && !g.open;
    let r = some ? null : allRoutes;
    if (!r) { try { r = await API.post('/api/routes', some ? { ids: g.ids } : filter()); } catch (_) { return; } }
    if (!some) allRoutes = r;
    if (mine !== seq || now !== active || mode !== 'show') return;
    routes.clearLayers();
    for (const t of r.tracks) L.polyline(t.line, { color: cssColor('--accent-strong'), weight: 2.5, opacity: 0.75, interactive: false }).addTo(routes);
    if (build.km !== r.stats.totalKm && !some) { build.km = r.stats.totalKm; paintHead(); }
  }

  /** Open a cell: zoom in while that separates its photos, otherwise show them. */
  function open(list) {
    stop();
    if (list.length === 1) { openFocus(data.ids[list[0]]); return; }
    const box = L.latLngBounds(bounds(list));
    if (map.getZoom() < 16 && map.getBoundsZoom(box) > map.getZoom()) map.fitBounds(box, { padding: [90, 90], maxZoom: 17 });
    else if (map.getZoom() < 16 && box.getNorthEast().distanceTo(box.getSouthWest()) > 30) map.setView(box.getCenter(), map.getZoom() + 2);
    else openFocus(data.ids[list[0]]);
  }

  /* ----------------------------- saying where: the map --------------------------- */

  let spot = null;
  /** What a point on the map may mean. `here`: how many photos are there already, if one of them was clicked. */
  const ask = attempt(async (at, e, here = 0, ids = TagPanel.targets()) => {
    if (!ids.length) return;
    const mine = seq;
    const point = at.wrap();
    const z = map.getZoom();
    const km = (156543 * Math.cos((point.lat * Math.PI) / 180)) / 2 ** z / 1000; // one pixel
    const r = await API.get(`/api/places/near${API.qs({ lat: point.lat, lon: point.lng, reach: Math.round(Math.max(30, km * 60)) })}`);
    if (mine !== seq || mode !== 'tag') return;
    if (spot) spot.remove();
    spot = L.circleMarker(at, { radius: 9, color: '#fff', weight: 3, fillColor: cssColor('--accent-strong'), fillOpacity: 1, interactive: false }).addTo(map);
    const mark = spot;
    const to = (p) => () => TagPanel.setPlace(p, ids);
    const exact = { label: here ? `The same place as the ${here === 1 ? 'photo' : photosText(here)} here` : 'Exactly this spot', ic: 'pin', note: r.here.exact && !r.here.city && !r.here.code ? '' : r.here.label, run: to(r.here) };
    const near = !!here || km < 0.2; // otherwise a click is less precise than it looks
    const items = [near && exact, ...r.cities.filter((c) => !(near && c.label === r.here.label)).map((c) => ({ label: c.label, ic: 'pin', note: c.km ? `${num(c.km)} km from there` : '', run: to(c) })),
      r.country && { label: `Somewhere in ${r.country.label}`, ic: 'globe', run: to(r.country) }, !near && !r.cities.length && exact, '-', { label: 'Type a place instead…', ic: 'search', run: () => TagPanel.focus() }];
    const dot = el('span', 'menu-point');
    dot.style.left = `${e.clientX}px`;
    dot.style.top = `${e.clientY}px`;
    document.body.append(dot);
    menu(dot, items, { align: 'start', onClose: () => { dot.remove(); mark.remove(); if (spot === mark) spot = null; } });
    const list = dot._popup && $('.menu', dot._popup);
    if (list) { list.prepend(el('p', 'menu-title', `Put ${photosText(ids.length)} in…`)); dot._popup.place(); }
  });

  function drops(host) {
    host.addEventListener('dragover', (e) => { if (!TagPanel.dragged) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; host.classList.add('dropping'); });
    host.addEventListener('dragleave', (e) => { if (!host.contains(e.relatedTarget)) host.classList.remove('dropping'); });
    host.addEventListener('drop', (e) => {
      const ids = TagPanel.dragged;
      host.classList.remove('dropping');
      if (!ids) return;
      e.preventDefault();
      TagPanel.endDrag();
      ask(map.mouseEventToLatLng(e), e, 0, ids);
    });
  }

  /* ---------------------------- one photo beside the map ------------------------- */

  /** The photos that Earlier and Later go through. */
  const stepping = () => { const g = groups[active]; return g ? g.ids : data.ids; };

  /** Show one photo in the pane. With `tour` the map only follows if the photo is out of sight. */
  async function openFocus(id, { tour = null } = {}) {
    if (id === undefined || id === null) return;
    const first = focus === null;
    if (first) before = { center: map.getCenter(), zoom: map.getZoom() };
    focus = id;
    const pane = $('.map-photo', root);
    pane.hidden = false;
    root.classList.add('focused');
    if (first) map.invalidateSize({ animate: false });
    for (const b of build.step) b.hidden = !!tour;
    const img = $('img', pane);
    const next = new Image();
    next.src = API.thumb(id, 'PREVIEW');
    if (tour) await next.decode().catch(() => {});
    if (focus !== id) return;
    img.src = next.src;
    const i = data.at.get(id);
    if (i !== undefined) {
      const at = [data.lats[i], data.lons[i]];
      if (!tour) map.setView(at, Math.max(map.getZoom(), Streets.zoom(13)), { animate: !still() });
      else if (!map.getBounds().pad(-0.1).contains(at)) map.panTo(at, { animate: !still() });
    }
    markFocus();
    const [p] = await API.photos([id]).catch(() => []);
    if (!p || focus !== id) return;
    const named = p.city || COUNTRY_NAME(p.country_code);
    $('strong', pane).textContent = tour || named || 'No place yet';
    $('.muted', pane).textContent = [tour && !tour.startsWith(named) ? named : '', dateText(p)].filter(Boolean).join(', ');
    img.alt = `${named || 'Photo'}, ${dateText(p)}`;
  }
  let here = null;
  function markFocus() {
    if (here) { here.remove(); here = null; }
    const i = focus === null ? undefined : data.at.get(focus);
    if (i !== undefined) here = L.circleMarker([data.lats[i], data.lons[i]], { radius: 11, color: '#fff', weight: 3, fillColor: cssColor('--accent-strong'), fillOpacity: 1, interactive: false }).addTo(map);
  }
  function step(d) { const list = stepping(); const i = list.indexOf(focus) + d; if (i >= 0 && i < list.length) openFocus(list[i]); }
  function leaveFocus(quiet) {
    if (focus === null) return;
    focus = null;
    $('.map-photo', root).hidden = true;
    root.classList.remove('focused');
    map.invalidateSize({ animate: false });
    if (quiet !== true && before) map.setView(before.center, before.zoom, { animate: false });
    draw();
  }

  /* ------------------------------------ play ----------------------------------- */

  const EACH = { all: 40, year: 10, month: 7, trip: 6, day: 4 }; // photos shown of a group
  /** Go through the groups in order of time, from `from` or the open one. */
  async function play(from = Math.max(0, active)) {
    if (!groups.length) return;
    const mine = run = ++runs;
    const on = () => run === mine && App.view === 'map';
    paintPlay();
    for (let gi = from; gi < groups.length && on(); gi++) {
      const g = groups[gi];
      select(gi, { quiet: true });
      const title = g.open ? (by === 'all' ? noPlace(g) : `${noPlace(g)}: ${g.title}`) : g.title;
      for (const [k, id] of spread(g.ids, EACH[by]).entries()) {
        await openFocus(id, { tour: title });
        if (!on()) return;
        if (!k && !g.open) fit(true); // the pane has made the map smaller
        await wait(Prefs.get('seconds') * 1000);
        if (!on()) return;
      }
    }
    if (on()) { stop(); leaveFocus(true); select(-1); }
  }
  function stop() {
    if (!run) return;
    run = 0;
    for (const b of build.step) b.hidden = false;
    paintPlay();
  }
  function paintPlay() {
    build.play.innerHTML = `${icon(run ? 'pause' : 'play')}<span>${run ? 'Pause' : 'Play'}</span>`;
    root.classList.toggle('playing', !!run);
  }

  return {
    show(side) {
      build();
      const next = side === 'tag' || side === 'show' ? side : !App.scope && App.stats && App.stats.total && !App.stats.geotagged ? 'tag' : 'show';
      if (next !== mode) { stop(); leaveFocus(true); const g = groups[active]; if (wanted === null && g) wanted = g.ids[0]; if (next === 'show') wanted = null; mode = next; active = -1; dirty = true; paintHead(); }
      map.invalidateSize({ animate: false });
      if (dirty || whose() !== place) load(); else draw();
    },
    hide() { seq++; if (run) { stop(); leaveFocus(true); } if (build.info && build.info.textContent === 'Loading…') dirty = true; },
    refresh() { dirty = true; dataKey = null; if (App.view === 'map') load(); },
    scopeChanged() { dirty = true; },
    ids: () => (!data ? [] : mode === 'tag' ? TagPanel.pool() : groups[active] ? groups[active].ids : data.ids),
    pins: () => showing.size,
    get state() { return { mode, by, needs, active, playing: !!run, groups: groups.map((g) => ({ title: g.title, count: g.count, open: !!g.open, noPlace: g.noPlace.length, noDate: g.noDate.length })), trail: trail.map((t) => t.title), ready: !dirty && build.info.textContent !== 'Loading…' }; },
  };
})();
