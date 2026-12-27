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

  const linkFolder = attempt(async () => {
    const c = await FolderBrowser.choose({ mode: 'link', title: 'Browse a folder', subtitle: 'Choose the folder that holds your photos, on this computer or an external drive. Nothing in it is changed.', confirm: 'Browse this folder' });
    if (!c) return;
    const r = await careful((ok) => API.linkProject(c.baseDir, c.name, ok));
    if (!r) return;
    await activate(r, { fresh: !r.existing });
    App.runScan(() => API.rescan());
  });

  const newLibrary = attempt(async () => {
    const c = await FolderBrowser.choose({ mode: 'new' });
    if (!c) return;
    const r = await careful((ok) => API.newProject(c.baseDir, c.name || basename(c.baseDir), ok));
    if (!r) return;
    await activate(r, { fresh: true });
    App.runScan(() => API.rescan()); // photos already in the folder, where they are
  });

  const openLibrary = attempt(async () => {
    const c = await FolderBrowser.choose({ mode: 'open' });
    if (c) await openAt(c.baseDir);
  });
  const openAt = attempt(async (baseDir) => activate(await API.openProject(baseDir)));

  const demo = attempt(async () => {
    const r = await API.demoProject();
    await activate(r, { fresh: r.importing });
    if (r.importing) App.runScan(() => Promise.resolve());
  });

  /** Point a linked library at the place its photos are now. */
  const reconnect = attempt(async (project) => {
    const c = await FolderBrowser.choose({ mode: 'pick', title: `Where is ${project.name} now?`, subtitle: `It was in ${project.baseDir}. Choose the folder that holds the same photos.`, confirm: 'Use this folder' });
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
  }
  return { init, showLauncher, importDialog, reconnect };
})();
