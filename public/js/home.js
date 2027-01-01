'use strict';

/* Home: photographs worth seeing again. The server picks them (services/memories.js). */
const Home = (function () {
  let root;
  let dirty = true;
  let day = null;
  let seq = 0;
  const NAMES = { onThisDay: 'On this day', trips: 'Recent trips', forgotten: 'Forgotten memories', favorites: 'Favorites', recent: 'Recently added', yearInReview: 'Year in review', places: 'Places you’ve been', collections: 'Collections', storyOffer: 'the story suggestion', ideas: 'What you can do', highlights: 'Big days', everyYear: 'The same month every year' };
  const TRIP = { mode: 'time', step: 8 };
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

  const hide = attempt(async (kind, key, message) => {
    await API.post('/api/memories/hide', { kind, key: String(key) });
    load();
    toast(message, false, { label: 'Undo', run: attempt(async () => { await API.post('/api/memories/unhide', { kind, key: String(key) }); load(); }) });
  });

  /** Section with a heading, an optional action, and a menu to hide it. */
  function section(name, title, content, { action, extra = [], sub } = {}) {
    const s = el('section', `home-section home-${name}`);
    const head = el('header', 'home-head', `<h2>${esc(title)}</h2>${sub ? `<span class="muted">${esc(sub)}</span>` : ''}<span class="spacer"></span>`);
    if (action) head.append(button(action.label, { cls: 'link', run: action.run }));
    const more = button(`Options for ${title}`, { ic: 'more', cls: 'icon-btn', iconOnly: true, run: () => menu(more, [...extra, { label: `Don’t show ${NAMES[name]}`, ic: 'hide', run: () => hide('section', name, `${NAMES[name]} is hidden`) }]) });
    head.append(more);
    s.append(head, ...[].concat(content));
    return s;
  }
  function photoButton(id, list, cls = '') {
    const b = button('Open photo', { cls: `shot ${cls}`, iconOnly: true, run: () => Viewer.open(id, list) });
    b.removeAttribute('title');
    b.dataset.photo = id;
    b.append(picture(API.thumb(id, cls ? 'PREVIEW' : 'GRID')));
    return b;
  }
  const strip = (ids) => { const r = el('div', 'strip'); r.append(...ids.map((id) => photoButton(id, ids))); return r; };
  /** One large photo and up to four small ones beside it. */
  function mosaic(ids) {
    const m = el('div', `mosaic n${Math.min(5, ids.length)}`);
    m.append(...ids.slice(0, 5).map((id, i) => photoButton(id, ids, i ? '' : 'large')));
    return m;
  }
  function tripCard(t) {
    const a = el('a', 'cover');
    a.href = `#${eventAddress({ id: t.groupId }, TRIP)}`;
    a.append(picture(API.thumb(t.coverPhotoId, 'PREVIEW')), el('span', 'cover-title', esc(t.title)),
      el('span', 'cover-sub', `${flags(t.countries)}${esc([t.title !== t.dateLabel ? t.dateLabel : '', photosText(t.photoCount)].filter(Boolean).join(', '))}`));
    return a;
  }
  /** Until the first story exists: what one is, with the latest trip as the example. */
  function storyOffer(t) {
    const box = el('section', 'story-offer');
    box.append(picture(API.thumb(t.coverPhotoId, 'PREVIEW')));
    const text = el('div', '', `<h2>See “${esc(t.title)}” as a one-minute video</h2><p>The app picks the best of your ${esc(photosText(t.photoCount))} and adds ${t.isGeo ? 'the route, places' : 'titles'} and dates. You can change everything before you save it.</p>`);
    const actions = el('div', 'row');
    actions.append(button('Create story', { ic: 'story', cls: 'btn btn-primary', run: attempt(async () => Actions.makeStory(await eventScope({ id: t.groupId, title: t.title }, TRIP))) }),
      button('Not now', { cls: 'btn', run: () => hide('section', 'storyOffer', 'You can create a story from any event, album or selection') }));
    text.append(actions);
    box.append(text);
    return box;
  }
  const row = (items) => { const r = el('div', 'cover-row'); r.append(...items); return r; };

  /** What the app is good for, said outright, on the user's own photos. */
  function ideas(s) {
    const open = {
      play: attempt(async () => {
        const { ids } = await API.post('/api/photos/ids', { q: '' });
        for (let i = ids.length - 1; i > 0; i--) { const k = Math.floor(Math.random() * (i + 1)); [ids[i], ids[k]] = [ids[k], ids[i]]; }
        Actions.play({ ids: ids.slice(0, 200), title: 'photos from all your years' });
      }),
      describe: attempt(async () => {
        const d = await API.get('/api/discovery');
        if (d.model.installed && d.described >= d.total) $('#searchInput').focus(); else Discovery.setUp();
      }),
    };
    const list = [
      ['story', 'Make a video', s.event ? `One minute of “${s.event.title}” or any other event` : 'One minute with the best photos of an event', () => App.go('stories')],
      ['check', 'Clean up', 'Find doubles, near-identical shots and blurry photos', () => App.go('review')],
      ['play', 'Sit back and watch', 'A mix of photos from all your years', open.play],
      ['search', 'Find what’s in a photo', 'Search for “birthday cake” or “dog on the beach”', open.describe],
      ['calendar', 'Go to a day', 'Every day you took photos, on a calendar', () => App.go('calendar')],
      s.located ? ['map', 'See where you’ve been', 'Trip after trip, on a map', () => App.go('map/show')] : ['pin', 'Put photos on a map', 'Say where you were, once for a whole trip', () => App.go('map/tag')],
    ];
    const r = el('div', 'ideas');
    r.append(...list.map(([ic, title, text, run], i) => {
      const b = button(title, { ic, cls: 'idea', run });
      if (s.ids.length) b.prepend(picture(API.thumb(s.ids[i % s.ids.length])));
      b.append(el('small', '', esc(text)));
      return b;
    }));
    return r;
  }

  const draw = {
    ideas: (s) => section('ideas', 'What would you like to do?', ideas(s)),
    highlights: (s) => section('highlights', 'Big days', row(s.map(tripCard)), { sub: 'When you took the most photos' }),
    everyYear: (s) => section('everyYear', `${formatter({ month: 'long' })(`2024-${s.month}-01`)} through the years`, row(s.years.map((y) => {
      const b = button(y.year, { cls: 'cover year-cover', run: () => attempt(Search.apply)(y.query) });
      b.prepend(picture(API.thumb(y.coverPhotoId, 'PREVIEW')));
      b.lastElementChild.className = 'cover-title';
      b.append(el('span', 'cover-sub', photosText(y.count)));
      return b;
    }))),
    onThisDay(s) {
      const parts = s.years.slice(0, 3).map((y) => {
        const box = el('div', 'memory');
        const head = el('div', 'memory-head', `<strong>${y.yearsAgo === 1 ? 'One year ago' : `${y.yearsAgo} years ago`}</strong><span class="muted">${esc(fmtDate(y.from))}</span>`);
        const more = button('Options for this memory', { ic: 'more', cls: 'icon-btn', iconOnly: true, run: () => menu(more, [
          { label: 'See that day', ic: 'timeline', run: () => attempt(Search.apply)(y.from === y.to ? y.from : `${y.from} to ${y.to}`) },
          { label: 'Play slideshow', ic: 'play', run: () => Actions.play({ ids: y.ids, title: fmtDay(y.from) }) },
          { label: 'Don’t show this date again', ic: 'hide', run: () => hide('range', `${y.from}/${y.to}`, 'These days won’t appear on Home') },
        ]) });
        head.append(el('span', 'spacer'), more);
        box.append(head, mosaic(y.ids));
        return box;
      });
      return section('onThisDay', s.exact ? 'On this day' : 'Around this day', parts);
    },
    trips: (s) => section('trips', 'Recent trips', row(s.map(tripCard)), { action: { label: 'All events', run: () => { Prefs.set('step', 8); Prefs.set('display', 'covers'); Timeline.stale(); App.go('timeline'); } } }),
    forgotten: (s) => section('forgotten', 'Forgotten memories', row(s.map(tripCard)), { sub: 'A new pick every day' }),
    favorites: (s) => section('favorites', 'Favorites', strip(s.ids), { action: { label: `See all ${num(s.count)}`, run: () => attempt(Search.apply)('favorites') } }),
    recent: (s) => section('recent', 'Recently added', strip(s.ids)),
    yearInReview(s) {
      const where = s.countries.length ? `${s.countries.slice(0, 3).map(COUNTRY_NAME).join(', ')}${s.countries.length > 3 ? ` and ${s.countries.length - 3} more` : ''}` : '';
      const box = el('div', 'year');
      const text = el('div', 'year-text', `<h2>Your ${s.year}</h2><p>${esc([where, s.trips > 1 ? `${s.trips} trips` : ''].filter(Boolean).join(', ')) || 'A look back at the year'}</p>`);
      const scope = { ids: s.ids, title: `Your ${s.year}` };
      const actions = el('div', 'row');
      const more = button('Options for Year in review', { ic: 'more', cls: 'icon-btn', iconOnly: true, run: () => menu(more, [{ label: `See all of ${s.year}`, ic: 'timeline', run: () => attempt(Search.apply)(s.year) }, { label: 'Don’t show Year in review', ic: 'hide', run: () => hide('section', 'yearInReview', 'Year in review is hidden') }]) });
      actions.append(button('Play', { ic: 'play', cls: 'btn btn-primary', run: () => Actions.play(scope) }), button('Create story', { ic: 'story', run: () => Actions.makeStory(scope) }), more);
      text.append(actions);
      box.append(text, mosaic(s.ids.filter((_, i) => i % Math.max(1, Math.floor(s.ids.length / 5)) === 0)));
      const wrap = el('section', 'home-section home-yearInReview');
      wrap.append(box);
      return wrap;
    },
    places: (s) => section('places', NAMES.places, (() => {
      const r = el('div', 'places');
      r.append(...s.map((p) => { const b = button(p.name, { cls: 'place', run: () => attempt(Search.apply)(p.query) }); b.prepend(picture(API.thumb(p.coverPhotoId))); b.append(el('small', '', photosText(p.count))); return b; }));
      return r;
    })(), { action: { label: 'Open map', run: () => App.go('map') } }),
    collections: (s) => section('collections', 'Collections', row(s.map((c) => {
      const b = button(c.title, { cls: 'collection', run: () => attempt(Search.apply)(c.query) });
      const quad = el('span', `quad n${c.previewIds.length}`);
      quad.append(...c.previewIds.map((id) => picture(API.thumb(id))));
      b.prepend(quad);
      b.append(el('small', '', photosText(c.count)));
      return b;
    }))),
  };

  async function load() {
    dirty = false;
    day = today();
    const mine = ++seq;
    let r;
    try { r = await API.get(`/api/home?today=${day}`); } catch (e) { dirty = true; toast(e.message, true); return; }
    if (mine !== seq) return;
    const keep = root.scrollTop;
    root.innerHTML = '';
    const inner = el('div', 'home');
    const order = ['ideas', 'onThisDay', 'storyOffer', 'yearInReview', 'trips', 'highlights', 'everyYear', 'forgotten', 'favorites', 'collections', 'places', 'recent'];
    for (const name of order) {
      if (name === 'storyOffer') { if (r.storyOffer) inner.append(storyOffer(r.storyOffer)); } else if (r.sections[name]) inner.append(draw[name](r.sections[name]));
    }
    if (!inner.childElementCount) {
      inner.append(r.total ? emptyState({ ic: 'home', title: 'Nothing to look back on yet', text: 'Memories, trips and favorites appear here as your library grows.', actions: [button('Open the timeline', { cls: 'btn btn-primary', run: () => App.go('timeline') }), ...(r.hidden.length ? [button('Review what is hidden', { run: manageHidden })] : [])] })
        : emptyState({ ic: 'image', title: 'This library is empty', text: 'Once it has photos, your trips and memories appear here.', actions: [button('Open the timeline', { cls: 'btn btn-primary', run: () => App.go('timeline') })] }));
    } else if (r.hidden.length) inner.append(button('Review what is hidden from Home', { cls: 'link home-hidden', run: manageHidden }));
    root.append(inner);
    root.scrollTop = keep;
  }

  const manageHidden = attempt(async () => {
    const { hidden } = await API.get('/api/memories/hidden');
    const body = el('div', 'stack');
    if (!hidden.length) body.append(el('p', 'muted', 'Nothing is hidden. Use the menu on any memory to hide a photo, a date or a whole section.'));
    for (const h of hidden) {
      const [a, b] = h.key.split('/');
      const r = el('div', 'setting', `<div><strong>${h.kind === 'section' ? esc(NAMES[h.key]) : h.kind === 'range' ? esc(a === b ? fmtDay(a) : `${fmtDay(a)} to ${fmtDay(b)}`) : 'A photo'}</strong></div>`);
      if (h.kind === 'photo') r.prepend(picture(API.thumb(h.key), '', 'mini'));
      r.append(button('Show again', { run: attempt(async () => { await API.post('/api/memories/unhide', h); r.remove(); dirty = true; if (App.view === 'home') load(); }) }));
      body.append(r);
    }
    dialog({ title: 'Hidden from Home', body });
  });

  return {
    show() { root = $('#view-home'); if (dirty || day !== today()) load(); },
    hide() { seq++; if (!root.childElementCount) dirty = true; },
    refresh() { dirty = true; if (App.view === 'home') load(); },
    stale() { dirty = true; },
    manageHidden,
  };
})();
