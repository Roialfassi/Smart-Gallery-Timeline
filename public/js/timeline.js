'use strict';

/* The timeline: every photo, grouped by days, events, months or years. */

const ZOOMS = [[0, 'Days'], [8, 'Events'], [16, 'Months'], [20, 'Years']];

/** "12 photos, 340 km" below an event's name; "4 of 12 photos match" while searching. */
function eventFacts(g) {
  const bits = [g.photoCount < g.totalCount ? `${num(g.photoCount)} of ${photosText(g.totalCount)} match` : photosText(g.photoCount)];
  if (g.km >= 1) bits.push(`${num(Math.round(g.km))} km`);
  if (g.undated) bits.push('dated by their files');
  return bits.join(', ');
}
const flags = (list) => (list || []).slice(0, 4).map(COUNTRY_FLAG).join('');

/** Change a trip or event. `at` is { mode, step }; `then(card)` runs with the event as it is now. */
const EventEdits = {
  async rename(g, at, then) {
    const title = await ask({ title: 'Name this event', label: 'Name', value: g.custom ? g.title : '', confirm: 'Save name', note: `Leave it empty to go back to “${g.custom ? 'the automatic name' : g.title}”.`, optional: true });
    if (title === null) return;
    await API.post('/api/events/update', { photoId: g.coverPhotoId, title, ...at });
    then();
  },
  async merge(g, at, direction, then) {
    const { joinedAt } = await API.post('/api/events/merge', { photoId: g.coverPhotoId, direction, ...at });
    toast('Events merged', false, { label: 'Undo', run: attempt(async () => { await API.post('/api/events/split', { photoId: joinedAt, ...at }); then(); }) });
    then();
  },
  /**
   * What can be made of an event. While a search shows only part of it, each choice exists
   * twice, for the matching photos and for the whole event, and says how many that is.
   */
  uses(g, at) {
    const part = g.photoCount < g.totalCount;
    const item = (label, ic, fn, matching, n) => ({ label: part ? `${label} (${num(n)}${matching ? ' that match' : ' in the whole event'})` : label, ic, run: attempt(async () => fn(await eventScope(g, at, matching))) });
    const both = (label, ic, fn) => [part && item(label, ic, fn, true, g.photoCount), item(label, ic, fn, false, g.totalCount)];
    return [...both('Create story', 'story', Actions.makeStory), ...both('Create video', 'video', Actions.makeVideo), ...both('Add to album', 'album', (s) => Actions.addToAlbum(s.ids))].filter(Boolean);
  },
  menu(anchor, g, at, then, extra = []) {
    const run = (fn) => attempt(fn);
    menu(anchor, [
      { label: 'Rename…', ic: 'edit', run: run(() => EventEdits.rename(g, at, then)) },
      ...extra,
      at.calendar ? null : { label: 'Merge with earlier event', ic: 'merge', run: run(() => EventEdits.merge(g, at, 'previous', then)) },
      at.calendar ? null : { label: 'Merge with later event', ic: 'merge', run: run(() => EventEdits.merge(g, at, 'next', then)) },
      at.calendar ? null : { label: 'Undo splits and merges here', ic: 'refresh', run: run(async () => { await API.post('/api/events/reset', { photoId: g.coverPhotoId, ...at }); then(); }) },
      '-',
      ...EventEdits.uses(g, at),
      { label: 'Never show on Home', ic: 'hide', run: run(async () => { await API.post('/api/memories/hide', { kind: 'range', key: `${g.start.slice(0, 10)}/${g.end.slice(0, 10)}` }); Home.stale(); toast('These days won’t appear on Home'); }) },
    ]);
  },
};
/**
 * An event's photos, start to finish: all of them, or with `matching` only those that match
 * the search. `what` says which, in the words the dialogs use.
 */
async function eventScope(g, { mode, step }, matching = false) {
  const { ids } = await API.layout({ mode, step, group: g.id, order: 'oldest', q: matching ? Search.q : null });
  const part = ids.length < g.totalCount;
  return { ids, title: g.title, named: g.custom ? g.title : undefined, what: part ? `the ${photosText(ids.length)} in ${g.title} that match` : `all ${photosText(ids.length)} in ${g.title}` };
}
const eventAddress = (g, { mode, step }) => `event/${g.id}/${mode}/${step}`;

const Timeline = (function () {
  let root;
  let scroller;
  let grid;
  let cards;
  let ruler;
  let data = null;
  let loadedKey = null;
  let seq = 0;
  let saveTimer = 0;
  let returnTo = null; // where to be when coming back to this view
  const at = () => ({ mode: Prefs.get('mode'), step: data ? data.step : Prefs.get('step'), calendar: data && data.calendar });
  const active = () => (Prefs.get('display') === 'covers' ? cards : grid);
  const key = () => JSON.stringify([API.project, Search.q, Prefs.get('mode'), Prefs.get('step'), Prefs.get('order')]);

  function build() {
    if (root) return;
    root = $('#view-timeline');
    root.innerHTML = `<div class="toolbar"><button type="button" class="when" id="whenBtn" title="Jump to a date"><span></span>${icon('down')}</button><span class="when-event" id="whenEvent"></span><span class="spacer"></span></div>
      <div class="stage"><div class="scroller" id="timelineScroller" tabindex="-1"></div><div class="ruler" id="ruler"></div></div>`;
    scroller = $('#timelineScroller');
    const bar = $('.toolbar', root);
    build.zoom = segmented(ZOOMS, nearestZoom(), (v) => regroup({ step: Number(v) }), 'Group photos by');
    build.zoom.id = 'zoomControl';
    const display = segmented([['photos', 'All photos', 'timeline'], ['covers', 'One cover per group', 'album']], Prefs.get('display'), (v) => { const i = active().topIndex(); const from = active(); Prefs.set('display', v); swap(from, i); }, 'Show');
    const options = button('View options', { ic: 'settings', cls: 'icon-btn', iconOnly: true, run: () => viewOptions(options) });
    build.story = button('Create story', { ic: 'story', cls: 'btn btn-small', title: 'Create a story from the photos that match', run: () => Actions.makeStory({ ids: data.ids, title: Search.q, what: `the ${photosText(data.total)} that match your search` }) });
    build.story.hidden = true;
    bar.append(build.story, build.zoom, display, options);
    $('#whenBtn').addEventListener('click', jump);
    grid = new PhotoGrid(scroller, { onOpen: (id, ids) => Viewer.open(id, ids, { onLeave: reveal }), header, onScroll: scrolled });
    cards = new CardGrid(scroller, { render: cover, onScroll: scrolled });
    ruler = new TimeRuler($('#ruler'), { onSeek: (f) => { const v = active(); scroller.scrollTop = v.offset() + f * gridHeight() - 40; } });
    // Ctrl + wheel (or a pinch) changes the photo size around the pointer.
    scroller.addEventListener('wheel', (e) => {
      if (!e.ctrlKey || active() !== grid) return;
      e.preventDefault();
      resize(grid.rowHeight * (e.deltaY < 0 ? 1.12 : 1 / 1.12), e.clientY);
    }, { passive: false });
  }
  const gridHeight = () => (active() === grid ? grid.height || 1 : cards.canvas.offsetHeight || 1);
  function resize(h, y) { grid.setRowHeight(h, y); Prefs.set('rowHeight', grid.rowHeight); drawRuler(); }
  const nearestZoom = () => { const s = Prefs.get('step'); return s >= 20 ? 20 : s >= 12 ? 16 : s >= 4 ? 8 : 0; };

  function header(g) {
    const text = el('div', 'section-text');
    const title = button(g.title, { cls: 'section-title', title: 'Open', run: () => App.go(eventAddress(g, at())) });
    text.append(title, el('span', 'section-sub', `${flags(g.countries)}${esc([g.title !== g.dateLabel ? g.dateLabel : '', eventFacts(g)].filter(Boolean).join(', '))}`));
    const tools = el('div', 'section-tools');
    const more = button(`More for ${g.title}`, { ic: 'more', cls: 'icon-btn', iconOnly: true, run: () => EventEdits.menu(more, g, at(), () => { stale(); show(); }) });
    // These act on what is listed below the heading, and their names say how many that is.
    const shown = g.photoCount < g.totalCount ? `the ${num(g.photoCount)} that match` : `all ${num(g.photoCount)}`;
    if (g.photoCount > 1) tools.append(button(`Play ${shown}`, { ic: 'play', cls: 'icon-btn', iconOnly: true, run: attempt(async () => Actions.play(await eventScope(g, at(), true))) }));
    if (g.isGeo) tools.append(button(`Show ${shown} on the map`, { ic: 'map', cls: 'icon-btn', iconOnly: true, run: attempt(async () => Actions.showOnMap(await eventScope(g, at(), true))) }));
    tools.append(more);
    return [text, tools];
  }

  function cover(g) {
    const a = el('a', 'cover');
    a.href = `#${eventAddress(g, at())}`;
    a.dataset.group = g.id;
    a.append(picture(API.thumb(g.coverPhotoId, 'PREVIEW')),
      el('span', 'cover-title', esc(g.title)),
      el('span', 'cover-sub', `${flags(g.countries)}${esc([g.title !== g.dateLabel ? g.dateLabel : '', eventFacts(g)].filter(Boolean).join(', '))}`));
    return a;
  }

  /* ---------------------------------- loading --------------------------------- */

  async function load() {
    const mine = ++seq;
    const wanted = key();
    const busy = setTimeout(() => root.classList.add('loading'), 150);
    let d;
    try { d = await API.layout({ q: Search.q, mode: Prefs.get('mode'), step: Prefs.get('step'), order: Prefs.get('order') }); }
    catch (e) { if (mine === seq) toast(e.message, true); return; }
    finally { clearTimeout(busy); if (mine === seq) root.classList.remove('loading'); }
    if (mine !== seq) return;
    // The same search again (after a scan or a new grouping): stay at the same photo.
    const same = data && JSON.parse(wanted)[1] === data.q && JSON.parse(wanted)[0] === data.project;
    const anchor = returnTo || (same ? topAnchor() : null);
    returnTo = null;
    d.q = Search.q;
    d.project = API.project;
    data = d;
    loadedKey = wanted;
    draw(anchor);
  }
  function topAnchor() {
    if (!data || !data.ids.length) return null;
    if (active() === grid) return grid.anchor();
    if (scroller.scrollTop < 40) return null;
    return { id: data.ids[firstOf(cards.topIndex())] };
  }
  const firstOf = (group) => { let n = 0; for (let i = 0; i < group; i++) n += data.groups[i].photoCount; return n; };

  function draw(anchor) {
    const covers = Prefs.get('display') === 'covers';
    const old = $('.empty', scroller);
    if (old) old.remove();
    grid.canvas.hidden = covers || !data.total;
    cards.canvas.hidden = !covers || !data.total;
    build.story.hidden = !Search.q || !data.total;
    $('#ruler').hidden = !data.total;
    $('.toolbar', root).classList.toggle('bare', !data.total);
    const sections = data.groups.map((g) => ({ ...g, count: g.photoCount }));
    grid.setData({ ids: data.ids, shapes: data.shapes, favorites: data.favorites, sections }, { anchor: covers ? null : anchor });
    cards.setItems(covers ? data.groups : []);
    if (!anchor) scroller.scrollTop = 0;
    if (covers && anchor) { const i = data.ids.indexOf(anchor.id); if (i >= 0) cards.scrollToIndex(grid.data.sections.length ? groupAt(i) : 0); }
    if (!data.total) scroller.append(nothing());
    drawRuler();
    scrolled();
  }
  const groupAt = (index) => { let n = 0; return data.groups.findIndex((g) => { n += g.photoCount; return index < n; }); };

  function nothing() {
    if (Search.q) return emptyState({ ic: 'search', title: 'No photos match this search', text: 'Remove a word from the search box, or start again.', actions: [Search.visual && Search.visual.state === 'ok' && button(`Look for photos that show “${Search.visual.words}”`, { ic: 'image', cls: 'btn btn-primary', run: () => Search.look(Search.q) }), button('Show all photos', { run: () => attempt(Search.apply)('') })].filter(Boolean) });
    if (App.busy()) return emptyState({ ic: 'image', title: 'Your photos are on their way', text: 'The first ones appear here in a moment.' });
    if (App.project.linked) return emptyState({ ic: 'folder', title: 'No photos in this folder yet', text: `Put photos into ${App.project.baseDir}, then look for changes.`, actions: [button('Look for changes', { cls: 'btn btn-primary', run: () => App.runScan(() => API.rescan()) })] });
    return emptyState({ ic: 'image', title: 'This library is empty', text: 'Add a folder of photos. They are copied here and your originals stay where they are.', actions: [button('Add photos', { ic: 'plus', cls: 'btn btn-primary', run: () => Projects.importDialog() })] });
  }

  /** Switch between photos and covers, keeping the place. */
  function swap(from, index) {
    const id = from === grid ? data.ids[index] : data.ids[firstOf(Math.max(0, index))];
    draw(scroller.scrollTop > 60 && id ? { id } : null);
  }

  /** Change the grouping; the photo at the top of the screen stays there. */
  function regroup(change) {
    for (const [k, v] of Object.entries(change)) Prefs.set(k, v);
    build.zoom.set(nearestZoom());
    load();
  }

  /* ------------------------------ where am I ------------------------------ */

  function scrolled() {
    if (!data || !data.total || root.hidden) return;
    const covers = active() === cards;
    const top = active().topIndex();
    const g = covers ? data.groups[top] : data.groups[grid.sectionOf(top)];
    if (!g) return;
    const day = covers ? (Prefs.get('order') === 'oldest' ? g.start : g.end).slice(0, 10) : grid.dayOf(top);
    if (scrolled.day !== day || scrolled.group !== g.id) {
      scrolled.day = day;
      scrolled.group = g.id;
      $('#whenBtn span').textContent = fmtMonth(day);
      $('#whenEvent').textContent = scroller.scrollTop > 40 && !data.calendar && !covers ? `${fmtDayLong(day)}${g.title !== g.dateLabel ? `, ${g.title}` : ''}` : '';
    }
    ruler.here((scroller.scrollTop - active().offset() + hereLine(scroller)) / gridHeight());
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { if (!Search.q && !root.hidden) Prefs.setProject('at', scroller.scrollTop > 60 ? { id: covers ? data.ids[firstOf(top)] : data.ids[top] } : null); }, 400);
  }

  /** Months in the order shown, with where each begins. */
  function months() {
    const out = [];
    let i = 0;
    data.groups.forEach((g, gi) => {
      for (const [day, n] of g.days) {
        const month = day.slice(0, 7);
        const last = out[out.length - 1];
        if (last && last.month === month) last.count += n; else out.push({ month, count: n, index: i, group: gi });
        i += n;
      }
    });
    return out;
  }
  function drawRuler() {
    if (!data.total) return;
    const covers = active() === cards;
    ruler.set(months().map((m) => ({ ...m, y: covers ? cards.yOf(m.group) : grid.yOf(m.index) })), gridHeight());
  }

  /** The date menu: years on the left, their months on the right. */
  function jump() {
    if (!data || !data.total) return;
    const all = new Map();
    for (const m of months()) { const old = all.get(m.month); if (old) old.count += m.count; else all.set(m.month, { ...m }); }
    const years = [...new Set([...all.keys()].map((m) => m.slice(0, 4)))].sort().reverse();
    const box = el('div', 'jump', '<div class="jump-years"></div><div class="jump-months"></div>');
    const p = popup($('#whenBtn'), box, { align: 'start' });
    if (!p) return;
    const showYear = (year) => {
      for (const b of $('.jump-years', box).children) b.setAttribute('aria-pressed', String(b.textContent === year));
      const host = $('.jump-months', box);
      host.innerHTML = '';
      for (let i = 1; i <= 12; i++) {
        const m = all.get(`${year}-${String(i).padStart(2, '0')}`);
        const b = button(fmtMonthOnly(`2024-${String(i).padStart(2, '0')}-01`), { cls: 'jump-month', title: m ? photosText(m.count) : 'No photos', run: () => { p.hidePopover(); goTo(m); } });
        b.disabled = !m;
        if (m) b.append(el('small', '', num(m.count)));
        host.append(b);
      }
    };
    $('.jump-years', box).append(...years.map((y) => button(y, { cls: 'jump-year', run: () => showYear(y) })));
    const now = (scrolled.day || years[0]).slice(0, 4);
    showYear(years.includes(now) ? now : years[0]);
    p.place();
    const on = $('.jump-years [aria-pressed="true"]', box);
    on.scrollIntoView({ block: 'nearest' });
    on.focus();
  }
  function goTo(m) {
    if (active() === cards) cards.scrollToIndex(m.group); else grid.scrollToIndex(m.index);
  }

  function viewOptions(anchor) {
    const box = el('div', 'options');
    const line = (label, control) => { const r = el('div', 'option', `<span>${label}</span>`); r.append(control); box.append(r); };
    const slider = (min, max, step, value, label, onInput) => {
      const s = el('input');
      Object.assign(s, { type: 'range', min, max, step, value });
      s.setAttribute('aria-label', label);
      s.addEventListener('input', () => onInput(Number(s.value)));
      return s;
    };
    line('Photo size', slider(90, 360, 10, grid.rowHeight, 'Photo size', (v) => resize(v)));
    let wait = 0;
    line('Group size', slider(0, 24, 1, Prefs.get('step'), 'Group size', (v) => { clearTimeout(wait); wait = setTimeout(() => regroup({ step: v }), 120); }));
    line('Order', segmented([['newest', 'Newest first'], ['oldest', 'Oldest first']], Prefs.get('order'), (v) => { Prefs.set('order', v); data.q = null; load(); }, 'Order'));
    line('New group when', segmented([['time', 'Time passes'], ['spacetime', 'Time or place changes']], Prefs.get('mode'), (v) => regroup({ mode: v }), 'Start a new group when'));
    popup(anchor, box);
  }

  /* ----------------------------------- view ----------------------------------- */

  function stale() { loadedKey = null; }
  function reveal(id) { if (active() !== grid) return; const i = grid.indexOf(id); if (i >= 0) grid.setFocus(i); }
  function show() {
    build();
    if (!data || data.project !== API.project) returnTo = Search.q ? null : Prefs.project('at', null);
    if (loadedKey !== key()) load(); else if (show.top !== undefined) scroller.scrollTop = show.top;
  }
  return {
    show,
    hide() { if (scroller) show.top = scroller.scrollTop; },
    refresh() { stale(); if (App.view === 'timeline') show(); },
    setFavorite(ids, on) { if (!grid) return; grid.setFavorite(ids, on); if (Search.tokens.some((t) => t.type === 'favorite')) { stale(); if (App.view === 'timeline') load(); } },
    ids: () => (data ? data.ids : []),
    stale,
    get grid() { return grid; },
  };
})();

/* ------------------------------ One trip or event ------------------------------ */

const EventPage = (function () {
  let root;
  let grid;
  let map = null;
  let layer = null;
  let g = null;
  let where = null; // { mode, step, calendar }
  let id = null;
  let seq = 0;
  let current = null;
  let all = null; // every photo of the event, in time order
  let best = null; // { ids, of, analysed } while only the best are shown
  let matching = 0; // how many match the search the user came from

  function build() {
    if (root) return;
    root = $('#view-event');
    root.innerHTML = `<div class="event-main scroller" id="eventScroller" tabindex="-1"><header class="event-head"></header></div>
      <aside class="event-map" id="eventMap"><div class="event-map-canvas"></div></aside>`;
    grid = new PhotoGrid($('#eventScroller'), { onOpen: (photo, ids) => Viewer.open(photo, ids, { onLeave: (last) => { const i = grid.indexOf(last); if (i >= 0) grid.setFocus(i); } }) });
  }

  async function load() {
    const mine = ++seq;
    let d;
    try { d = await API.layout({ mode: where.mode, step: where.step, group: id, order: 'oldest' }); }
    catch (e) { toast(e.message, true); return; }
    if (mine !== seq) return;
    const same = current === id && g;
    [g] = d.groups;
    if (!g) { App.go('timeline'); return; }
    where.calendar = d.calendar;
    id = g.id;
    current = id;
    history.replaceState(null, '', `#${eventAddress(g, where)}`);
    all = d;
    matching = 0;
    if (Search.q) { try { matching = (await API.layout({ mode: where.mode, step: where.step, group: id, q: Search.q })).total; } catch (_) { /* only a remark */ } if (mine !== seq) return; }
    if (!same) best = null;
    if (best) best = await API.post('/api/best', { ids: d.ids });
    if (mine !== seq) return;
    draw(same ? grid.anchor() : null);
    if (!same) $('#eventScroller').scrollTop = 0;
    drawMap(d.ids, mine);
  }

  /** All photos of the event, or only the best of them. */
  function draw(anchor) {
    const at = best ? best.ids.map((photo) => all.ids.indexOf(photo)).filter((i) => i >= 0) : all.ids.map((_, i) => i);
    head();
    const days = [];
    let i = 0;
    let left = 0;
    let di = -1;
    for (const k of at) { while (k >= left) { di++; left += g.days[di][1]; } if (days.length && days[days.length - 1][0] === g.days[di][0]) days[days.length - 1][1]++; else days.push([g.days[di][0], 1]); i++; }
    grid.setData({ ids: at.map((k) => all.ids[k]), shapes: at.map((k) => all.shapes[k]), favorites: all.favorites, sections: [{ count: i, days }] }, { anchor });
  }

  function head() {
    const h = $('.event-head', root);
    const shown = best ? best.ids.length : g.photoCount;
    const scope = () => ({ ids: grid.data.ids, title: g.title, what: best ? `the best ${photosText(shown)} of ${g.title}` : `all ${photosText(shown)} in ${g.title}` });
    const everything = () => ({ ids: all.ids, title: g.title, named: g.custom ? g.title : undefined, what: `all ${photosText(all.ids.length)} in ${g.title}` });
    h.innerHTML = `<p class="event-date">${flags(g.countries)}${esc(g.title !== g.dateLabel ? g.dateLabel : (g.countries || []).map(COUNTRY_NAME).join(', '))}</p>`;
    const back = button('Timeline', { ic: 'left', cls: 'back', run: () => App.go('timeline') });
    const title = button(g.title, { cls: 'event-title', title: 'Rename', run: attempt(() => EventEdits.rename(g, where, load)) });
    title.id = 'eventTitle';
    const row = el('div', 'row');
    const reload = () => { Timeline.stale(); load(); };
    const more = button('More', { ic: 'more', cls: 'icon-btn', iconOnly: true, run: () => EventEdits.menu(more, g, where, reload, [
      { label: 'Choose a cover…', ic: 'image', run: () => pickPhoto('Choose a cover', attempt(async (photo) => { await API.post('/api/events/update', { photoId: photo, coverPhotoId: photo, ...where }); toast('Cover changed'); reload(); })) },
      where.calendar ? null : { label: 'Split into two events…', ic: 'split', disabled: g.photoCount < 2, run: () => pickPhoto('Choose the photo that starts the new event', attempt(async (photo) => { await API.post('/api/events/split', { photoId: photo, ...where }); toast('Event split'); reload(); }), true) },
    ]) });
    more.id = 'eventMore';
    row.append(
      button('Create story', { ic: 'story', cls: 'btn btn-primary', title: `Create a story from all ${photosText(g.photoCount)}`, run: () => Actions.makeStory(everything()) }),
      button('Play slideshow', { ic: 'play', title: `Play ${scope().what}`, run: () => Actions.play(scope()) }));
    if (g.isGeo) row.append(button(g.km >= 1 ? 'Explore route' : 'Show on map', { ic: g.km >= 1 ? 'route' : 'map', run: () => Actions.showOnMap(scope()) }));
    else row.append(button('Say where this was', { ic: 'pin', run: () => Actions.tag({ ids: all.ids, title: g.title }) }));
    row.append(button(`Select ${best ? 'these' : 'all'} ${num(shown)}`, { ic: 'check', run: () => Selection.set(grid.data.ids) }), more);
    h.prepend(back, title);
    h.append(row);
    const facts = el('p', 'muted event-facts', esc(eventFacts(g)));
    if (matching && matching < g.photoCount) facts.append(`. ${num(matching)} of them match${matching === 1 ? 'es' : ''} your search; this page shows them all`);
    h.append(facts);
    if (g.photoCount >= 12) {
      const pick = el('div', 'row best-row');
      pick.append(segmented([['all', `All ${num(g.photoCount)}`], ['best', 'The best']], best ? 'best' : 'all', attempt(async (v) => { best = v === 'best' ? await API.post('/api/best', { ids: all.ids }) : null; draw(null); }), 'Which photos'));
      if (best) {
        const unseen = best.of - best.analysed;
        pick.append(el('span', 'muted', unseen ? `${num(shown)} of ${num(best.of)}, spread over days and places.` : `${num(shown)} of ${num(best.of)}: sharp, varied, and your favorites first.`));
        if (unseen) pick.append(button('Look at the pictures too', { cls: 'link', title: 'Finds the sharpest of similar shots. Happens on this computer.', run: () => Analysis.start(all.ids, () => { if (App.view === 'event' && best) load(); }) }));
      }
      h.append(pick);
    }
    if (g.isGeo) row.append(el('span', 'spacer'), button(Prefs.get('eventMap') ? 'Hide map' : 'Show map', { cls: 'link map-toggle', run: () => { Prefs.set('eventMap', !Prefs.get('eventMap')); head(); drawMap(grid.data.ids, seq); } }));
  }

  /** Let the user pick one photo of this event. */
  function pickPhoto(title, done, notFirst = false) {
    const body = el('div', 'pick-grid');
    const d = dialog({ title, cls: 'wide', body });
    grid.data.ids.slice(notFirst ? 1 : 0, 600).forEach((photo, i) => {
      const b = button(`Photo ${i + 1}`, { cls: 'pick', iconOnly: true, run: () => { d.close(); done(photo); } });
      b.append(picture(API.thumb(photo)));
      $('img', b).loading = 'lazy';
      body.append(b);
    });
  }

  async function drawMap(ids, mine) {
    const on = g.isGeo && Prefs.get('eventMap');
    $('#eventMap').hidden = !on;
    if (!on) return;
    let r;
    let geo;
    try { [r, geo] = await Promise.all([API.post('/api/routes', { ids }), API.post('/api/geo/index', { ids })]); } catch (_) { return; }
    if (mine !== seq || root.hidden) return;
    if (!map) { map = makeMap($('.event-map-canvas', root)); layer = L.layerGroup().addTo(map); }
    map.invalidateSize();
    layer.clearLayers();
    for (const t of r.tracks) L.polyline(t.line, { color: cssColor('--accent-strong'), weight: 3, opacity: 0.85 }).addTo(layer);
    geo.ids.forEach((photo, i) => L.circleMarker([geo.lats[i], geo.lons[i]], { radius: 5, color: '#fff', weight: 1.5, fillColor: cssColor('--accent-strong'), fillOpacity: 1 })
      .on('click', () => Viewer.open(photo, grid.data.ids)).addTo(layer));
    if (geo.ids.length) map.fitBounds(geo.ids.map((_, i) => [geo.lats[i], geo.lons[i]]), { padding: [36, 36], maxZoom: Streets.zoom(13), animate: false });
  }

  return {
    show(newId, mode, step) {
      build();
      if (newId === id && where && where.mode === mode && where.step === Number(step) && grid.data.ids.length && !EventPage.dirty) { if (map) map.invalidateSize(); return; }
      EventPage.dirty = false;
      if (newId !== id) grid.setData({ ids: [], shapes: [], sections: [] });
      id = newId;
      where = { mode: ['spacetime', 'trip'].includes(mode) ? mode : 'time', step: Number(step) || 0 };
      load();
    },
    hide() { seq++; },
    refresh() { EventPage.dirty = true; if (App.view === 'event') { EventPage.dirty = false; load(); } },
    setFavorite(ids, on) { if (grid) grid.setFavorite(ids, on); },
    ids: () => (grid ? grid.data.ids : []),
  };
})();
