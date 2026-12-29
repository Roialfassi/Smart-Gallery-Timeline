'use strict';

/*
 * Stories. A story is proposed in one step from any set of photos, then shown as a
 * storyboard that can be watched, changed and made into a video.
 *
 * The preview plays in the page from saved previews, so changes show at once. Titles,
 * route and timing follow the same document the video is made from (services/stories.js).
 */
const Story = (function () {
  const LENGTHS = [[30, 'Highlights', '30 seconds'], [60, 'Recap', 'One minute'], [180, 'Travel story', 'Three minutes']];
  const FADE = 0.6;
  let root;
  let s = null; // the story as the server knows it
  let chosen = 0; // index of the scene being edited
  let undo = [];
  let redo = [];
  let saveTimer = 0;
  let saving = Promise.resolve();
  let seq = 0;
  let poll = 0;
  let drag = null;

  const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  const total = () => s.doc.scenes.reduce((n, x) => n + x.seconds, 0);
  const NAMES = { title: 'Opening title', chapter: 'Chapter', map: 'Route', closing: 'Closing title', photo: 'Photo' };
  const nameOf = (x) => (x.type === 'photo' ? `Photo${s.photos[x.photo] && s.photos[x.photo].place ? `, ${s.photos[x.photo].place}` : ''}` : `${NAMES[x.type]}${x.heading ? `: ${x.heading}` : ''}`);

  /* ----------------------------------- making one ---------------------------------- */

  /** Ask only how long it should be; everything else has a good answer already. */
  function make(what) {
    if (!what.ids.length) { toast('Choose some photos first', true); return; }
    const body = el('div', 'stack', `<p class="muted">From ${esc(what.what || photosText(what.ids.length))}. The best photos of each day and place are chosen for you, and you can change everything afterwards.</p><div class="story-lengths"></div>`);
    const d = dialog({ title: 'Create a story', body });
    const go = attempt(async (length) => {
      for (const b of body.querySelectorAll('button')) b.disabled = true;
      try {
        // Only a name the user gave; otherwise the places and days make a better title.
        const made = await API.post('/api/stories', { ids: what.ids, title: what.named, length });
        d.close();
        Selection.clear();
        Albums.refresh();
        App.go(`story/${made.id}`);
        lookCloser(made);
      } finally { for (const b of body.querySelectorAll('button')) b.disabled = false; }
    });
    for (const [length, name, note] of LENGTHS) {
      const b = button(name, { cls: 'story-length', run: () => go(length) });
      b.append(el('small', '', note));
      $('.story-lengths', body).append(b);
    }
    const own = el('form', 'inline-form', '<label class="field"><span>Or your own length, in seconds</span><input type="number" min="8" max="1800" value="90" /></label><button class="btn" type="submit">Create</button>');
    own.addEventListener('submit', (e) => { e.preventDefault(); go(Number($('input', own).value)); });
    body.append(own);
    $('.story-length', body).focus();
  }

  /** The first draft uses dates and places. Looking at the pictures improves it, if that is allowed. */
  const lookCloser = attempt(async (made) => {
    if (made.analysed >= made.of) return;
    const state = await API.get('/api/analysis');
    if (state.mode === 'off') return;
    await API.post(`/api/stories/${made.id}/analyse`);
    Analysis.follow();
    watch(made.id);
  });
  function watch(id) {
    clearInterval(poll);
    poll = setInterval(async () => {
      if (App.view !== 'story' || !s || s.id !== id) { clearInterval(poll); return; }
      let state;
      try { state = await API.get('/api/analysis'); } catch (_) { return; }
      drawNotice(state);
      if (state.running) return;
      clearInterval(poll);
      const stopped = state.last && state.last.ended !== 'complete';
      if (!stopped && !s.doc.edited) { await rebuild(null, true); toast('Photos chosen again, now that each one has been looked at'); } else drawNotice(null, !stopped);
    }, 900);
  }
  function drawNotice(state, offer) {
    const host = $('.story-notice', root);
    host.innerHTML = '';
    host.hidden = !(state && state.running) && !offer;
    if (state && state.running) {
      host.append(el('span', '', `You can watch it already. Looking for sharper and more varied photos: ${num(state.job.done)} of ${num(state.job.total)}. This happens on your computer.`),
        button('Stop', { cls: 'btn btn-small', run: attempt(() => API.post('/api/analysis/stop')) }));
    } else if (offer) host.append(el('span', '', 'All photos have been looked at. Your changes were kept.'), button('Choose photos again', { cls: 'btn btn-small', run: () => rebuild() }));
  }

  /* ------------------------------------- the page ------------------------------------ */

  function build() {
    if (root) return;
    root = $('#view-story');
    root.innerHTML = `<div class="scroller story-page"><header class="event-head"></header><div class="notice quiet story-notice" role="status" hidden></div>
      <div class="story-top"><div class="story-screen"><div class="story-stage" tabindex="0" role="img" aria-label="Preview"></div>
        <div class="story-transport"></div></div><section class="story-side" aria-label="Selected scene"></section></div>
      <div class="story-board" role="listbox" aria-label="Storyboard" aria-orientation="horizontal"></div><p class="muted story-help">Drag to change the order. With the keyboard: arrows to move, Alt and arrows to reorder, Delete to remove, Space to play, Ctrl+Z to undo.</p></div>`;
    Player.build($('.story-stage', root), $('.story-transport', root));
    root.addEventListener('keydown', keys);
  }

  async function open(id) {
    const mine = ++seq;
    let got;
    try { got = await API.get(`/api/stories/${id}`); } catch (e) { toast(e.message, true); App.go('albums'); return; }
    if (mine !== seq) return;
    const same = s && s.id === got.id;
    s = got;
    if (!same) { undo = []; redo = []; chosen = 0; }
    draw();
    const state = await API.get('/api/analysis').catch(() => null);
    if (mine !== seq) return;
    if (state && state.running && s.analysed < s.of) { drawNotice(state); watch(s.id); } else drawNotice(null);
  }

  function draw() {
    chosen = Math.max(0, Math.min(chosen, s.doc.scenes.length - 1));
    head();
    board();
    side();
    Player.load(s);
  }

  function head() {
    const h = $('.event-head', root);
    const o = s.doc.options;
    h.innerHTML = '';
    const rename = attempt(async () => {
      const title = await ask({ title: 'Name this story', label: 'Name', value: s.title, note: s.titles.length > 1 ? `For example: ${s.titles.filter((t) => t !== s.title).join(', ')}` : '' });
      if (!title) return;
      const old = s.title;
      change((doc) => { for (const x of doc.scenes) if (['title', 'closing'].includes(x.type) && x.heading === old) x.heading = title; }, title);
    });
    const row = el('div', 'row');
    const lengths = LENGTHS.map(([v, , note]) => [v, note]);
    if (!lengths.some(([v]) => v === o.length)) lengths.push([o.length, clock(o.length)]);
    const look = button('Look and music', { ic: 'settings', run: () => lookMenu(look) });
    const more = button('More', { ic: 'more', cls: 'icon-btn', iconOnly: true, run: () => menu(more, [
      { label: 'Choose photos again', ic: 'refresh', note: 'Replaces your changes', run: () => rebuild() },
      { label: 'Undo', ic: 'left', disabled: !undo.length, run: () => step(undo, redo) },
      { label: 'Redo', ic: 'right', disabled: !redo.length, run: () => step(redo, undo) },
      '-',
      { label: 'Add its photos to an album', ic: 'album', run: () => Actions.addToAlbum(photoIds()) },
      { label: 'Delete story…', ic: 'trash', danger: true, run: attempt(async () => {
        if (!(await confirmBox({ title: `Delete ${s.title}?`, message: 'Only the storyboard goes. Your photos, and videos you already made, stay.', confirm: 'Delete story', danger: true }))) return;
        clearTimeout(saveTimer);
        await API.del(`/api/stories/${s.id}`);
        s = null;
        Albums.refresh();
        App.go('albums');
        toast('Story deleted');
      }) },
    ]) });
    const make = button('Create video', { ic: 'video', cls: 'btn btn-primary', run: attempt(async () => { Player.pause(); await saved(); VideoMaker.openStory(s); }) });
    make.id = 'storyExport';
    row.append(make, segmented(lengths, o.length, (v) => rebuild(Number(v)), 'Length'),
      segmented([['16:9', 'Wide'], ['1:1', 'Square'], ['9:16', 'Tall']], o.aspect, (v) => change((doc) => { doc.options.aspect = v; }), 'Shape'), look, more);
    const n = s.doc.scenes.filter((x) => x.type === 'photo').length;
    h.append(button('Albums and stories', { ic: 'left', cls: 'back', run: () => App.go('albums') }), button(s.title, { cls: 'event-title', title: 'Rename', run: rename }),
      row, el('p', 'muted event-facts', `${clock(total())}, ${photosText(n)} chosen from ${num(Math.max(s.of, n))}`));
  }

  function lookMenu(anchor) {
    const o = s.doc.options;
    const box = el('div', 'options');
    const line = (label, control) => { const r = el('div', 'option', `<span>${label}</span>`); r.append(control); box.append(r); };
    const set = (k) => (v) => change((doc) => { doc.options[k] = v; });
    line('Between photos', segmented([['crossfade', 'Fade'], ['dip', 'Through black'], ['cut', 'Cut']], o.transition, set('transition'), 'Between photos'));
    line('Slow movement', segmented([['kenburns', 'On'], ['none', 'Off']], o.motion, set('motion'), 'Slow movement'));
    line('Places and dates', segmented([[true, 'Show'], [false, 'Hide']], o.captions, (v) => set('captions')(v === true || v === 'true'), 'Places and dates'));
    line('Beside tall photos', segmented([['blur', 'Blurred'], ['black', 'Black']], o.background, set('background'), 'Beside tall photos'));
    line('Video quality', segmented([['720p', 'Standard'], ['1080p', 'High']], o.quality, set('quality'), 'Video quality'));
    const native = window.sgtNative && window.sgtNative.isElectron ? window.sgtNative : null;
    const music = el('span', 'row');
    const drawMusic = () => {
      const path = s.doc.options.musicPath;
      music.innerHTML = '';
      if (path) music.append(el('span', 'music-name', esc(path.split(/[\\/]/).pop())), button('Remove', { cls: 'link', run: () => { set('musicPath')(null); drawMusic(); } }));
      music.append(button(path ? 'Change…' : 'Add music…', { cls: 'btn btn-small', run: attempt(async () => {
        const picked = native ? await native.pickAudio() : await ask({ title: 'Add music', label: 'Full path of a sound file on this computer', value: path || '', confirm: 'Use it' });
        const file = Array.isArray(picked) ? picked[0] : picked;
        if (file) { set('musicPath')(file); drawMusic(); }
      }) }));
    };
    drawMusic();
    line('Music', music);
    popup(anchor, box);
  }

  /* ----------------------------------- the storyboard --------------------------------- */

  const photoIds = () => s.doc.scenes.filter((x) => x.type === 'photo').map((x) => x.photo);

  function board() {
    const host = $('.story-board', root);
    const had = host.contains(document.activeElement);
    host.innerHTML = '';
    s.doc.scenes.forEach((x, i) => {
      const c = el('button', `scene scene-${x.type}`);
      c.type = 'button';
      c.setAttribute('role', 'option');
      c.setAttribute('aria-label', `${i + 1}: ${nameOf(x)}, ${x.seconds} seconds`);
      c.setAttribute('aria-selected', String(i === chosen));
      c.tabIndex = i === chosen ? 0 : -1;
      c.dataset.index = i;
      c.draggable = true;
      if (x.photo) c.append(picture(API.thumb(x.photo)));
      if (x.type === 'map') c.append(el('span', 'scene-words', `${icon('route')}Route`));
      else if (x.type !== 'photo') c.append(el('span', 'scene-words', esc(x.heading || NAMES[x.type])));
      else if (x.note || (x.caption && s.doc.options.captions)) c.append(el('span', 'scene-caption', icon('pin')));
      if (x.photo && s.photos[x.photo] && s.photos[x.photo].missing) c.append(el('span', 'scene-words', 'Can’t be found'));
      c.append(el('span', 'scene-time', `${x.seconds} s`));
      c.addEventListener('click', () => choose(i, true));
      c.addEventListener('dragstart', (e) => { drag = i; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(i)); });
      c.addEventListener('dragend', () => { drag = null; for (const n of host.children) n.classList.remove('drop-before'); });
      c.addEventListener('dragover', (e) => { if (drag === null) return; e.preventDefault(); for (const n of host.children) n.classList.toggle('drop-before', n === c && drag !== i); });
      c.addEventListener('drop', (e) => { e.preventDefault(); if (drag !== null && drag !== i) move(drag, i > drag ? i - 1 : i); });
      host.append(c);
    });
    if (had) focusScene();
  }
  const focusScene = () => { const n = $('.story-board', root).children[chosen]; if (n) { n.focus({ preventScroll: true }); n.scrollIntoView({ block: 'nearest' }); } };
  function choose(i, seek) {
    chosen = Math.max(0, Math.min(i, s.doc.scenes.length - 1));
    [...$('.story-board', root).children].forEach((n, k) => { n.setAttribute('aria-selected', String(k === chosen)); n.tabIndex = k === chosen ? 0 : -1; });
    side();
    if (seek) Player.toScene(chosen);
  }

  /** Everything about the chosen scene. */
  function side() {
    const host = $('.story-side', root);
    const x = s.doc.scenes[chosen];
    host.innerHTML = `<h2>${esc(NAMES[x.type])} <small class="muted">${chosen + 1} of ${s.doc.scenes.length}</small></h2>`;
    const edit = (fn, slow) => change((doc) => fn(doc.scenes[chosen]), undefined, { keepSide: true, slow });
    const field = (label, key, value, placeholder = '') => {
      const f = el('label', 'field', `<span>${label}</span><input type="text" maxlength="200" autocomplete="off" placeholder="${esc(placeholder)}" />`);
      $('input', f).value = value || '';
      $('input', f).addEventListener('input', (e) => edit((sc) => { sc[key] = e.target.value; }, `${key}${x.id}`));
      host.append(f);
    };
    if (x.type === 'photo') {
      const p = s.photos[x.photo] || {};
      const auto = [p.place, p.date].filter(Boolean).join(', ');
      field('Words on this photo', 'note', x.note, x.caption ? auto : 'None');
      if (auto) {
        const c = el('label', 'check', `<input type="checkbox" /> Show ${esc(auto)}`);
        $('input', c).checked = !!x.caption;
        $('input', c).disabled = !!x.note || !s.doc.options.captions;
        $('input', c).addEventListener('change', (e) => { edit((sc) => { sc.caption = e.target.checked; }); side(); });
        host.append(c);
      }
    } else if (x.type !== 'map') { field('Title', 'heading', x.heading); field('Second line', 'sub', x.sub); }
    const time = el('div', 'option', `<span>Seconds</span><span class="speed"><input type="range" min="0.5" max="12" step="0.1" value="${x.seconds}" aria-label="Seconds" /><output>${x.seconds} s</output></span>`);
    $('input', time).addEventListener('input', (e) => { $('output', time).textContent = `${e.target.value} s`; edit((sc) => { sc.seconds = Number(e.target.value); }, `seconds${x.id}`); });
    host.append(time);
    const row = el('div', 'row');
    if (x.photo) row.append(button('Swap photo…', { ic: 'image', run: swap }));
    row.append(button('Move earlier', { ic: 'left', cls: 'icon-btn', iconOnly: true, run: () => move(chosen, chosen - 1) }), button('Move later', { ic: 'right', cls: 'icon-btn', iconOnly: true, run: () => move(chosen, chosen + 1) }),
      button('Remove', { ic: 'trash', cls: 'icon-btn', iconOnly: true, run: () => removeScene(chosen) }));
    host.append(row);
    const add = button('Add…', { ic: 'plus', run: () => menu(add, [
      { label: 'Photos…', ic: 'image', run: addPhotos },
      { label: 'Chapter title', ic: 'edit', run: () => insert({ type: 'chapter', seconds: 2.4, heading: 'New chapter', sub: '', photo: x.photo || photoIds()[0] }) },
      s.hasRoute && !s.doc.scenes.some((q) => q.type === 'map') && { label: 'Route map', ic: 'route', run: () => insert({ type: 'map', seconds: 4 }) },
    ], { align: 'start' }) });
    row.append(add);
  }

  /** Other photos taken around the same time, best first. */
  const others = attempt(async (title, done, many) => {
    const x = s.doc.scenes[chosen];
    const near = x.photo || photoIds()[0];
    const { ids } = await API.get(`/api/stories/${s.id}/alternatives?photo=${near}`);
    if (!ids.length) { toast('Every photo is in the story already'); return; }
    const body = el('div', 'pick-grid');
    const on = new Set();
    const ok = button('Add', { cls: 'btn btn-primary', run: () => { d.close(); done([...on]); } });
    ok.disabled = true;
    const d = dialog({ title, cls: 'wide', body, actions: many ? [button('Cancel', { run: () => d.close() }), ok] : [] });
    ids.forEach((id, i) => {
      const b = button(`Photo ${i + 1}`, { cls: 'pick', iconOnly: true, run: () => {
        if (!many) { d.close(); done([id]); return; }
        if (!on.delete(id)) on.add(id);
        b.setAttribute('aria-pressed', String(on.has(id)));
        ok.disabled = !on.size;
        $('span', ok).textContent = on.size ? `Add ${photosText(on.size)}` : 'Add';
      } });
      b.append(picture(API.thumb(id)));
      body.append(b);
    });
  });
  const swap = () => others('Swap this photo', ([id]) => change((doc) => { doc.scenes[chosen].photo = id; }));
  const addPhotos = () => others('Add photos', (ids) => change((doc) => { doc.scenes.splice(chosen + 1, 0, ...ids.map((photo) => ({ type: 'photo', photo, seconds: 2.5, caption: false }))); chosen++; }), true);
  function insert(scene) { change((doc) => { doc.scenes.splice(chosen + 1, 0, scene); chosen++; }); }
  function move(from, to) {
    if (to < 0 || to >= s.doc.scenes.length || from === to) return;
    change((doc) => { doc.scenes.splice(to, 0, ...doc.scenes.splice(from, 1)); chosen = to; });
  }
  function removeScene(i) {
    if (s.doc.scenes.length < 2) { toast('A story needs at least one scene', true); return; }
    const x = s.doc.scenes[i];
    change((doc) => { doc.scenes.splice(i, 1); });
    toast(`${NAMES[x.type]} removed from the story`, false, { label: 'Undo', run: () => step(undo, redo) });
  }

  /* ------------------------------------ changing it ----------------------------------- */

  const snapshot = () => JSON.stringify({ title: s.title, doc: s.doc });
  let lastSlow = null;
  /** Change the document. Typing in one field counts as one step for undo (`slow`). */
  function change(fn, title, { keepSide = false, slow = null } = {}) {
    if (!slow || lastSlow !== slow) { undo.push(snapshot()); if (undo.length > 60) undo.shift(); redo = []; }
    lastSlow = slow;
    fn(s.doc);
    s.doc.edited = true;
    if (title) s.title = title;
    chosen = Math.max(0, Math.min(chosen, s.doc.scenes.length - 1));
    if (!keepSide) side();
    head();
    board();
    Player.load(s, chosen);
    save(keepSide);
  }
  function step(from, to) {
    const old = from.pop();
    if (!old) return;
    to.push(snapshot());
    lastSlow = null;
    const { title, doc } = JSON.parse(old);
    s.title = title;
    s.doc = doc;
    draw();
    save();
  }
  function save(keepSide = false) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = 0; saving = push(keepSide); }, 500);
  }
  async function push(keepSide) {
    const sent = snapshot();
    const mine = s;
    try {
      const now = await API.send('PUT', `/api/stories/${s.id}`, { title: s.title, doc: s.doc }).then((r) => r.json());
      if (s !== mine) return;
      Object.assign(s.photos, now.photos);
      if (snapshot() !== sent) return; // changed again meanwhile; the next save follows
      now.titles = s.titles;
      s = now;
      board();
      if (!keepSide) side();
      Player.load(s);
    } catch (e) { toast(`Your last change isn’t saved. ${e.message}`, true); }
  }
  async function saved() { if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; saving = push(true); } await saving; }

  const rebuild = attempt(async (length, quiet) => {
    const before = snapshot();
    await saved();
    s = await API.post(`/api/stories/${s.id}/rebuild`, { length: length || undefined });
    if (!quiet) { undo.push(before); redo = []; toast('Photos chosen again', false, { label: 'Undo', run: () => step(undo, redo) }); }
    drawNotice(null);
    draw();
  });

  function keys(e) {
    const typing = e.target.closest('input, textarea');
    if ((e.ctrlKey || e.metaKey) && !typing && ['z', 'y'].includes(e.key.toLowerCase())) { e.preventDefault(); if (e.key.toLowerCase() === 'y' || e.shiftKey) step(redo, undo); else step(undo, redo); return; }
    const onBoard = e.target.closest('.story-board');
    if (e.key === ' ' && (onBoard || e.target.closest('.story-stage'))) { e.preventDefault(); Player.toggle(); return; }
    if (!onBoard) return;
    const by = { ArrowLeft: -1, ArrowRight: 1, Home: -1e6, End: 1e6 }[e.key];
    if (by) { e.preventDefault(); if (e.altKey) move(chosen, chosen + by); else choose(chosen + by, true); focusScene(); }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeScene(chosen); focusScene(); }
  }

  /* -------------------------------------- playing ------------------------------------- */

  const Player = (function () {
    let stage;
    let bar;
    let story = null;
    let starts = [];
    let end = 0;
    let t = 0;
    let playing = false;
    let last = 0;
    let layers = new Map(); // scene index -> element
    let music = null;
    let stills = new Map(); // route scenes, drawn by the server
    let shown = -1;
    let fresh = true; // showing the opening title, not started yet

    function build(host, transport) {
      stage = host;
      bar = transport;
      build.play = button('Play', { ic: 'play', cls: 'icon-btn', iconOnly: true, run: toggle });
      build.play.id = 'storyPlay';
      build.seek = el('input');
      Object.assign(build.seek, { type: 'range', min: 0, step: 0.05, value: 0 });
      build.seek.setAttribute('aria-label', 'Position in the story');
      build.seek.addEventListener('input', () => { pause(); fresh = false; seek(Number(build.seek.value)); });
      build.time = el('span', 'story-time');
      bar.append(build.play, build.seek, build.time, button('Full screen', { ic: 'full', cls: 'icon-btn', iconOnly: true, run: () => (document.fullscreenElement ? document.exitFullscreen() : stage.requestFullscreen()) }));
      stage.addEventListener('click', toggle);
    }

    function load(next, at) {
      story = next;
      const { aspect } = story.doc.options;
      stage.style.aspectRatio = aspect.replace(':', ' / ');
      stage.dataset.aspect = aspect;
      starts = [];
      end = 0;
      for (const x of story.doc.scenes) { starts.push(end); end += x.seconds; }
      build.seek.max = end;
      for (const n of layers.values()) n.remove();
      layers = new Map();
      if (story.id !== build.id) { build.id = story.id; fresh = true; }
      if (fresh && at === undefined) at = 0; else fresh = false;
      if (at !== undefined) t = starts[at] + Math.min(1, story.doc.scenes[at].seconds / 2);
      const path = story.doc.options.musicPath;
      if (path && (!music || music.dataset.path !== path)) { if (music) music.pause(); music = new Audio(`/api/stories/${story.id}/music?v=${encodeURIComponent(path)}`); music.dataset.path = path; music.loop = true; music.preload = 'none'; }
      if (!path && music) { music.pause(); music = null; }
      seek(Math.min(t, end - 0.05));
    }

    function layer(i) {
      if (layers.has(i)) return layers.get(i);
      const x = story.doc.scenes[i];
      const n = el('div', `story-layer layer-${x.type}`);
      const move = el('div', 'story-move');
      n.append(move);
      if (x.type === 'map') {
        const key = `${story.id}/${x.id}/${story.doc.options.aspect}`;
        if (!stills.has(key)) stills.set(key, `/api/stories/${story.id}/still?scene=${encodeURIComponent(x.id)}`);
        move.append(picture(stills.get(key)));
      } else if (x.photo) {
        if (x.type !== 'photo' || story.doc.options.background === 'blur') { const back = picture(API.thumb(x.photo)); back.className = 'story-back'; move.append(back); }
        if (x.type === 'photo') { const p = picture(API.thumb(x.photo, 'PREVIEW')); p.classList.add('story-photo'); move.append(p); }
      }
      if (x.type === 'photo') {
        const p = story.photos[x.photo] || {};
        const words = x.note ? [x.note, ''] : x.caption && story.doc.options.captions ? [p.place, p.date] : null;
        if (words && words.some(Boolean)) n.append(el('div', 'story-caption', `<strong>${esc(words[0] || '')}</strong><span>${esc(words[1] || '')}</span>`));
      } else if (x.type !== 'map') n.append(el('div', 'story-card', `<strong>${esc(x.heading || '')}</strong><span>${esc(x.sub || '')}</span>`));
      stage.append(n);
      layers.set(i, n);
      return n;
    }

    function seek(to) {
      t = Math.max(0, Math.min(to, end));
      let i = starts.length - 1;
      while (i > 0 && starts[i] > t) i--;
      const x = story.doc.scenes[i];
      const prev = story.doc.scenes[i - 1];
      const inside = t - starts[i];
      const how = story.doc.options.transition;
      const black = i === 0 || how === 'dip' || (how !== 'cut' && (x.type === 'chapter' || x.type === 'closing' || (prev && prev.type === 'chapter')));
      const fade = how === 'cut' && i ? 0 : Math.min(black ? 0.9 : FADE, x.seconds * 0.4);
      const f = fade ? Math.min(1, inside / fade) : 1;
      for (const [k, n] of layers) if (k < i - 1 || k > i + 2) { n.remove(); layers.delete(k); }
      const paint = (k, opacity) => {
        const n = layer(k);
        n.style.opacity = opacity;
        n.style.zIndex = k === i ? 2 : 1;
        const scene = story.doc.scenes[k];
        const q = Math.max(0, Math.min(1, (t - starts[k]) / (scene.seconds + FADE)));
        const zoom = story.doc.options.motion === 'none' || scene.type === 'map' ? 1 : 1 + 0.08 * (k % 2 ? 1 - q : q);
        $('.story-move', n).style.transform = `scale(${zoom.toFixed(4)})`;
      };
      const out = i === story.doc.scenes.length - 1 ? Math.min(1, (end - t) / 0.9) : 1;
      if (black) { if (i && f < 0.5) { paint(i - 1, 1 - f * 2); paint(i, 0); } else { paint(i, Math.min(out, i ? f * 2 - 1 : f)); if (i) paint(i - 1, 0); } } else { paint(i, Math.min(out, f)); if (i) paint(i - 1, f < 1 ? 1 : 0); }
      for (const k of [i + 1, i + 2]) if (story.doc.scenes[k]) { layer(k).style.opacity = 0; } // on its way
      build.seek.value = t;
      build.time.textContent = `${clock(t)} / ${clock(end)}`;
      stage.setAttribute('aria-label', `Preview, scene ${i + 1}: ${nameOf(x)}`);
      if (i !== shown) { shown = i; if (playing) { [...$('.story-board', root).children].forEach((n, k) => n.classList.toggle('now', k === i)); } }
    }
    function tick(now) {
      if (!playing) return;
      // Wait for the picture rather than skipping it.
      const pending = [...stage.querySelectorAll('.story-layer')].some((n) => n.style.opacity > 0 && n.querySelector('img:not(.loaded):not(.failed)'));
      if (!pending) t += Math.min(0.1, (now - last) / 1000);
      last = now;
      if (t >= end) { pause(); seek(0); return; }
      seek(t);
      requestAnimationFrame(tick);
    }
    function set(on) {
      playing = on;
      build.play.innerHTML = icon(on ? 'pause' : 'play');
      build.play.setAttribute('aria-label', on ? 'Pause' : 'Play');
      build.play.title = on ? 'Pause' : 'Play';
      if (!on) for (const n of $('.story-board', root).children) n.classList.remove('now');
    }
    function toggle() {
      if (playing) { pause(); return; }
      if (fresh || t >= end - 0.1) t = 0;
      fresh = false;
      set(true);
      shown = -1;
      last = performance.now();
      if (music) { if (Number.isFinite(music.duration) && music.duration) music.currentTime = t % music.duration; music.play().catch(() => toast('The music can’t be played here, but the video may still use it', true)); }
      requestAnimationFrame(tick);
    }
    function pause() { if (!playing) return; set(false); if (music) music.pause(); }
    return { build, load, toggle, pause, seek, toScene: (i) => { pause(); fresh = false; seek(starts[i] + Math.min(1, story.doc.scenes[i].seconds / 2)); }, get time() { return t; }, get playing() { return playing; } };
  })();

  return {
    make,
    show(id) { build(); if (!s || String(s.id) !== id || Story.dirty) { Story.dirty = false; open(id); } },
    hide() { if (root) Player.pause(); if (saveTimer) saved(); clearInterval(poll); Story.dirty = true; },
    refresh() { Story.dirty = true; if (App.view === 'story' && s && !saveTimer && !undo.length) { Story.dirty = false; open(s.id); } },
    get story() { return s; },
    get player() { return Player; },
  };
})();
