'use strict';

/* Finding photos by what they show: setting it up, how it is going, and the results. */

const Discovery = (function () {
  let timer = 0;
  const mb = (bytes) => `${Math.max(1, Math.round(bytes / 1e6))} MB`;

  /** Show the download, then the reading of the photos, under the top bar until both have ended. */
  function follow() {
    clearInterval(timer);
    let bar = null;
    let kind = null;
    let quiet = 0;
    const show = (now, cancel) => { if (kind !== now) { if (bar) bar.remove(); bar = App.jobBar('discovery', '', cancel); kind = now; } };
    const look = async () => {
      let s;
      try { s = await API.get('/api/discovery'); } catch (_) { return; }
      const { downloading: d, last } = s.model;
      if (d) {
        show('download', () => API.post('/api/discovery/cancel'));
        bar.progress(`Downloading: ${mb(d.done)} of ${mb(d.total)}`, d.done / d.total);
      } else if (s.running) {
        show('read', () => API.post('/api/discovery/pause'));
        const waits = { analysis: 'the photo analysis', scan: 'the scan', video: 'your video', copies: 'copying' }[s.job.waiting];
        bar.progress(waits ? `Reading what your photos show: waiting for ${waits}` : `Reading what your photos show: ${num(s.job.done)} of ${num(s.job.total)}`, s.job.done / Math.max(1, s.job.total));
      } else {
        if (kind === 'download' && s.model.installed && ++quiet < 4) return; // reading starts in a moment
        clearInterval(timer);
        if (bar) bar.remove();
        if (kind === 'download' && last && last.ended === 'failed') toast(last.message, true);
        else if (kind === 'read' && s.last && s.last.ended === 'failed') toast(s.last.message, true);
        else if (kind === 'read' && s.last && s.last.ended === 'complete') toast('You can now search for what photos show, like “snowy mountains”');
        else if (kind === 'read' && s.mode === 'paused') toast('Paused. Continue in Settings.');
        Found.refresh();
      }
    };
    timer = setInterval(look, 1000);
    look();
  }

  /** Everything the user should know before agreeing to the download. */
  const setUp = attempt(async () => {
    const s = await API.get('/api/discovery');
    if (s.model.installed) { await API.post('/api/discovery/start'); follow(); return; }
    const { model } = s;
    const d = dialog({
      title: 'Find photos by what they show',
      body: el('div', 'stack', `<p>Search for “sunset over the sea” or “birthday cake” without ever having tagged those photos.</p>
        <p>This needs a download of ${mb(model.bytes)}, once, from ${model.from.map(esc).join(' and ')}. After that it works offline. Your photos are read on this computer and are never sent anywhere.</p>
        <p>Reading ${photosText(s.total)} takes about ${duration(s.total / 25)} in the background. You can pause it, and delete everything again in Settings.</p>
        <p class="muted small">${esc(model.name)}. ${model.licences.map((l) => `${esc(l.what)}: ${esc(l.licence)} licence`).join('. ')}.</p>`),
      actions: [button('Not now', { run: () => d.close() }), button(`Download ${mb(model.bytes)}`, { ic: 'download', cls: 'btn btn-primary', run: attempt(async () => { d.close(); await API.post('/api/discovery/download', { agreed: true }); follow(); }) })],
    });
  });
  const duration = (s) => (s < 90 ? 'a minute' : s < 5400 ? `${Math.round(s / 60)} minutes` : `${Math.round(s / 3600)} hours`);

  /** The part of Settings about it. `close` closes the dialog it is in. */
  function setting(s, line, close) {
    const box = el('div', 'setting-stack');
    const { model } = s;
    const act = (label, run, cls = 'btn') => button(label, { cls, run: attempt(async () => { close(); await run(); }) });
    const words = ['Search for what is in a picture, like “boats on a lake”. Works on this computer; photos are never sent anywhere, and nothing found this way becomes a tag.'];
    if (!model.installed) {
      words.push(model.downloading ? 'The download is under way.' : `Needs a download of ${mb(model.bytes)} first.`);
      box.append(act(model.downloading ? 'Show progress' : 'Set up…', () => (model.downloading ? follow() : setUp()), 'btn btn-primary'));
      if (s.described) words.push(`${num(s.described)} photos in this library were read before.`);
    } else {
      words.push(s.described ? `${num(s.described)} of ${photosText(s.total)} read, ${mb(s.dataBytes)} stored.` : 'Your photos in this library haven’t been read yet.');
      if (s.running) box.append(act('Pause', () => API.post('/api/discovery/pause')));
      else if (s.described < s.total || s.mode !== 'on') box.append(act(s.described ? 'Continue' : 'Read my photos', async () => { await API.post('/api/discovery/start'); follow(); }, 'btn btn-primary'));
      else box.append(el('span', 'muted', 'Up to date'));
    }
    if (model.installed || s.described) {
      box.append(act('Delete…', async () => {
        const body = el('div', 'stack', '<p>Your photos, tags and albums stay as they are.</p>');
        const d = dialog({ title: 'Delete what this search needs', body });
        const row = el('div', 'row');
        const del = (query, done) => attempt(async () => { d.close(); await API.del(`/api/discovery${query}`); Found.refresh(); toast(done); });
        if (s.described) row.append(button('What was read in this library', { run: del('', 'Deleted. Read the photos again at any time.') }));
        if (model.installed) row.append(button('That and the download', { run: del('?model=1', 'Deleted. Searching for places, dates and tags works as before.') }));
        body.append(row);
      }, 'link'));
    }
    line('Find by what photos show', words.join(' '), box);
  }
  return { follow, setUp, setting };
})();

const Found = (function () {
  let root;
  let grid;
  let q = '';
  let seq = 0;
  let dirty = true;
  let result = null;

  function build() {
    if (root) return;
    root = $('#view-found');
    root.innerHTML = '<div class="scroller" id="foundPage"><header class="event-head"></header></div>';
    grid = new PhotoGrid($('#foundPage'), {
      onOpen: (id, ids) => Viewer.open(id, ids, { onLeave: (last) => { const i = grid.indexOf(last); if (i >= 0) grid.setFocus(i); } }),
      header: (s) => {
        const text = el('div', 'section-text');
        text.append(el('span', 'section-title', esc(s.title)), el('span', 'section-sub', esc(s.note)));
        return [text];
      },
    });
  }

  /** Lists of ids under their headings. */
  async function fill(parts) {
    const mine = seq;
    const all = parts.flatMap((p) => p.ids);
    const photos = all.length ? await API.photos(all) : [];
    if (mine !== seq) return;
    const known = new Map(photos.map((p) => [p.id, p]));
    const sections = parts.map((p) => ({ ...p, ids: p.ids.filter((id) => known.has(id)) })).filter((p) => p.ids.length);
    const ids = sections.flatMap((p) => p.ids);
    grid.setData({
      ids, shapes: ids.map((id) => { const p = known.get(id); return Math.round((100 * (p.width || 3)) / (p.height || 2)); }),
      favorites: ids.filter((id) => known.get(id).favorite), sections: sections.map((p) => ({ title: p.title, note: p.note, count: p.ids.length })),
    });
  }

  async function load() {
    const mine = ++seq;
    const h = $('.event-head', root);
    for (const e of root.querySelectorAll('.empty, .notice')) e.remove();
    h.innerHTML = `<h1 class="event-title">${esc(q)}</h1><p class="muted event-facts" role="status">Looking through your photos…</p>`;
    grid.setData({ ids: [], shapes: [] });
    let r;
    try { r = await API.get(`/api/search/visual${API.qs({ q })}`); } catch (e) {
      if (mine !== seq) return;
      $('.event-facts', h).textContent = '';
      $('#foundPage').append(emptyState({ ic: 'search', title: 'That didn’t work', text: `${e.message} Places, dates and tags can still be searched.`, actions: [button('Try again', { cls: 'btn btn-primary', run: load })] }));
      return;
    }
    if (mine !== seq) return;
    dirty = false;
    result = r;
    if (r.state === 'exact') { attempt(Search.apply)(q); return; }
    if (r.state === 'language') {
      $('.event-facts', h).textContent = '';
      $('#foundPage').append(emptyState({ ic: 'search', title: 'Describe it in English', text: 'Looking for what photos show only understands English words, like “a boat on a lake”. Places, dates, tags and names can be searched as you write them.' }));
      return;
    }
    if (r.state !== 'ok') {
      $('.event-facts', h).textContent = '';
      $('#foundPage').append(emptyState({ ic: 'image', title: 'Find photos by what they show', text: r.state === 'missing' ? 'This needs a small download first. Your photos stay on this computer.' : 'The photos in this library have to be read first. That happens on this computer.', actions: [button(r.state === 'missing' ? 'See what it needs' : 'Read my photos', { cls: 'btn btn-primary', run: Discovery.setUp })] }));
      return;
    }
    h.innerHTML = '';
    const n = r.strong.length + r.possible.length;
    const row = el('div', 'row');
    if (r.strong.length > 1) row.append(button(`Select the ${num(r.strong.length)} surest`, { ic: 'check', run: () => { Selection.clear(); Selection.set(r.strong); } }));
    if (r.exact) row.append(button(`${photosText(r.exact)} with these words`, { ic: 'search', title: 'Photos whose place, date, tag or name matches exactly', run: () => attempt(Search.apply)(q) }));
    h.append(el('h1', 'event-title', esc(r.words)), row,
      el('p', 'muted event-facts', `${r.filter ? `Among ${photosText(r.compared)} matching ${esc(r.filter)}. ` : `Among ${photosText(r.compared)}. `}${n ? 'Judged by the pictures alone, so some will be wrong.' : ''}`));
    if (r.rejected) $('.event-facts', h).append(` ${photosText(r.rejected)} you marked “Not this” ${r.rejected === 1 ? 'is' : 'are'} left out. `, button('Show again', { cls: 'link', run: attempt(async () => { await API.post('/api/search/visual/irrelevant', { q, undo: true }); load(); }) }));
    if (r.described < r.total) h.after(el('div', 'notice quiet', `<span>${num(r.described)} of ${photosText(r.total)} have been read so far, so more may turn up.</span>`));
    if (!n) {
      const e = emptyState({ ic: 'search', title: 'No confident match', text: `None of these photos clearly shows “${r.words}”. It may not be there, or be small or hard to make out. English words work best.`,
        actions: r.nearest.length ? [button('Show the closest anyway', { run: () => { e.remove(); fill([{ title: 'Closest, but probably something else', note: 'The nearest among your photos, nearest first', ids: r.nearest }]); } })] : [] });
      $('#foundPage').append(e);
      return;
    }
    await fill([{ title: `Looks like “${r.words}”`, note: `${photosText(r.strong.length)}, surest first`, ids: r.strong }, { title: `Might be “${r.words}”`, note: `${photosText(r.possible.length)}. The app isn’t sure about these, so expect mistakes`, ids: r.possible }]);
  }

  return {
    open(text) { App.go(`found/${encodeURIComponent(text)}`); },
    show(...args) { build(); const next = args.join('/'); if (next !== q || dirty) { if (next !== q) $('#foundPage').scrollTop = 0; q = next; load(); } },
    hide() { seq++; dirty = true; },
    refresh() { dirty = true; if (App.view === 'found') load(); },
    /** Leave these out of this search from now on. Holds for the same words only. */
    notThis: attempt(async (ids) => {
      await API.post('/api/search/visual/irrelevant', { q, ids });
      Selection.clear();
      const top = $('#foundPage').scrollTop;
      await load();
      $('#foundPage').scrollTop = top;
      toast(`${photosText(ids.length)} left out of this search`, false, { label: 'Undo', run: attempt(async () => { await API.post('/api/search/visual/irrelevant', { q, ids, undo: true }); load(); }) });
    }),
    setFavorite(ids, on) { if (grid) grid.setFavorite(ids, on); },
    ids: () => (grid ? grid.data.ids : null),
    get result() { return result; },
  };
})();

/* Copies of the catalog: everything the user made, apart from the photos themselves. */
const Backups = (function () {
  const KIND = { manual: 'Made by you', auto: 'Weekly backup', upgrade: 'Before an update of the app', before: 'Before another backup was put back', copy: 'A copy of the library' };
  const when = (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const many = (n, one, more) => `${num(n)} ${n === 1 ? one : more}`;
  const contents = (b) => (b.damaged ? 'Can’t be read' : [photosText(b.photos), many(b.favorites, 'favorite', 'favorites'), many(b.albums, 'album', 'albums'), `${num(b.tags)} tagged`, many(b.stories, 'story', 'stories')].join(', '));

  /** `lost`: there is nothing to go back from. */
  const putBack = (baseDir, b, close, lost) => attempt(async () => {
    if (App.busy()) { toast('Wait for the current job to finish first', true); return; }
    if (!(await confirmBox({ title: `Go back to ${when(b.at)}?`, message: 'Albums, tags, favorites, hidden photos and stories become what they were then. Your photo files aren’t touched. ' + (lost ? 'Whatever is left of the lost one is kept.' : 'What you have now is kept as a backup, so you can change your mind.'), confirm: 'Put it back' }))) return;
    const r = await API.post('/api/projects/restore', { baseDir, name: b.name, file: b.file });
    close();
    $('#launcher').hidden = true;
    await App.openProject(r.project);
    toast('The backup is back in place');
    App.runScan(() => API.rescan()); // photos added since then
  });
  function list(items, baseDir, close, lost) {
    const box = el('div', 'backup-list');
    for (const b of items) {
      const row = el('div', 'setting', `<div><strong>${esc(when(b.at))}</strong><p class="muted">${esc(KIND[b.kind])}. ${esc(contents(b))}${b.file && b.library ? `. From “${esc(b.library)}”` : ''}</p></div>`);
      const go = button('Put back…', { cls: 'btn btn-small', run: putBack(baseDir, b, close, lost) });
      go.disabled = !b.usable;
      row.append(go);
      box.append(row);
    }
    return box;
  }

  const open = attempt(async () => {
    const { backups, folder } = await API.get('/api/backups');
    const body = el('div', 'stack', `<p>A backup holds your albums, tags, favorites, hidden photos and stories. It doesn’t hold the photos: copy those to another drive yourself. One is made every week and before each update; the last few are kept.</p>
      <p class="muted small">They are in <span class="path">${esc(folder)}</span>. Copy that folder to another drive to be safe if this one fails.</p>`);
    const d = dialog({ title: 'Backups', cls: 'wide', body, actions: [button('Back up now', { cls: 'btn btn-primary', run: attempt(async (e) => { const b = e.currentTarget; b.disabled = true; try { await API.post('/api/backups'); } finally { b.disabled = false; } d.close(); toast('Backed up'); open(); }) })] });
    body.append(backups.length ? list(backups, App.project.baseDir, () => d.close()) : el('p', '', 'There are none yet.'));
  });

  /** The catalog is damaged or gone: say so, and offer every way on. Nothing happens by itself. */
  async function rescue(baseDir, error) {
    const { backups } = await API.get(`/api/projects/backups${API.qs({ baseDir })}`).catch(() => ({ backups: [] }));
    const lost = error.code === 'CATALOG_MISSING';
    const usable = backups.filter((b) => b.usable);
    const body = el('div', 'stack', `<p>${esc(lost ? error.message : 'The file with your albums, tags and stories is damaged. Your photos are not affected.')}</p>
      <p class="muted">${lost ? 'Has it been deleted or moved? Look in the Recycle Bin, or connect the drive it is on, and try again.' : 'It is kept, whatever you choose here.'} It belongs to <span class="path">${esc(baseDir)}</span>.</p>`);
    const close = () => d.close();
    const found = el('div', 'stack');
    const show = (items, title, none) => { found.innerHTML = `<h3>${esc(title)}</h3>`; found.append(items.length ? list(items, baseDir, close, true) : el('p', '', esc(none))); };
    show(usable, 'Go back to a backup', 'This library has no backup of its own.');
    const ways = el('div', 'row');
    ways.append(
      button('Look for a backup in another folder…', { ic: 'folder', run: attempt(async () => {
        const c = await FolderBrowser.choose({ mode: 'pick', title: 'Where is the backup?', subtitle: 'Choose a copy of the backups folder, or of the whole library. It is only read.', confirm: 'Look here' });
        if (!c) return;
        const r = await API.get(`/api/projects/backups${API.qs({ baseDir, from: c.baseDir })}`);
        show(r.backups.filter((b) => b.usable), `Backups in ${c.baseDir}`, 'There is no backup in that folder that can be used.');
      }) }),
      button('Try again', { run: () => { close(); Projects.openAt(baseDir); } }),
      button('Start again from the photos…', { run: attempt(async () => {
        if (!(await confirmBox({ title: 'Start again from the photos?', message: 'The photos in the folder are read again. Albums, favorites, tags, event names, hidden photos and stories you made in the app are not there any more. Your photo files aren’t touched.', confirm: 'Start again' }))) return;
        const r = await API.post('/api/projects/start-again', { baseDir, confirmed: true });
        close();
        $('#launcher').hidden = true;
        await App.openProject(r.project, { fresh: true });
        App.runScan(() => API.rescan());
      }) }));
    body.append(found, ways);
    const d = dialog({ title: lost ? 'This library’s catalog is missing' : 'This library can’t be opened', cls: 'wide', body });
  }
  return { open, rescue };
})();
