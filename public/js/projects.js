'use strict';

/*
 * The first screen (which library to open, or how to start one) and adding photos.
 * In the desktop app the system's own pickers are used; in a browser, the app's
 * folder browser.
 */
const Projects = (function () {
  const native = () => (window.sgtNative && window.sgtNative.isElectron ? window.sgtNative : null);
  const basename = (p) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'Photos';
  let canClose = false;

  /** Open what a request returns; `then` runs once it is on screen. */
  async function activate({ project }, options) { $('#launcher').hidden = true; await App.openProject(project, options); }

  /** Run a create request again with the user's consent when the place looks risky. */
  async function careful(request) {
    try { return await request(false); } catch (e) {
      if (e.code !== 'NEEDS_CONFIRMATION') throw e;
      return (await confirmBox({ title: 'Use this folder?', message: e.message, confirm: 'Use it anyway' })) ? request(true) : null;
    }
  }

  /** A folder from Windows' own window, or null. */
  const nativeFolder = async (pick) => { const baseDir = await pick(); return baseDir ? { baseDir, name: basename(baseDir) } : null; };

  const linkFolder = attempt(async () => {
    const n = native();
    const c = n ? await nativeFolder(n.pickPhotoDir) : await FolderBrowser.choose({ mode: 'link', title: 'Browse a folder', subtitle: 'Choose the folder that holds your photos, on this computer or an external drive. Nothing in it is changed.', confirm: 'Browse this folder' });
    if (c) await linkAt(c);
  });
  async function linkAt(c) {
    let r;
    try { r = await careful((ok) => API.linkProject(c.baseDir, c.name, ok)); } catch (e) {
      if (e.code === 'CATALOG_MISSING') { await Backups.rescue(c.baseDir, e); return; }
      if (e.code !== 'LIBRARY_MOVED') throw e;
      const choice = await confirmBox({ title: 'You already have this library', message: e.message, confirm: 'Open that library', other: 'Make a separate one' });
      if (!choice) return;
      if (choice === true) {
        await API.openProject(e.details.baseDir);
        r = { ...await API.post('/api/projects/reconnect', { baseDir: c.baseDir }), existing: true };
      } else r = await careful((ok) => API.post('/api/projects/link', { baseDir: c.baseDir, name: c.name, confirmed: ok, separate: true }));
    }
    if (!r) return;
    await activate(r, { fresh: !r.existing });
    App.runScan(() => API.rescan());
  }

  const newLibrary = attempt(async () => {
    const n = native();
    const c = n ? await nativeFolder(n.newProjectDir) : await FolderBrowser.choose({ mode: 'new' });
    if (!c) return;
    let r;
    try { r = await careful((ok) => API.newProject(c.baseDir, c.name || basename(c.baseDir), ok)); } catch (e) {
      if (e.code !== 'CATALOG_MISSING') throw e;
      await Backups.rescue(c.baseDir, e);
      return;
    }
    if (!r) return;
    await activate(r, { fresh: true });
    App.runScan(() => API.rescan()); // photos already in the folder, where they are
  });

  const openLibrary = attempt(async () => {
    const n = native();
    const c = n ? await nativeFolder(n.pickProjectDir) : await FolderBrowser.choose({ mode: 'open' });
    if (c) await openAt(c.baseDir);
  });
  const openAt = attempt(async (baseDir) => {
    let r;
    try { r = await API.openProject(baseDir); } catch (e) { if (!['CATALOG_UNREADABLE', 'CATALOG_MISSING'].includes(e.code)) throw e; await Backups.rescue(baseDir, e); return; }
    await activate(r);
    App.catchUp();
  });

  /** Go on where the user left off; the first screen is for those who have no library yet. */
  async function resume() {
    let last = null;
    try { [last] = (await API.projectsRecent()).projects; } catch (_) { /* the first screen says so */ }
    // If opening it ended the app last time, don't try again without being asked.
    const mark = 'sgt.opening';
    const failed = localStorage.getItem(mark);
    localStorage.removeItem(mark);
    if (last && last.available && failed !== last.baseDir) {
      localStorage.setItem(mark, last.baseDir);
      await openAt(last.baseDir);
      localStorage.removeItem(mark);
      if (App.project) return;
    }
    await showLauncher();
  }

  const demo = attempt(async () => {
    const r = await API.demoProject();
    await activate(r, { fresh: r.importing });
    if (r.importing) App.runScan(() => Promise.resolve());
  });

  /** Point a linked library at the place its photos are now. */
  const reconnect = attempt(async (project) => {
    const n = native();
    const c = n ? await nativeFolder(n.pickPhotoDir) : await FolderBrowser.choose({ mode: 'pick', title: `Where is ${project.name} now?`, subtitle: `It was in ${project.baseDir}. Choose the folder that holds the same photos.`, confirm: 'Use this folder' });
    if (!c) return;
    await activate(await API.post('/api/projects/reconnect', { baseDir: c.baseDir }));
    toast('Found it. Everything is as you left it.');
    App.runScan(() => API.rescan());
  });

  async function showLauncher(closable = false) {
    canClose = closable;
    $('#launcher').hidden = false;
    $('#lcClose').hidden = !closable;
    $('#lcVersion').innerHTML = '';
    const n = native();
    if (n && n.checkForUpdates) {
      const version = await n.appVersion().catch(() => '');
      $('#lcVersion').append(`Version ${version} `, button('Check for updates', { cls: 'link', run: () => n.checkForUpdates() }));
    }
    const host = $('#lcRecent');
    let projects = [];
    try { ({ projects } = await API.projectsRecent()); } catch (e) { toast(e.message, true); }
    host.innerHTML = '';
    $('#lcRecentBox').hidden = !projects.length;
    for (const p of projects) {
      const row = el('div', 'recent');
      const b = button(p.name, { cls: 'recent-open', run: () => openAt(p.baseDir) });
      b.prepend(el('span', 'recent-icon', icon(p.linked ? 'drive' : 'folder')));
      b.append(el('small', '', `${esc(p.baseDir)}${p.available ? '' : p.linked ? '<br />Not connected. Opens with saved previews.' : '<br />Not found. Is its drive connected?'}`));
      b.disabled = !p.available && !p.linked;
      row.append(b, button(`Remove ${p.name} from this list`, { ic: 'close', cls: 'icon-btn', iconOnly: true, run: attempt(async () => { await API.post('/api/projects/recent/remove', { baseDir: p.baseDir }); showLauncher(canClose); }) }));
      host.append(row);
    }
  }

  /* ------------------------------- Adding photos ------------------------------ */

  function importDialog() {
    if (App.project.linked) { toast('This library shows a folder as it is. Put photos in the folder, then choose Look for changes.'); return; }
    const n = native();
    const body = el('div', 'stack', '<p>Photos are copied into this library. The originals stay where they are and are not changed.</p>');
    const run = (start) => { d.close(); App.runScan(start); };
    const row = el('div', 'row');
    row.append(button('Choose a folder…', { ic: 'folder', cls: 'btn btn-primary', run: attempt(async () => {
      if (n) { const dirs = await n.pickFolders(); if (dirs && dirs.length) run(() => API.importFolders(dirs)); return; }
      const c = await FolderBrowser.choose({ mode: 'pick', title: 'Add a folder of photos', subtitle: 'Photos in it and in the folders below are copied into your library.', confirm: 'Add this folder' });
      if (c) run(() => API.importFolders([c.baseDir]));
    }) }));
    if (n) row.append(button('Choose photos…', { ic: 'image', run: attempt(async () => { const files = await n.pickFiles(); if (files && files.length) run(() => API.importFiles(files)); }) }));
    body.append(row);
    const d = dialog({ title: 'Add photos', cls: 'small', body });
  }

  /* ------------------------------ Dropped folders ----------------------------- */

  /** What to do with folders and photos dropped on the window. */
  const dropped = attempt(async (folders, files) => {
    if (App.busy()) { toast('Wait for the current job to finish first', true); return; }
    const open = $('#launcher').hidden && App.project;
    if (!open || open.linked) {
      if (!folders.length) { toast(open ? 'This library shows a folder as it is. Put photos in that folder and they appear here.' : 'Drop the folder that holds the photos', true); return; }
      if (folders.length > 1) { toast('Drop one folder at a time', true); return; }
      const name = basename(folders[0]);
      if (open && !(await confirmBox({ title: `Look at “${name}”?`, message: `It opens in place of ${open.name}, which stays in your list of libraries. Nothing in the folder is changed.`, confirm: 'Open it' }))) return;
      await linkAt({ baseDir: folders[0], name });
      return;
    }
    if (folders.length && files.length) { toast('Drop either folders or photos, not both at once', true); return; }
    App.runScan(() => (folders.length ? API.importFolders(folders) : API.importFiles(files)));
  });

  function acceptDrops(n) {
    let own = false; // something dragged inside the page, such as a photo in an album
    let hint = null;
    let leaving = 0;
    const end = () => { clearTimeout(leaving); if (hint) hint.remove(); hint = null; };
    const wanted = (e) => !own && [...e.dataTransfer.types].includes('Files') && !document.querySelector('dialog[open]');
    document.addEventListener('dragstart', () => { own = true; }, true);
    document.addEventListener('dragend', () => { own = false; }, true);
    document.addEventListener('dragover', (e) => {
      if (own) return;
      e.preventDefault();
      if (!wanted(e)) { e.dataTransfer.dropEffect = 'none'; return; }
      e.dataTransfer.dropEffect = 'copy';
      if (!hint) {
        const adds = $('#launcher').hidden && App.project && !App.project.linked;
        hint = el('div', 'drop-hint', `<div>${icon(adds ? 'plus' : 'folder')}<strong>${adds ? `Copy into ${esc(App.project.name)}` : 'Look at this folder'}</strong><span>${adds ? 'The originals stay where they are.' : 'Nothing in it is changed.'}</span></div>`);
        document.body.append(hint);
      }
      clearTimeout(leaving);
      leaving = setTimeout(end, 250); // dragover repeats while the pointer is over the window
    });
    document.addEventListener('drop', (e) => {
      if (own) return;
      e.preventDefault();
      const ok = wanted(e);
      end();
      if (!ok) return;
      const folders = [];
      const files = [];
      for (const it of [...e.dataTransfer.items].filter((x) => x.kind === 'file')) {
        const entry = it.webkitGetAsEntry();
        const at = n.getPathForFile(it.getAsFile());
        if (at) (entry && entry.isDirectory ? folders : files).push(at);
      }
      if (folders.length || files.length) dropped(folders, files);
    });
  }

  /** Commands from the desktop app's menu bar. */
  function menuCommand(name) {
    if (document.querySelector('dialog[open]')) return;
    if (['new-project', 'open-project', 'close-project'].includes(name) && App.busy()) { toast('Wait for the current job to finish first', true); return; }
    if (name === 'new-project') newLibrary();
    else if (name === 'open-project') openLibrary();
    else if (!App.project) toast('Open a library first', true);
    else if (name === 'close-project') { showLauncher(true); }
    else if (name === 'refresh') App.runScan(() => API.rescan());
    else if (name === 'import-folders' || name === 'import-files') importDialog();
  }

  /** Quiet word about an update; the details are in the desktop app's own window. */
  function updateState(u) {
    const host = $('#updateNote');
    host.hidden = u.state !== 'available';
    if (host.hidden) return;
    host.innerHTML = `<span>Version ${esc(u.version)} is available.</span>`;
    host.append(button('See what’s new', { cls: 'link', run: () => native().checkForUpdates() }), button('Later', { cls: 'link', run: () => { host.hidden = true; native().updateAction('later'); } }));
  }

  function init() {
    $('#lcLink').addEventListener('click', linkFolder);
    $('#lcNew').addEventListener('click', newLibrary);
    $('#lcOpen').addEventListener('click', openLibrary);
    $('#lcDemo').addEventListener('click', demo);
    $('#lcClose').addEventListener('click', () => { $('#launcher').hidden = true; });
    const n = native();
    if (n && n.onMenu) n.onMenu(menuCommand);
    if (n && n.onUpdate) n.onUpdate(updateState);
    if (n && n.getPathForFile) { acceptDrops(n); $('#lcDrop').hidden = false; }
  }
  return { init, showLauncher, resume, importDialog, reconnect, openAt, dropped };
})();
