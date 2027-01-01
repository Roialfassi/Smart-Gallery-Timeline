'use strict';

/*
 * The search box. What is typed is read by the server (services/search.js) and shown
 * back as tokens that can be removed one by one. Nothing leaves this computer.
 */
const Search = (function () {
  const TYPE_ICON = { country: 'globe', city: 'pin', date: 'calendar', season: 'calendar', holiday: 'calendar', favorite: 'heart', tag: 'tag',
    camera: 'camera', event: 'timeline', album: 'album', folder: 'folder', file: 'image', text: 'search' };
  const TYPE_NAME = { country: 'Country', city: 'City', date: 'Date', season: 'Season', holiday: 'Holiday', tag: 'Tag', camera: 'Camera', event: 'Event', album: 'Album', folder: 'Folder' };
  let input;
  let box;
  let panel;
  let q = ''; // the search in effect
  let tokens = [];
  let total = 0;
  let visual = null; // { words, state } when part of the search describes a picture
  let seq = 0;
  let timer = 0;
  let chosen = -1;

  const full = () => [q, input.value.trim()].filter(Boolean).join(' ');
  const recents = () => Prefs.project('recent', []);
  const remember = (text) => Prefs.setProject('recent', [text, ...recents().filter((r) => r.toLowerCase() !== text.toLowerCase())].slice(0, 8));

  /** Search for `text`; '' shows everything again. */
  async function apply(text, { quiet = false } = {}) {
    q = text.trim();
    input.value = '';
    if (!quiet) input.blur(); // so that keys work on the photos
    close();
    const mine = ++seq;
    // The view fetches its photos at once; the tokens arrive on their own.
    const read = q ? API.search(q, false) : { tokens: [], total: 0 };
    App.queryChanged(q, quiet);
    const r = await read;
    if (mine !== seq) return;
    ({ tokens, total, visual = null } = r);
    if (q && !quiet) remember(q);
    draw();
  }

  /** What can be typed; places only when there are any. */
  function hint() { input.placeholder = tokens.length ? 'Add to this search' : App.stats && App.stats.total && !App.stats.geotagged ? 'Search years, holidays, folders, tags…' : 'Search places, dates, tags, cameras…'; }
  function draw() {
    for (const c of box.querySelectorAll('.token')) c.remove();
    for (const t of tokens) {
      const chip = button(t.label, { ic: TYPE_ICON[t.type], cls: `token${t.not ? ' not' : ''}`, title: `Remove “${t.label}”`, run: () => attempt(apply)(t.without) });
      if (t.not) $('span', chip).textContent = `Not ${t.label}`;
      if (t.or) $('span', chip).textContent = `or ${t.label}`;
      chip.insertAdjacentHTML('beforeend', icon('close'));
      input.before(chip);
    }
    hint();
    $('#searchClear').hidden = !q;
    const count = $('#searchCount');
    count.hidden = !q;
    count.textContent = `${num(total)} match${total === 1 ? 'es' : ''}`;
    const look = $('#searchLook');
    look.hidden = !q || !visual || visual.state !== 'ok';
    if (!look.hidden) look.title = `Photos that show “${visual.words}”`;
    Filters.reflect();
  }

  function close() { panel.hidden = true; chosen = -1; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); clearTimeout(timer); }
  function open() { panel.hidden = false; input.setAttribute('aria-expanded', 'true'); }

  function option(label, ic, detail, run) {
    const b = el('div', 'search-option', `${icon(ic)}<span>${esc(label)}</span>${detail ? `<small>${esc(detail)}</small>` : ''}`);
    b.id = `so${panel.querySelectorAll('.search-option').length}`;
    b.setAttribute('role', 'option');
    b.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus in the box
    b.addEventListener('click', run);
    b.run = run;
    return b;
  }

  /** Before anything is typed: recent searches and a few that will find something here. */
  function drawStart() {
    panel.innerHTML = '';
    const list = recents();
    if (list.length) {
      const h = el('div', 'search-head', '<span>Recent</span>');
      h.append(button('Clear', { cls: 'link', run: () => { Prefs.setProject('recent', []); drawStart(); } }));
      panel.append(h, ...list.slice(0, 5).map((r) => option(r, 'clock', '', () => attempt(apply)(r))));
    }
    const s = App.stats || {};
    const ideas = [];
    const [c] = s.countries || [];
    const [y] = s.years || [];
    if (c) ideas.push([COUNTRY_NAME(c.code), 'globe', photosText(c.n)]);
    if (y) ideas.push([y.year, 'calendar', photosText(y.n)]);
    if (s.favorites) ideas.push(['Favorites', 'heart', photosText(s.favorites)]);
    if ((s.cities || [])[0]) ideas.push([s.cities[0].name, 'pin', photosText(s.cities[0].n)]);
    if ((s.tags || [])[0]) ideas.push([s.tags[0].name, 'tag', photosText(s.tags[0].n)]);
    if (ideas.length) {
      panel.append(el('div', 'search-head', '<span>Try</span>'), ...ideas.map(([t, ic, n]) => option(t, ic, n, () => attempt(apply)(t))));
      panel.append(el('p', 'search-note', App.stats && !App.stats.geotagged ? 'Put words together, like “summer 2019” or “Christmas favorites”. Searching happens on this computer.' : 'Put words together, like “Italy 2022” or “Paris favorites”. Searching happens on this computer.'));
    }
    if (panel.childElementCount) open(); else close();
  }

  async function typed() {
    clearTimeout(timer);
    if (!input.value.trim()) { seq++; if (q) close(); else drawStart(); return; }
    timer = setTimeout(async () => {
      const mine = ++seq;
      const text = full();
      let r;
      try { r = await API.search(text); } catch (e) { toast(e.message, true); return; }
      if (mine !== seq || document.activeElement !== input) return;
      drawResults(text, r);
    }, 40);
  }

  function drawResults(text, r) {
    panel.innerHTML = '';
    chosen = -1;
    const go = () => attempt(apply)(text);
    if (r.total) {
      const hit = option(`Show ${photosText(r.total)}`, 'search', r.tokens.map((t) => (t.not ? `not ${t.label}` : t.label)).join(', '), go);
      hit.classList.add('search-hit');
      const strip = el('div', 'search-strip');
      strip.append(...r.preview.map((id) => picture(API.thumb(id))));
      hit.append(strip);
      panel.append(hit);
    } else {
      panel.append(el('p', 'search-note', r.visual && r.visual.state === 'ok' ? `No place, date, tag or name matches “${esc(text)}”.` : `Nothing matches “${esc(text)}”.${r.tokens.length > 1 ? ' Try fewer words.' : ' Try a place, a year or a tag.'}`));
    }
    if (r.visual && r.visual.state === 'ok') panel.append(option(`Photos that show “${r.visual.words}”`, 'image', r.visual.filter ? `among ${r.visual.filter}` : '', () => look(text)));
    else if (r.visual && !r.total) panel.append(option('Find photos by what they show…', 'image', '', () => { close(); input.blur(); Discovery.setUp(); }));
    panel.append(...r.suggestions.map((s) => option(s.label, TYPE_ICON[s.type] || 'search',
      [TYPE_NAME[s.type], s.count != null ? photosText(s.count) : ''].filter(Boolean).join(', '), () => attempt(apply)(s.query))));
    open();
  }

  /** Search the pictures themselves. */
  function look(text) { remember(text); input.value = ''; input.blur(); close(); Found.open(text); }

  function choose(step) {
    const all = [...panel.querySelectorAll('.search-option')];
    if (!all.length || panel.hidden) return;
    if (all[chosen]) all[chosen].classList.remove('chosen');
    chosen = (chosen + step + all.length + (chosen < 0 && step < 0 ? 1 : 0)) % all.length;
    all[chosen].classList.add('chosen');
    all[chosen].scrollIntoView({ block: 'nearest' });
    input.setAttribute('aria-activedescendant', all[chosen].id);
  }

  /** Exact matches first; without any, the pictures are what is left to look at. */
  const enter = attempt(async (text) => {
    const r = await API.search(text, false);
    if (!r.total && r.visual && r.visual.state === 'ok') look(text); else await apply(text);
  });

  function init() {
    input = $('#searchInput');
    box = $('#searchBox');
    panel = $('#searchPanel');
    input.addEventListener('input', typed);
    $('#searchLook').addEventListener('click', () => look(q));
    input.addEventListener('focus', () => { API.post('/api/discovery/warm').catch(() => {}); if (input.value.trim()) typed(); else if (!q) drawStart(); });
    input.addEventListener('blur', close);
    box.addEventListener('click', (e) => { if (e.target === box) input.focus(); });
    $('#searchClear').addEventListener('click', () => { attempt(apply)(''); input.focus(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); if (panel.hidden) drawStart(); choose(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); choose(-1); }
      else if (e.key === 'Enter') {
        const pick = panel.querySelectorAll('.search-option')[chosen];
        if (pick && !panel.hidden) pick.run(); else if (input.value.trim()) enter(full());
      } else if (e.key === 'Backspace' && !input.value && tokens.length) attempt(apply)(tokens[tokens.length - 1].without);
      else if (e.key === 'Escape') { e.stopPropagation(); if (panel.hidden) input.blur(); else close(); }
    });
    document.addEventListener('keydown', (e) => {
      const typing = e.target.closest && e.target.closest('input, textarea, select, dialog');
      if ((e.key === '/' && !typing) || (e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey))) { if (document.querySelector('dialog[open]') || App.viewerOpen()) return; e.preventDefault(); input.focus(); }
    });
  }

  /** Start clean in another project. */
  function reset(text = '') { seq++; q = ''; tokens = []; input.value = ''; draw(); return text ? apply(text, { quiet: true }) : null; }

  return { init, apply, reset, hint, get q() { return q; }, get tokens() { return tokens; }, get total() { return total; }, get visual() { return visual; }, look, add: (term) => apply([q, term].filter(Boolean).join(' ')) };
})();

/* ------------------------------- Filter drawer ------------------------------ */

/* Everything here is a shortcut for typing: a click adds a word to the search or removes it. */
const Filters = (function () {
  const quoted = (field, v) => `${field}:"${String(v).replace(/"/g, '')}"`;
  const LIMIT = 8;
  const expanded = new Set();
  let combosFor = null;

  function group(title, key, items) {
    if (!items.length) return null;
    const g = el('section', 'filter-group', `<h3>${title}</h3>`);
    const list = el('div', 'filter-list');
    list.id = `filter${key}`;
    const all = expanded.has(key);
    const shown = items.filter((it, i) => all || i < LIMIT || it.token);
    for (const it of shown) {
      const b = button(it.label, { cls: 'filter-item', run: () => attempt(Search.apply)(it.token ? it.token.without : [Search.q, it.term].filter(Boolean).join(' ')) });
      if (it.flag) b.insertAdjacentHTML('afterbegin', COUNTRY_FLAG(it.flag));
      b.append(el('small', '', num(it.count)));
      b.setAttribute('aria-pressed', String(!!it.token));
      list.append(b);
    }
    g.append(list);
    if (items.length > LIMIT) g.append(button(all ? 'Show fewer' : `Show all ${items.length}`, { cls: 'link', run: () => { if (all) expanded.delete(key); else expanded.add(key); reflect(); } }));
    return g;
  }

  function reflect() {
    const host = $('#filters');
    if (!Prefs.get('drawer') || !App.stats) return;
    const s = App.stats;
    const find = (type, test) => Search.tokens.find((t) => t.type === type && !t.not && test(t));
    const low = (x) => String(x).toLowerCase();
    const body = $('#filterBody');
    body.innerHTML = '';
    if (!s.total) return;
    const groups = [
      s.favorites ? group('Favorites', 'Favorites', [{ label: 'Only favorites', count: s.favorites, term: 'favorites', token: find('favorite', () => true) }]) : null,
      group('Years', 'Years', s.years.map((y) => ({ label: y.year, count: y.n, term: y.year, token: find('date', (t) => t.label === y.year) }))),
      group('Countries', 'Countries', s.countries.map((c) => ({ label: COUNTRY_NAME(c.code), flag: c.code, count: c.n, term: `country:${c.code}`, token: find('country', (t) => t.code === c.code) }))),
      group('Cities', 'Cities', (s.cities || []).map((c) => ({ label: c.name, count: c.n, term: quoted('city', c.name), token: find('city', (t) => low(t.label) === low(c.name)) }))),
      group('Tags', 'Tags', (s.tags || []).map((t) => ({ label: t.name, count: t.n, term: quoted('tag', t.name), token: find('tag', (x) => low(x.label) === low(t.name)) }))),
      group('Cameras', 'Cameras', s.cameras.map((c) => ({ label: c.model, count: c.n, term: quoted('camera', c.model), token: find('camera', (t) => low(t.label) === low(c.model)) }))),
      s.geotagged ? null : group('Folders', 'Folders', (s.folders || []).map((f) => ({ label: f.name, count: f.n, term: quoted('folder', f.name), token: find('folder', (t) => low(t.label) === low(f.name)) }))),
    ];
    body.append(...groups.filter(Boolean));
    host.classList.toggle('filtered', !!Search.q);
    combos(body);
  }

  /** Tags that are often used together. */
  async function combos(body) {
    const key = `${API.project}|${Search.q}`;
    combosFor = key;
    let r;
    try { r = await API.words(Search.q); } catch (_) { return; }
    if (combosFor !== key || !body.isConnected) return;
    const sets = r.itemsets.slice(0, 8);
    if (!sets.length || $('#filterCombos')) return;
    const g = group('Tags used together', 'Combos', sets.map(({ items, count }) => ({
      label: items.join(' + '), count, term: items.map((n) => quoted('tag', n)).join(' '),
    })));
    if (g) body.append(g);
  }

  function toggle(on = !Prefs.get('drawer')) {
    Prefs.set('drawer', on);
    $('#filters').hidden = !on;
    $('#filterBtn').setAttribute('aria-expanded', String(on));
    reflect();
  }
  return { reflect, toggle };
})();
