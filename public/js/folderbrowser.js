'use strict';

/*
 * In-app host folder explorer for the New / Open project flows. Replaces the old
 * typed-path prompts: browse quick-access + drives, drill into folders, create a
 * folder, and (new mode) name the project — all in one modal. `choose()` returns
 * a Promise that resolves to { baseDir, name? } or null when cancelled.
 */
(function () {
  function basename(p) {
    const parts = String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/);
    return parts[parts.length - 1] || String(p || '');
  }

  let state = null; // { mode, cur, resolve } | null — one object per open modal session
  let navSeq = 0;   // latest navigate() wins; older listings are dropped

  function close(result) {
    if ($('#folderModal').open) $('#folderModal').close();
    const r = state && state.resolve;
    state = null;
    if (r) r(result || null);
  }

  function setConfirmEnabled() {
    const btn = $('#fbConfirm');
    if (!state || !state.cur || !state.cur.path) { btn.disabled = true; return; }
    // Opening requires an actual project folder; creating works anywhere.
    btn.disabled = state.mode === 'open' ? !state.cur.isProject : false;
  }

  function renderPlaces(places) {
    const host = $('#fbPlaces');
    host.innerHTML = '';
    for (const [label, kind] of [['Quick access', 'shortcut'], ['Drives', 'drive']]) {
      const items = (places || []).filter((p) => p.kind === kind);
      if (!items.length) continue;
      const h = document.createElement('div');
      h.className = 'fb-places-h';
      h.textContent = label;
      host.appendChild(h);
      for (const it of items) {
        const b = document.createElement('button');
        b.className = 'fb-place';
        b.textContent = it.name;
        b.title = it.path;
        b.addEventListener('click', () => navigate(it.path));
        host.appendChild(b);
      }
    }
  }

  function renderList(data) {
    const host = $('#fbList');
    host.innerHTML = '';
    if (data.path) {
      const up = document.createElement('button');
      up.className = 'fb-row fb-up';
      up.innerHTML = `${icon('up')}<span class="fb-name">Up one level</span>`;
      up.addEventListener('click', () => navigate(data.parent)); // null -> This PC
      host.appendChild(up);
    }
    if (!data.entries.length && data.path) {
      const empty = document.createElement('div');
      empty.className = 'fb-empty';
      empty.textContent = 'No sub-folders here.';
      host.appendChild(empty);
    }
    for (const ent of data.entries) {
      const row = document.createElement('button');
      row.className = 'fb-row';
      row.innerHTML =
        `${icon('folder')}<span class="fb-name">${esc(ent.name)}</span>` +
        (ent.isProject ? '<span class="fb-badge">Library</span>' : '');
      row.addEventListener('click', () => navigate(ent.path));
      host.appendChild(row);
    }
  }

  async function navigate(p) {
    const session = state;
    if (!session) return;
    const seq = ++navSeq;
    // Until the new folder is shown, confirming would choose the previous one.
    session.cur = null;
    setConfirmEnabled();
    const typed = $('#fbPath').value;
    // A response is stale if the modal closed/reopened or the user clicked on.
    const stale = () => state !== session || seq !== navSeq;
    try {
      const data = await API.fsList(p || '');
      if (stale()) return;
      state.cur = data;
      if ($('#fbPath').value === typed) $('#fbPath').value = data.path || ''; // else a path is being typed
      renderPlaces(data.places);
      renderList(data);
      countPhotos(data.path, stale);

      let sel;
      if (!data.path) sel = 'Pick a drive or quick-access folder to begin.';
      else if (state.mode === 'open' && !data.isProject) sel = 'This folder is not a library. Go back and choose Browse a folder to look at it.';
      else sel = data.path;
      $('#fbSelected').textContent = sel;
      $('#fbSelected').classList.toggle('fb-warn', state.mode === 'open' && !!data.path && !data.isProject);

      if (['new', 'link'].includes(state.mode) && data.path) {
        const nameInput = $('#fbProjName');
        if (!nameInput.dataset.touched) nameInput.value = basename(data.path);
      }
      setConfirmEnabled();
    } catch (e) {
      if (!stale()) toast(e.message, true);
    }
  }

  /** Say how many photos a folder holds, so it is clear it is the right one. */
  async function countPhotos(folder, stale) {
    const host = $('#fbCount');
    host.textContent = '';
    if (!folder || state.mode === 'pick' || state.mode === 'open') return;
    host.textContent = 'Counting photos…';
    try {
      const r = await API.get('/api/fs/count' + API.qs({ path: folder }));
      if (!stale()) host.textContent = r.count ? `${r.capped || r.timedOut ? 'More than ' : ''}${photosText(r.count)} in here` : 'No photos in here yet';
    } catch (_) { if (!stale()) host.textContent = ''; }
  }

  async function mkdir() {
    if (!state || !state.cur || !state.cur.path) { toast('Choose a location first.', true); return; }
    const name = $('#fbNewFolder').value.trim();
    if (!name) { toast('Enter a folder name.', true); return; }
    const session = state;
    try {
      const r = await API.fsMkdir(state.cur.path, name);
      if (state !== session) return; // modal closed meanwhile
      $('#fbNewFolder').value = '';
      await navigate(r.path); // jump into the folder we just made
    } catch (e) { toast(e.message, true); }
  }

  function confirm() {
    if (!state || !state.cur || !state.cur.path) return;
    const baseDir = state.cur.path;
    if (['new', 'link'].includes(state.mode)) {
      const name = $('#fbProjName').value.trim() || basename(baseDir);
      close({ baseDir, name });
    } else {
      close({ baseDir });
    }
  }

  // Land somewhere useful: Home if present, else the first drive, else This PC.
  async function landSomewhereUseful() {
    const seq = ++navSeq;
    try {
      const root = await API.fsList('');
      if (seq !== navSeq || $('#fbPath').value) return; // a folder was chosen or typed meanwhile
      const home = (root.places || []).find((p) => p.name === 'Home') ||
                   (root.places || []).find((p) => p.kind === 'drive');
      return navigate(home ? home.path : '');
    } catch (_) {
      if (seq === navSeq) navigate('');
    }
  }

  let wired = false;
  function wire() {
    if (wired) return; wired = true;
    $('#fbClose').addEventListener('click', () => close(null));
    $('#fbCancel').addEventListener('click', () => close(null));
    $('#fbConfirm').addEventListener('click', confirm);
    $('#fbGo').addEventListener('click', () => navigate($('#fbPath').value.trim()));
    $('#fbPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') navigate($('#fbPath').value.trim()); });
    $('#fbMkdir').addEventListener('click', mkdir);
    $('#fbNewFolder').addEventListener('keydown', (e) => { if (e.key === 'Enter') mkdir(); });
    $('#fbProjName').addEventListener('input', (e) => { e.target.dataset.touched = '1'; });
    $('#folderModal').addEventListener('mousedown', (e) => { if (e.target.id === 'folderModal') close(null); });
    $('#folderModal').addEventListener('cancel', (e) => { e.preventDefault(); close(null); }); // Escape
  }

  /**
   * Open the folder explorer.
   *   opts = { mode: 'open' | 'new', title?, subtitle?, start? }
   * Resolves to { baseDir, name? } or null if cancelled.
   */
  function choose(opts = {}) {
    wire();
    // open: an existing library · new: make one · link: browse where it is · pick: any folder
    const mode = ['new', 'link', 'pick'].includes(opts.mode) ? opts.mode : 'open';
    // Re-opened while open (e.g. a double click): settle the earlier caller as
    // cancelled rather than leaving its promise pending forever.
    if (state) { const prev = state.resolve; state = null; prev(null); }
    return new Promise((resolve) => {
      state = { mode, cur: null, resolve };
      $('#fbTitle').textContent = opts.title || (mode === 'new' ? 'Where should the library go?' : 'Open a library');
      $('#fbSubtitle').textContent = opts.subtitle || (mode === 'new'
        ? 'Photos you add are copied into this folder.'
        : 'Choose a folder that already holds a Smart Gallery library.');
      $('#fbNewRow').hidden = !['new', 'pick'].includes(mode);
      $('#fbNameRow').hidden = mode !== 'new' && mode !== 'link';
      $('#fbConfirm').textContent = opts.confirm || (mode === 'new' ? 'Create library here' : 'Open this folder');
      const nameInput = $('#fbProjName');
      nameInput.value = ''; delete nameInput.dataset.touched;
      $('#fbNewFolder').value = '';
      $('#fbPath').value = '';
      $('#fbConfirm').disabled = true;
      $('#fbSelected').textContent = '';
      $('#folderModal').showModal();
      if (opts.start) navigate(opts.start);
      else landSomewhereUseful();
    });
  }

  window.FolderBrowser = { choose };
})();
