'use strict';

/*
 * The shell: which view is showing, the address, jobs running in the background, and
 * settings. Views are objects with show(args), hide() and refresh(); a view that is
 * not on screen only remembers that it is out of date.
 */
const App = (function () {
  const VIEWS = { home: () => Home, timeline: () => Timeline, event: () => EventPage, map: () => MapView, albums: () => Albums, album: () => Albums, slideshow: () => Slideshow, story: () => Story, review: () => Review };
  let route = { view: null, args: [] };
  let stats = null;
  let scope = null; // { ids, title } handed to the map or slideshow instead of the search
  let project = null;
  let homeward = false;

  /* ---------------------------------- Routing --------------------------------- */

  const parse = (hash) => {
    const [view, ...args] = decodeURIComponent((hash || '').replace(/^#/, '')).split('/');
    if (view === 'moments') return { view: 'timeline', args: [] }; // address used by earlier versions
    return VIEWS[view] ? { view, args } : null;
  };
  const go = (address) => { if (location.hash === `#${address}`) follow(); else location.hash = address; };

  function follow() {
    if (!project) return;
    const next = parse(location.hash) || { view: 'home', args: [] };
    const before = route.view && VIEWS[route.view]();
    const view = VIEWS[next.view]();
    if (before && before !== view) before.hide();
    if (scope && !['map', 'slideshow'].includes(next.view)) scope = null;
    route = next;
    const tab = { event: 'timeline', album: 'albums', story: 'albums' }[next.view] || next.view;
    for (const b of document.querySelectorAll('.rail [data-view]')) {
      if (b.dataset.view === tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    }
    for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== `view-${next.view === 'album' ? 'albums' : next.view}`;
    drawScope();
    Prefs.setProject('last', { hash: location.hash.slice(1), q: Search.q });
    view.show(...next.args);
  }

  /** Open the map or slideshow with exactly these photos. */
  function openWith(view, what, options = {}) {
    scope = { ids: what.ids, title: what.title, ...options };
    const view_ = VIEWS[view]();
    if (view_.scopeChanged) view_.scopeChanged();
    go(view);
  }
  function drawScope() {
    const host = $('#scope');
    host.hidden = !scope;
    if (!scope) return;
    host.innerHTML = `<span>Showing <strong>${esc(scope.title)}</strong></span>`;
    host.append(button(Search.q ? 'Show all results' : 'Show all photos', { cls: 'link', run: () => { scope = null; drawScope(); VIEWS[route.view]().scopeChanged(); VIEWS[route.view]().show(); } }));
  }

  /* ---------------------------------- Library --------------------------------- */

  async function loadStats() {
    try {
      const s = await API.stats();
      stats = s;
      $('#libraryCount').textContent = photosText(s.total);
      $('#libraryCount').dataset.total = s.total;
      Filters.reflect();
    } catch (_) { /* shown by whichever view needs it */ }
  }

  const markAll = () => { for (const name of ['home', 'timeline', 'event', 'map', 'albums', 'slideshow', 'story', 'review']) VIEWS[name]().refresh(); };

  /** The search changed: show its results, in place when the view can. */
  function queryChanged(q, quiet) {
    Prefs.setProject('last', { hash: location.hash.slice(1), q });
    if (quiet) return;
    scope = null;
    for (const v of [Timeline, MapView, Slideshow]) v.refresh();
    drawScope();
    if (!['timeline', 'map', 'slideshow'].includes(route.view)) go('timeline');
  }

  /** Reload whatever is on screen, and everything else when it is next opened. */
  async function refreshAll() {
    try { const r = await API.projectsActive(); if (r.project) { project = r.project; API.version = r.project.imageVersion; } } catch (_) { /* keep the old one */ }
    await loadStats();
    markAll();
  }

  function favoritesChanged(ids, on) {
    for (const v of [Timeline, EventPage, Albums]) v.setFavorite(ids, on);
    Home.stale();
    loadStats();
  }

  /** Show a newly opened library, where the user left it. */
  async function openProject(p, { fresh = false } = {}) {
    project = p;
    API.project = p.id || '';
    API.version = p.imageVersion || '';
    connected = true; // until checked, so that another library's drive isn't reported as back
    $('#notice').hidden = true;
    scope = null;
    stats = null;
    Selection.clear();
    if (Viewer.isOpen()) Viewer.close();
    if (route.view) { VIEWS[route.view]().hide(); route = { view: null, args: [] }; }
    Search.reset();
    document.title = `${p.name} – Smart Gallery Timeline`;
    $('#libraryName').textContent = p.name;
    $('#app').hidden = false;
    $('#importBtn').hidden = !!p.linked;
    const active = await API.projectsActive().catch(() => ({}));
    if (active.project) { project = active.project; API.version = active.project.imageVersion; }
    markAll();
    await loadStats();
    const last = Prefs.project('last', {});
    if (last.q && !fresh) await Search.reset(last.q);
    const wanted = parse(location.hash) ? location.hash.slice(1) : last.hash;
    const target = fresh || !parse(wanted) ? (homeward || !stats || !stats.total ? 'timeline' : 'home') : wanted;
    go(target);
    checkConnection();
    API.get('/api/analysis').then((a) => { if (a.running) Analysis.follow(); }).catch(() => {});
  }
  function closeProject() {
    if (route.view) VIEWS[route.view]().hide();
    route = { view: null, args: [] };
    project = null;
    Selection.clear();
    $('#app').hidden = true;
    history.replaceState(null, '', location.pathname);
  }

  /* -------------------------------- Connection -------------------------------- */

  let connected = true;
  async function checkConnection() {
    if (!project) return;
    let now;
    try { ({ connected: now } = await API.get('/api/projects/connection')); } catch (_) { return; }
    const back = now && !connected;
    connected = now;
    const host = $('#notice');
    host.hidden = now;
    if (now) { if (back) { toast('Your photo folder is back'); runScan(() => API.rescan()); } return; }
    host.innerHTML = `${icon('drive')}<span><strong>The photo folder can’t be reached.</strong> You can still look around using saved previews. Connect the drive that holds <span class="path">${esc(project.baseDir)}</span>.</span>`;
    host.append(button('Try again', { run: attempt(async () => { await checkConnection(); if (!connected) toast('Still not there', true); }) }));
    if (project.linked) host.append(button('Find the folder…', { run: () => Projects.reconnect(project) }));
  }

  /* ------------------------------ Background jobs ----------------------------- */

  /*
   * Scans, video exports and copying run on the server against the open library. While
   * any is running the server refuses to switch libraries, so say so here first.
   */
  const busyJobs = new Set(); // 'scan' | 'export' | 'copies'
  function setJobBusy(kind, on) { if (on) busyJobs.add(kind); else busyJobs.delete(kind); }

  /** A line of progress under the top bar. */
  function jobBar(kind, text, cancel) {
    let row = $(`#jobs [data-job="${kind}"]`);
    if (row) row.remove();
    row = el('div', 'job', `<span class="job-text">${esc(text)}</span><span class="bar"><span></span></span>`);
    row.dataset.job = kind;
    if (cancel) {
      const b = button('Stop', { cls: 'btn btn-small', run: () => { b.disabled = true; Promise.resolve(cancel()).catch((e) => { b.disabled = false; toast(e.message, true); }); } });
      row.append(b);
    }
    $('#jobs').append(row);
    return {
      row,
      progress(label, f) { $('.job-text', row).textContent = label; $('.bar', row).classList.toggle('waiting', f === undefined); if (f !== undefined) $('.bar span', row).style.width = `${Math.min(100, f * 100)}%`; },
      remove() { row.remove(); },
    };
  }

  /**
   * Follow a server job's progress stream until it reaches 'complete' / 'fatal' /
   * 'cancelled'. The stream's 'connected' snapshot finalizes a job that ended before we
   * attached. If the stream drops, fall back to polling `statusUrl` so the caller still
   * gets exactly one terminal callback (null if the server is gone).
   */
  function followJob(streamUrl, statusUrl, snapshotKey, onEvent, onFinish) {
    let finished = false;
    let poll = null;
    const es = new EventSource(streamUrl);
    const finish = (evt) => {
      if (finished) return;
      finished = true;
      es.close();
      clearInterval(poll);
      onFinish(evt);
    };
    es.onmessage = (ev) => {
      const evt = JSON.parse(ev.data);
      if (evt.phase === 'connected') {
        const st = evt[snapshotKey];
        if (st && st.running && st.lastEvent) onEvent(st.lastEvent);
        if (st && !st.running && st.terminal) finish(st.terminal);
        return;
      }
      if (['complete', 'fatal', 'cancelled'].includes(evt.phase)) finish(evt); else onEvent(evt);
    };
    es.onerror = () => {
      if (finished || poll) return;
      es.close();
      let failures = 0;
      poll = setInterval(async () => {
        try {
          const st = await API.get(statusUrl);
          failures = 0;
          if (st.running) { if (st.lastEvent) onEvent(st.lastEvent); return; }
          finish(st.terminal || null);
        } catch (_) {
          if (++failures >= 5) finish(null); // server unreachable: stop waiting
        }
      }, 1000);
    };
  }

  /**
   * Start a scan or import with `start`, show how it goes, and reload the views as
   * photos arrive and when it ends.
   */
  async function runScan(start) {
    if (busyJobs.has('scan')) return;
    setJobBusy('scan', true);
    const bar = jobBar('scan', 'Starting…', API.cancelScan);
    // Start first, so that the stream can't replay the end of an earlier scan.
    try { await start(); } catch (e) { toast(e.message, true); setJobBusy('scan', false); bar.remove(); checkConnection(); return; }
    let lastLook = 0;
    let wasEmpty = !stats || !stats.total;
    followJob('/api/scan/stream', '/api/scan/status', 'scanState', (evt) => {
      if (evt.phase === 'discovery') bar.progress(evt.found ? `Looking for photos… ${num(evt.found)} found` : 'Looking for photos…');
      else if (evt.phase === 'copy') bar.progress(`Copying ${num(evt.attempted)} of ${num(evt.total)}`, evt.attempted / Math.max(1, evt.total));
      else if (evt.phase === 'ingest') bar.progress(`Adding ${num(evt.processed)} of ${num(evt.total)}`, evt.processed / Math.max(1, evt.total));
      else if (evt.phase === 'purge') bar.progress('Checking for removed photos…');
      else if (evt.phase === 'rollups') bar.progress('Finishing up…', 1);
      // Show photos as they come in: the first ones at once, then now and then.
      if (evt.phase === 'batch' && (wasEmpty || performance.now() - lastLook > 15000)) { wasEmpty = false; lastLook = performance.now(); refreshAll(); }
    }, (evt) => {
      setJobBusy('scan', false);
      bar.remove();
      if (!evt) { toast('Lost contact with the scan. Use Look for changes to see its result.', true); return; }
      if (evt.phase === 'fatal') { toast(`Stopped: ${evt.message || 'something went wrong'}`, true); refreshAll(); return; }
      const s = evt.summary || {};
      report(s);
      if (s.heldBack) askAboutMissing(s.heldBack);
      refreshAll();
      API.get('/api/analysis').then((a) => { if (a.running) Analysis.follow(); }).catch(() => {});
    });
  }

  function report(s) {
    const bits = [];
    const add = (n, word) => { if (n) bits.push(`${num(n)} ${word}`); };
    add(s.added, 'new');
    add(s.updated, 'updated');
    add(s.moved, 'moved');
    add(s.missing, 'no longer found');
    add(s.skippedDuplicate, 'already here');
    add(s.copyFailed, 'couldn’t be copied');
    add(s.failed, 'couldn’t be read');
    add((s.unreachable || []).length, 'folders couldn’t be opened');
    toast(`${s.cancelled ? 'Stopped' : 'Up to date'}${bits.length ? `: ${bits.join(', ')}` : ''}`, !!(s.copyFailed || s.failed));
  }

  /** Many photos vanished at once: more likely an unplugged drive than a clean-up. */
  function askAboutMissing(n) {
    const row = el('div', 'job', `<span>${photosText(n)} couldn’t be found. If a drive is disconnected, reconnect it and look again. Nothing has been removed.</span>`);
    row.append(button('Keep them', { cls: 'btn btn-small', run: () => row.remove() }),
      button('I deleted them', { cls: 'btn btn-small', run: () => { row.remove(); runScan(() => API.rescan({ confirmMissing: true })); } }));
    $('#jobs').append(row);
  }

  /* --------------------------------- Settings --------------------------------- */

  async function settings() {
    const analysis = await API.get('/api/analysis').catch(() => null);
    const body = el('div', 'settings');
    const line = (title, note, control) => { const r = el('div', 'setting', `<div><strong>${title}</strong>${note ? `<p class="muted">${note}</p>` : ''}</div>`); r.append(control); body.append(r); };
    line('Theme', '', segmented([['system', 'System'], ['light', 'Light'], ['dark', 'Dark']], Prefs.get('theme'), (v) => Prefs.set('theme', v), 'Theme'));
    if (analysis) {
      const about = `The app can look at your photos to find similar, duplicate and blurry ones and to choose better photos for stories. It works on this computer, sends nothing anywhere and never changes, hides or deletes a photo. ${analysis.analysed ? `${num(analysis.analysed)} of ${photosText(analysis.total)} looked at, ${analysis.bytes < 1e6 ? `${Math.ceil(analysis.bytes / 1000)} KB` : `${(analysis.bytes / 1e6).toFixed(1)} MB`} stored. ` : ''}`;
      const box = el('div', 'setting-stack');
      box.append(segmented([['off', 'Off'], ['ask', 'When needed'], ['auto', 'In background']], analysis.mode, attempt(async (mode) => { const now = await API.post('/api/analysis/mode', { mode }); if (now.running) Analysis.follow(); Review.refresh(); }), 'Photo analysis'));
      if (analysis.analysed) box.append(button('Delete analysis data', { cls: 'link', run: attempt(async () => { await API.del('/api/analysis'); d.close(); Review.refresh(); toast('Analysis data deleted. Your photos and choices are unchanged.'); }) }));
      line('Photo analysis', about, box);
      body.lastElementChild.classList.add('tall');
    }
    line('Hidden from Home', 'Photos, dates and sections you chose not to see on Home.', button('Review', { run: () => { d.close(); Home.manageHidden(); } }));
    line('Hidden from the library', 'Photos you hid everywhere. Their files are untouched.', button('Review', { run: attempt(async () => { d.close(); await reviewHidden(); }) }));
    const where = project.linked
      ? `Your photos stay in <span class="path">${esc(project.baseDir)}</span> and are not changed. The catalog (albums, tags and previews) is in <span class="path">${esc(project.catalogDir)}</span>.`
      : `Photos and their catalog are in <span class="path">${esc(project.baseDir)}</span>. Copy that folder to back up everything.`;
    line('This library', where, button('Switch library', { run: () => { d.close(); switchLibrary(); } }));
    const d = dialog({ title: 'Settings', body });
  }

  async function reviewHidden() {
    const { ids } = await API.get('/api/photos/hidden');
    if (!ids.length) { toast('No photos are hidden'); return; }
    const body = el('div', 'hidden-list');
    const d = dialog({ title: `${photosText(ids.length)} hidden`, body, actions: [button('Show them all again', { cls: 'btn btn-primary', run: attempt(async () => { await API.post('/api/photos/hide', { ids, hidden: false }); d.close(); refreshAll(); }) })] });
    for (const id of ids.slice(0, 200)) {
      const b = button('Show again', { cls: 'hidden-photo', run: attempt(async () => { await API.post('/api/photos/hide', { ids: [id], hidden: false }); b.remove(); refreshAll(); }) });
      b.prepend(picture(API.thumb(id)));
      body.append(b);
    }
  }

  function switchLibrary() {
    if (busyJobs.size) { toast('Wait for the current job to finish before switching libraries', true); return; }
    Projects.showLauncher(true);
  }

  function libraryMenu() {
    const anchor = $('#libraryBtn');
    const scanning = busyJobs.has('scan');
    menu(anchor, [
      !project.linked && { label: 'Add photos…', ic: 'plus', disabled: scanning, run: () => Projects.importDialog() },
      { label: 'Review photos…', ic: 'check', note: 'Similar, duplicate and blurry photos', run: () => go('review') },
      { label: 'Look for changes', ic: 'refresh', disabled: scanning, run: () => runScan(() => API.rescan()) },
      '-',
      { label: 'Switch library…', ic: 'folder', run: switchLibrary },
      { label: 'Settings', ic: 'gear', run: settings },
    ], { align: 'start' });
  }

  /* ----------------------------------- Start ---------------------------------- */

  async function init() {
    for (const b of document.querySelectorAll('[data-icon]')) b.insertAdjacentHTML('afterbegin', icon(b.dataset.icon));
    for (const b of document.querySelectorAll('.rail [data-view]')) b.addEventListener('click', () => go(b.dataset.view));
    $('#libraryBtn').addEventListener('click', libraryMenu);
    $('#settingsBtn').addEventListener('click', settings);
    $('#importBtn').addEventListener('click', () => Projects.importDialog());
    $('#filterBtn').addEventListener('click', () => Filters.toggle());
    $('#filterClose').addEventListener('click', () => Filters.toggle(false));
    $('#filters').hidden = !Prefs.get('drawer');
    $('#filterBtn').setAttribute('aria-expanded', String(Prefs.get('drawer')));
    Search.init();
    Actions.initBar();
    Projects.init();
    window.addEventListener('hashchange', follow);
    window.addEventListener('focus', () => { if (!connected) checkConnection(); });
    const { project: open } = await API.projectsActive().catch(() => ({ project: null }));
    if (open) await openProject(open); else await Projects.showLauncher();
    const photo = Number(new URLSearchParams(location.search).get('photo'));
    if (photo && project) Viewer.open(photo, [photo]);
  }
  document.addEventListener('DOMContentLoaded', init);

  return {
    go, openWith, queryChanged, loadStats, refreshAll, favoritesChanged, openProject, closeProject, checkConnection, followJob, jobBar, setJobBusy, runScan, settings,
    get stats() { return stats; }, get scope() { return scope; }, get view() { return route.view; }, get project() { return project; },
    busy: () => busyJobs.size > 0,
    viewerOpen: () => Viewer.isOpen(),
    /** Ids the current view shows, for "select all"; null where that makes no sense. */
    visibleIds: () => { const v = route.view && VIEWS[route.view](); return v && v.ids ? v.ids() : null; },
  };
})();
