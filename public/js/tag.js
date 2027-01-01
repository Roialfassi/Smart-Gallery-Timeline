'use strict';

/*
 * The Tag side of the map: "Where did you take these?", one group at a time. The app
 * suggests; only what the user chooses is kept, in the app, and every change can be undone. The
 * map (map.js) hands over the group and hears about clicks and drops; this is the panel beside it.
 */
const TagPanel = (function () {
  const first = () => (innerHeight < 720 ? 4 : 6); // thumbnails at first, so that the answers stay in sight; then PAGE at a time
  const PAGE = 120;
  let host;
  let g = null; // the group, as it comes from /api/map/groups
  let about = null; // { needs, by, located, next, previous, count, index, back }
  let every = false; // all photos of the group, not only those that lack something
  let picked = new Set();
  let last = null; // for picking a row of them with Shift
  let seq = 0;
  const undos = [];

  const lacking = () => (g ? (about.needs === 'date' ? g.noDate : g.noPlace) : []);
  const pool = () => (!g ? [] : lacking().length && !every ? lacking() : g.ids);
  /** The photos an answer is about: those picked, else all that are shown. */
  const targets = () => { const all = pool(); return picked.size ? all.filter((id) => picked.has(id)) : all; };

  /* ---------------------------------- changing --------------------------------- */

  /** Something was set: keep the way back, and let every view know. */
  async function changed(r, text) {
    if (!r.ids.length) { toast('Nothing to change: these are like that already'); return; }
    undos.push(r.undo);
    picked = new Set();
    await App.refreshAll();
    toast(text, false, { label: 'Undo', run: () => undo(r.undo) });
  }
  const undo = attempt(async (token = undos.at(-1)) => {
    if (!token) return;
    const i = undos.indexOf(token);
    if (i >= 0) undos.splice(i, 1);
    dropToast();
    await API.post('/api/corrections/undo', { token });
    await App.refreshAll();
    toast('Undone');
  });

  const setPlace = attempt(async (place, ids = targets()) => {
    const have = ids.filter((id) => about.located(id)).length;
    let replace = have === ids.length;
    if (have && !replace) {
      const answer = await confirmBox({ title: `${photosText(have)} already ${have === 1 ? 'has' : 'have'} a place`, message: `Put all ${num(ids.length)} in ${place.label}, or only the ${num(ids.length - have)} without a place?`, confirm: `Only the ${num(ids.length - have)}`, other: `All ${num(ids.length)}` });
      if (!answer) return;
      replace = answer === 'other';
    }
    const r = await API.post('/api/places/set', { ids, place, replace });
    Places.remember(r.place);
    await changed(r, `${photosText(r.ids.length)} put in ${r.place.label}`);
  });
  const simple = (path, text) => attempt(async () => { const ids = targets(); await changed(await API.post(path, { ids }), text(ids.length)); });
  const setDate = attempt(async (what, text) => { const ids = targets(); await changed(await API.post('/api/dates/set', { ids, ...what }), `${photosText(ids.length)} ${text}`); });

  /* ----------------------------------- panel ----------------------------------- */

  function show(into, group, options) {
    host = into;
    const same = g && group && g.id === group.id && about && about.needs === options.needs;
    const top = same ? host.scrollTop : 0;
    g = group;
    about = options;
    if (!same) { every = false; picked = new Set(); last = null; }
    else picked = new Set([...picked].filter((id) => pool().includes(id)));
    draw();
    host.scrollTop = top;
  }

  function draw() {
    const mine = ++seq;
    host.replaceChildren();
    if (!g) { nothing(); return; }
    const head = el('header', 'tag-head');
    const line = el('div', 'tag-nav');
    if (about.back) line.append(button('Back', { ic: 'left', cls: 'back', run: about.back }));
    if (about.count > 1) {
      line.append(button(about.needs === 'date' ? 'Previous group' : 'Earlier group', { ic: 'left', cls: 'icon-btn', iconOnly: true, run: about.previous }),
        el('span', 'muted', `${num(about.index + 1)} of ${num(about.count)}`),
        button(about.needs === 'date' ? 'Next group' : 'Later group', { ic: 'right', cls: 'icon-btn', iconOnly: true, run: about.next }));
    }
    const more = button('More', { ic: 'more', cls: 'icon-btn', iconOnly: true, run: () => menu(more, choices()) });
    line.append(el('span', 'spacer'), more);
    const facts = [g.title !== g.dateLabel && !g.folder ? g.dateLabel : '', photosText(g.count)];
    if (g.noPlace.length && g.noPlace.length < g.count) facts.push(`${num(g.noPlace.length)} without a place`);
    head.append(line, el('h2', '', esc(g.title)), el('p', 'muted', `${g.countries.slice(0, 4).map(COUNTRY_FLAG).join('')}${esc(facts.filter(Boolean).join(', '))}`));
    // A question, the photos it is about, and the ways to answer.
    const whenFirst = about.needs === 'date' || (!g.noPlace.length && g.noDate.length > 0);
    const these = g.count === 1 ? 'this' : 'these';
    const question = el('h3', 'tag-question', whenFirst ? `When did you take ${these}?` : g.noPlace.length ? `Where did you take ${these}?` : 'Is this right?');
    const [where, when] = [whereSection(mine, whenFirst), whenSection(whenFirst)];
    host.append(head, question, photosSection(), ...(whenFirst ? [when, where] : [where, when]));
    note();
  }

  function nothing() {
    const words = { place: ['Every photo here has a place', 'Choose “Everything” above to correct one.'], date: ['Every photo here has a real date', 'Choose “Everything” above to correct one.'] }[about.needs] || ['No photos here', 'Nothing matches this search.'];
    host.append(emptyState({ ic: 'check', title: words[0], text: words[1], actions: [button('See them on the map', { ic: 'map', cls: 'btn btn-primary', run: () => App.go('map/show') })] }));
  }

  /* --- where --- */
  function whereSection(mine, second) {
    const box = el('section', 'tag-section', second || !g.noPlace.length ? `<h3>${g.noPlace.length ? 'And where were you?' : (g.count === 1 ? 'It was somewhere else' : 'They were somewhere else')}</h3>` : '');
    const offers = el('div', 'tag-offers');
    box.append(offers, Places.picker((p) => setPlace(p)), el('p', 'muted small', 'Or click the map, or drag photos onto it.'));
    API.post('/api/places/suggest', { ids: pool() }).then(({ places, when }) => {
      if (mine !== seq) return;
      const all = [...places, ...Places.used().filter((u) => !places.some((p) => p.label === u.label)).map((u) => ({ ...u, why: 'You chose this just now' }))];
      // Saying again what is so already helps nobody.
      const now = !g.noPlace.length && g.cities.length === 1 ? g.cities[0] : null;
      offers.append(...all.filter((p) => p.name !== now).slice(0, 4).map((p) => { const b = Places.row({ ...p, name: p.label }, esc(p.why), (x) => setPlace(x)); b.classList.add('offer'); return b; }));
      if (when && g.noDate.length) whenOffer(when);
    }).catch(() => {});
    return box;
  }

  /* --- when --- */
  const dateWords = (precision, value) => (precision === 'day' ? fmtDate(value) : precision === 'month' ? fmtMonth(`${value}-01`) : value);
  function whenSection(asked) {
    const unknown = g.noDate.length > 0;
    const box = el('section', 'tag-section tag-when', '<div class="tag-offers"></div>');
    const line = el('p', 'muted', unknown ? `${g.noDate.length === g.count ? 'The date' : `The date of ${num(g.noDate.length)}`} is only a guess from the file: ${esc(g.dateLabel)}.` : `Taken ${esc(g.dateLabel)}. `);
    const open = button(unknown ? 'Say when…' : 'Correct the date…', { cls: 'link', run: () => { open.remove(); box.append(whenForm()); $('.segment', box).focus(); } });
    box.append(line);
    if (asked) box.append(whenForm()); else line.append(' ', open);
    return box;
  }
  function whenOffer({ precision, value, folder }) {
    const b = button(dateWords(precision, value), { ic: 'calendar', cls: 'menu-item offer', run: () => setDate({ precision, value }, `set to ${dateWords(precision, value)}`) });
    b.append(el('small', '', `The folder is called “${esc(folder)}”`));
    $('.tag-when .tag-offers', host).append(b);
  }
  function whenForm() {
    const form = el('form', 'when-form');
    const fields = el('div', 'when-fields');
    const save = el('button', 'btn btn-primary', 'Save');
    save.type = 'submit';
    let kind = 'day';
    let began = null; // date of the first photo, for putting the clock right
    const input = (type, value, label) => { const i = el('input'); i.type = type; i.value = value; i.setAttribute('aria-label', label); i.required = true; return i; };
    const choose = attempt(async (v) => {
      kind = v;
      const start = g.start.slice(0, 10);
      if (v === 'day') fields.replaceChildren(input('date', start, 'Day'));
      if (v === 'month') fields.replaceChildren(input('month', start.slice(0, 7), 'Month'));
      if (v === 'year') { const i = input('number', start.slice(0, 4), 'Year'); Object.assign(i, { min: 1826, max: new Date().getFullYear() + 1 }); fields.replaceChildren(i); }
      if (v !== 'clock') return;
      const [p] = await API.photos(targets().slice(0, 1));
      if (kind !== 'clock' || !p) return;
      began = Date.parse(`${localDate(p).slice(0, 19)}Z`);
      const at = input('datetime-local', new Date(began).toISOString().slice(0, 16), 'When the first photo was really taken');
      const says = el('p', 'muted small');
      const tell = () => { says.textContent = shiftWords(shift()); };
      const nudge = (label, ms) => button(label, { cls: 'btn btn-small', run: () => { at.value = new Date(Date.parse(`${at.value}Z`) + ms).toISOString().slice(0, 16); tell(); } });
      at.addEventListener('input', tell);
      const steps = el('div', 'row');
      steps.append(nudge('− 1 day', -864e5), nudge('− 1 hour', -36e5), nudge('+ 1 hour', 36e5), nudge('+ 1 day', 864e5));
      const shot = el('div', 'when-first', '<span>The first photo was really taken on</span>');
      shot.prepend(picture(API.thumb(p.id)));
      fields.replaceChildren(shot, at, steps, says);
      tell();
    });
    const shift = () => { const i = $('input', fields); const to = i && Date.parse(`${i.value}Z`); return Number.isFinite(to) ? to - Math.floor(began / 60000) * 60000 : 0; };
    form.append(segmented([['day', 'Day'], ['month', 'Month'], ['year', 'Year'], ['clock', 'Wrong clock']], kind, choose, 'What you know'), fields, save);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (kind === 'clock') { const by = shift(); if (!by) { toast('That is the time the photos have already'); return; } setDate({ shift: by }, `moved ${shiftBy(by)}`); return; }
      const value = $('input', fields).value.trim();
      setDate({ precision: kind, value }, `set to ${dateWords(kind, value)}`);
    });
    choose('day');
    return form;
  }
  /** "3 days and 2 hours later" */
  function shiftBy(ms) {
    const parts = [];
    let left = Math.round(Math.abs(ms) / 60000);
    for (const [word, size] of [['day', 1440], ['hour', 60], ['minute', 1]]) { const n = Math.floor(left / size); left -= n * size; if (n) parts.push(`${num(n)} ${word}${n === 1 ? '' : 's'}`); }
    return `${parts.slice(0, 2).join(' and ')} ${ms < 0 ? 'earlier' : 'later'}`;
  }
  const shiftWords = (ms) => (ms ? `${targets().length === 1 ? 'The photo moves' : `All ${num(targets().length)} move`} ${shiftBy(ms)}.` : 'Change the time, and all the others move with it.');

  /* --- photos --- */
  function photosSection() {
    const box = el('section', 'tag-section tag-photos');
    const few = lacking().length;
    if (few && few < g.count) {
      box.append(segmented([['open', `${about.needs === 'date' ? 'No real date' : 'No place'} (${num(few)})`], ['every', `All (${num(g.count)})`]], every ? 'every' : 'open', (v) => { every = v === 'every'; picked = new Set(); last = null; draw(); }, 'Which photos'));
    }
    const line = el('div', 'tag-picked');
    const grid = el('div', 'tag-grid');
    box.append(grid, line);
    const ids = pool();
    let n = 0;
    const add = () => {
      const more = $('.tag-more', box);
      if (more) more.remove();
      const size = n || every || picked.size || ids.length <= first() + 3 ? PAGE : first();
      grid.append(...ids.slice(n, n + size).map(tile));
      n += size;
      if (n < ids.length) { const b = button(`Show ${num(Math.min(PAGE, ids.length - n))} more`, { cls: 'link tag-more', run: add }); line.append(b); }
    };
    add();
    return box;
  }
  function tile(id) {
    const t = el('div', 'tag-tile');
    const b = button('Photo', { cls: 'shot', iconOnly: true, title: 'Pick this photo, or drag it onto the map', run: (e) => pick(id, e.shiftKey) });
    b.dataset.photo = id;
    b.setAttribute('aria-pressed', String(picked.has(id)));
    b.draggable = true;
    const img = picture(API.thumb(id));
    img.loading = 'lazy';
    img.draggable = false;
    b.append(img, el('span', 'tag-tick', icon('check')));
    b.addEventListener('dragstart', (e) => startDrag(e, picked.has(id) ? targets() : [id]));
    b.addEventListener('dragend', endDrag);
    b.addEventListener('dblclick', () => Viewer.open(id, pool()));
    t.append(b, button('Look closer', { ic: 'full', cls: 'tag-open', iconOnly: true, run: () => Viewer.open(id, pool()) }));
    return t;
  }
  function pick(id, row) {
    const ids = pool();
    if (row && last !== null) { const [a, b] = [ids.indexOf(last), ids.indexOf(id)].sort((x, y) => x - y); for (const x of ids.slice(a, b + 1)) picked.add(x); } else if (!picked.delete(id)) picked.add(id);
    last = id;
    note();
  }
  /** Say what an answer will be about. */
  function note() {
    for (const b of host.querySelectorAll('.tag-tile .shot')) b.setAttribute('aria-pressed', String(picked.has(Number(b.dataset.photo))));
    const line = $('.tag-picked', host);
    if (!line) return;
    const n = pool().length;
    const more = $('.tag-more', line);
    line.replaceChildren(el('span', 'muted small', picked.size ? `Your answer is for the ${photosText(picked.size)} you picked.` : `Your answer is for ${n === 1 ? 'this photo' : n > 1 ? `all ${num(n)}. Pick some to answer for only those` : ''}.`));
    if (more) line.append(more);
    if (picked.size) line.append(button('Pick none', { cls: 'link', run: () => { picked = new Set(); note(); } }));
  }

  /* --- dragging --- */
  let dragged = null;
  function startDrag(e, ids) {
    dragged = ids;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', photosText(ids.length));
    const badge = el('div', 'drag-badge', `${icon('pin')}<span>${photosText(ids.length)}</span>`);
    badge.prepend(Object.assign(new Image(), { src: API.thumb(ids[0]) }));
    document.body.append(badge);
    e.dataTransfer.setDragImage(badge, 20, 20);
    setTimeout(() => badge.remove());
    document.body.classList.add('dragging-photos');
  }
  function endDrag() { dragged = null; document.body.classList.remove('dragging-photos'); }

  /* --- the rest --- */
  function choices() {
    const ids = targets();
    const n = photosText(ids.length);
    const at = { mode: 'trip', step: 8 };
    const own = about.by === 'trip' && about.needs !== 'date';
    const edit = (fn) => attempt(async () => { await fn(); await App.refreshAll(); });
    const one = picked.size === 1 ? [...picked][0] : null;
    return [
      own && { label: 'Rename this group…', ic: 'edit', run: attempt(async () => {
        const title = await ask({ title: 'Name this group', label: 'Name', value: g.custom ? g.title : '', confirm: 'Save name', note: `Leave it empty to go back to ${g.custom ? 'the automatic name' : `“${g.title}”`}.`, optional: true });
        if (title !== null) await edit(() => API.post('/api/events/update', { photoId: g.at, title, ...at }))();
      }) },
      own && { label: 'Start a new group at the picked photo', ic: 'split', note: one ? '' : 'Pick one photo first', disabled: !one || one === g.ids[0], run: edit(() => API.post('/api/events/split', { photoId: one, ...at })) },
      own && { label: 'Join with the earlier group', ic: 'merge', run: edit(() => API.post('/api/events/merge', { photoId: g.at, direction: 'previous', ...at })) },
      own && { label: 'Join with the later group', ic: 'merge', run: edit(() => API.post('/api/events/merge', { photoId: g.at, direction: 'next', ...at })) },
      own && { label: 'Undo splits and joins here', ic: 'refresh', run: edit(() => API.post('/api/events/reset', { photoId: g.at, ...at })) },
      own && '-',
      g.noPlace.length < g.count && { label: 'Remove the place', ic: 'close', note: `From ${n}`, run: simple('/api/places/remove', () => 'Place removed') },
      { label: 'Use the place the camera recorded', ic: 'pin', note: 'Or none, if it recorded none', run: simple('/api/places/recorded', () => 'Back to what the camera recorded') },
      { label: 'The date is wrong, I don’t know the right one', ic: 'clock', note: `For ${n}`, run: simple('/api/dates/remove', () => 'Marked as not really dated') },
      { label: 'Use the date the camera recorded', ic: 'calendar', run: simple('/api/dates/recorded', () => 'Back to the recorded date') },
    ];
  }

  return { show, undo, setPlace, targets, startDrag, endDrag, get canUndo() { return undos.length > 0; }, get dragged() { return dragged; }, pool, focus: () => { const i = host && $('.place-pick input', host); if (i) i.focus(); }, forget() { undos.length = 0; g = null; } };
})();
