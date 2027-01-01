'use strict';

/*
 * Electron desktop shell for Smart Gallery Timeline.
 *
 * The Express catalog server is started in-process on a random free loopback port and
 * a BrowserWindow is pointed at it. When packaged, the writable cache is redirected to
 * the per-user app data folder, because the install folder is not for user data.
 *
 * Decisions live in small modules without Electron (navigation, quit-guard, updater,
 * window-state, file-access, menu); this file connects them.
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { app, BrowserWindow, shell, dialog, Menu, ipcMain, clipboard, screen } = require('electron');

const { createLogger } = require('./logger');
const { createSettings } = require('./settings');
const { createExternalOpener, guardNavigation, isAppUrl } = require('./navigation');
const { createQuitGuard } = require('./quit-guard');
const { createUpdater, RELEASES_URL } = require('./updater');
const { initialBounds } = require('./window-state');
const { menuTemplate } = require('./menu');
const { diagnostics } = require('./diagnostics');
const files = require('./file-access');

const TITLE = 'Smart Gallery Timeline';

// `--smoke-test` starts the engine without a window and exits 0 if it works. The
// release workflow runs it on the packaged app. It uses a throwaway data folder.
const SMOKE_TEST = process.argv.includes('--smoke-test');
if (SMOKE_TEST) app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-smoke-')));

// Must be set before any engine module loads its configuration.
if (app.isPackaged || SMOKE_TEST) process.env.SGT_CACHE_DIR = path.join(app.getPath('userData'), 'cache');

const log = createLogger(path.join(app.getPath('userData'), 'logs'));
log.captureConsole();
process.on('uncaughtExceptionMonitor', (e) => log.error('Uncaught exception:', e)); // Electron still shows its dialog
process.on('unhandledRejection', (e) => log.error('Unhandled rejection:', e));

const { listen } = require('./port');

const settings = createSettings(path.join(app.getPath('userData'), 'settings.json'), log);
const openExternal = createExternalOpener(shell, log);

let engine = null; // { server, origin, api } once the catalog engine runs
let mainWindow = null;
let pageReady = false; // the page listens for menu commands
let rendererCrashes = [];

/* ------------------------------- Catalog engine ------------------------------ */

async function startEngine() {
  const api = require('../src/api/server');
  // No project is opened here, so the page always starts on the project launcher.
  const server = await listen(api.createApp(), settings);
  return { server, api, origin: `http://127.0.0.1:${server.address().port}` };
}

function activeProjectDir() {
  if (!engine) return null;
  const active = require('../src/services/project').getActive();
  return active ? active.baseDir : null;
}

/** Folders the page may reveal or save files from. A linked project keeps its videos in the app's data folder. */
function projectDirs() {
  const active = engine && require('../src/services/project').getActive();
  return active ? [active.baseDir, active.catalogDir].filter(Boolean) : [];
}

async function stopEngine() {
  if (!engine) return;
  const { server, api } = engine;
  server.close();
  // Progress streams stay open for as long as the page does.
  server.closeAllConnections();
  if (typeof api.shutdown === 'function') await api.shutdown();
  else require('../src/services/project').closeProject();
}

const quit = createQuitGuard({
  log,
  busy: () => (engine && typeof engine.api.busyJob === 'function' ? engine.api.busyJob() : null),
  shutdown: stopEngine,
  ask: async (job) => {
    const { response } = await showMessage({
      type: 'warning',
      buttons: ['Keep Running', 'Quit Anyway'],
      defaultId: 0,
      cancelId: 0,
      message: `Smart Gallery Timeline is busy with ${job}.`,
      detail: 'If you quit now it stops before it is finished. Your original photos are not affected.',
    });
    return response === 1;
  },
});

/* ----------------------------------- Window ---------------------------------- */

function showMessage(options) {
  const full = { title: TITLE, ...options };
  return mainWindow ? dialog.showMessageBox(mainWindow, full) : dialog.showMessageBox(full);
}

const updater = createUpdater({
  app, dialog, openExternal, settings, quit, log,
  getWindow: () => mainWindow,
  onState: (state) => {
    if (mainWindow) mainWindow.webContents.send('update', state);
    refreshMenu();
  },
});

function refreshMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate({
    pageReady,
    update: updater.getState(),
    autoCheck: settings.get('autoCheck') !== false,
    isMac: process.platform === 'darwin',
    send: (command) => { if (mainWindow) mainWindow.webContents.send('menu', command); },
    actions: {
      checkForUpdates: () => updater.check(),
      cancelUpdate: () => updater.act('cancel'),
      setAutoCheck: (on) => settings.set({ autoCheck: on }),
      openReleases: () => openExternal(RELEASES_URL),
      openLogs: () => shell.openPath(log.dir),
      copyDiagnostics,
      about: () => showMessage({ type: 'info', message: TITLE, detail: `Version ${app.getVersion()}\n\nThe work of others in this app and its licences: Settings, Licences.` }),
    },
  })));
}

function copyDiagnostics() {
  clipboard.writeText(diagnostics({
    appVersion: app.getVersion(), packaged: app.isPackaged, projectOpen: Boolean(activeProjectDir()), logFile: log.file,
  }));
  showMessage({
    type: 'info',
    message: 'Diagnostics copied.',
    detail: 'Paste them into your bug report. They contain version numbers and component status, not your photos or their locations.',
  });
}

function createWindow() {
  const primary = screen.getPrimaryDisplay();
  const areas = [primary, ...screen.getAllDisplays().filter((d) => d.id !== primary.id)].map((d) => d.workArea);
  const { maximized, ...bounds } = initialBounds(settings.get('window'), areas);
  const win = new BrowserWindow({
    ...bounds,
    show: false,
    backgroundColor: '#0e1014',
    title: TITLE,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  mainWindow = win;
  const reveal = () => { if (!win.isDestroyed() && !win.isVisible()) { if (maximized) win.maximize(); win.show(); } };
  win.once('ready-to-show', reveal);

  const contents = win.webContents;
  guardNavigation(contents, { getOrigin: () => engine.origin, openExternal });
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument && pageReady) { pageReady = false; refreshMenu(); }
  });
  contents.on('did-fail-load', (_e, code, description, _url, isMainFrame) => {
    if (isMainFrame) { log.error(`Page failed to load: ${description} (${code})`); reveal(); }
  });
  contents.on('render-process-gone', async (_e, details) => {
    if (details.reason === 'clean-exit') return;
    log.error(`Window process ended: ${details.reason} (${details.exitCode})`);
    // Reload by itself, unless it keeps crashing.
    rendererCrashes = rendererCrashes.filter((t) => Date.now() - t < 60000).concat(Date.now());
    if (rendererCrashes.length > 2) {
      const { response } = await showMessage({
        type: 'error', buttons: ['Reload', 'Quit'], cancelId: 1, message: 'The window keeps stopping.',
        detail: 'Your photos are not affected. Help > Open Logs Folder has details for a bug report.',
      });
      if (response === 1) { app.quit(); return; }
      rendererCrashes = [];
    }
    if (!win.isDestroyed()) win.reload();
  });
  let asking = false;
  win.on('unresponsive', async () => {
    if (asking) return;
    asking = true;
    log.warn('Window is not responding');
    const { response } = await showMessage({
      type: 'warning', buttons: ['Wait', 'Reload'], cancelId: 0, message: 'The window is not responding.',
    });
    asking = false;
    if (response === 1 && !win.isDestroyed()) { contents.forcefullyCrashRenderer(); win.reload(); }
  });

  win.on('close', (event) => {
    settings.set({ window: { ...win.getNormalBounds(), maximized: win.isMaximized() } });
    // Closing the only window quits, through the same check as File > Quit.
    if (!quit.isDone()) { event.preventDefault(); app.quit(); }
  });
  win.on('session-end', () => { quit.finish(); }); // Windows is shutting down: no time to ask
  win.on('closed', () => { mainWindow = null; pageReady = false; });

  win.loadURL(engine.origin).catch((e) => log.error('Page failed to load: ' + e.message));
}

/* ------------------------------- Page requests ------------------------------- */

function registerIpc() {
  // Answer only the app's own page, not a frame or another site.
  const fromApp = (event) => Boolean(event.senderFrame && mainWindow &&
    event.sender === mainWindow.webContents && event.senderFrame.parent === null && isAppUrl(event.senderFrame.url, engine.origin));
  const handle = (channel, fn) => ipcMain.handle(channel, (event, ...args) => {
    if (!fromApp(event)) throw new Error('Not allowed');
    return fn(...args);
  });
  const pick = async (options) => {
    const r = await dialog.showOpenDialog(mainWindow, options);
    return r.canceled ? [] : r.filePaths;
  };
  const pickOne = async (options) => (await pick(options))[0] || null;
  const allFiles = { name: 'All files', extensions: ['*'] };

  handle('pick-folders', () => pick({
    title: 'Choose folder(s) to import', properties: ['openDirectory', 'multiSelections'],
  }));
  handle('pick-files', () => pick({
    title: 'Choose photos to import', properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Images', extensions: files.PHOTO_EXTS }, allFiles],
  }));
  handle('pick-photo-dir', () => pickOne({
    title: 'Choose the folder that holds your photos', buttonLabel: 'Show these photos', properties: ['openDirectory'],
  }));
  handle('pick-project-dir', () => pickOne({ title: 'Open a library', properties: ['openDirectory'] }));
  handle('new-project-dir', () => pickOne({
    title: 'Where should the library go?', buttonLabel: 'Create library here',
    properties: ['openDirectory', 'createDirectory'],
  }));
  handle('pick-audio', () => pickOne({
    title: 'Choose music', properties: ['openFile'], filters: [{ name: 'Audio', extensions: files.AUDIO_EXTS }],
  }));

  handle('app-version', () => app.getVersion());
  handle('check-for-updates', () => updater.check());
  handle('update-state', () => updater.getState());
  handle('update-action', (action) => {
    if (!['install', 'open-page', 'skip', 'later', 'cancel'].includes(action)) throw new Error('Unknown action');
    updater.act(action);
  });
  ipcMain.on('menu-ready', (event) => {
    if (fromApp(event)) { pageReady = true; refreshMenu(); }
  });

  // Files saved in this session can be revealed too, wherever the user put them.
  const saved = new Set();
  handle('show-item-in-folder', (target) => {
    const real = saved.has(target) ? target : files.resolveInside(projectDirs(), target);
    if (!real) throw new Error('That file is not in the open library.');
    shell.showItemInFolder(real); // selects it in Explorer, never opens it
    return true;
  });
  handle('save-file-as', async (source, suggestedName) => {
    const real = files.savableSource(projectDirs(), source);
    if (!real) throw new Error('Only photos and videos in the open library can be saved.');
    const name = files.safeFileName(suggestedName, real);
    const r = await dialog.showSaveDialog(mainWindow, {
      title: 'Save a copy',
      defaultPath: path.join(app.getPath('downloads'), name),
      filters: [{ name: path.extname(name).slice(1).toUpperCase(), extensions: [path.extname(name).slice(1)] }],
    });
    if (r.canceled || !r.filePath) return null;
    const dest = await files.copyTo(real, r.filePath);
    saved.add(dest);
    return dest;
  });
}

/* ---------------------------------- Lifecycle --------------------------------- */

async function runSmokeTest() {
  let code = 1;
  try {
    engine = await startEngine();
    const status = await new Promise((resolve, reject) => {
      http.get(engine.origin + '/api/health', (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    const report = diagnostics({ appVersion: app.getVersion(), packaged: app.isPackaged, projectOpen: false, logFile: log.file });
    console.log(report);
    if (status === 200 && !report.includes('FAILED')) code = 0;
    await quit.finish();
  } catch (e) {
    console.error('Smoke test failed:', e);
    code = 1;
  }
  app.exit(code);
}

async function start() {
  if (SMOKE_TEST) return runSmokeTest();
  log.info(`Starting ${TITLE} ${app.getVersion()}`);
  try {
    engine = await startEngine();
  } catch (e) {
    log.error('The catalog engine could not start:', e);
    const { response } = await showMessage({
      type: 'error', buttons: ['Quit', 'Open Logs Folder'], message: 'Smart Gallery Timeline could not start.',
      detail: `Your photos are not affected. Reinstalling the app usually fixes this.\n\n${e.message}`,
    });
    if (response === 1) await shell.openPath(log.dir);
    return app.quit();
  }
  registerIpc();
  refreshMenu();
  createWindow();
  // Delayed so it never competes with the first paint.
  setTimeout(() => { updater.start().catch((e) => log.error('[updater] ' + e.message)); }, 4000);
  return undefined;
}

// Two copies would write to the same catalog, so a second launch focuses the first.
if (!SMOKE_TEST && !app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.on('before-quit', (event) => {
    if (quit.isDone()) return;
    event.preventDefault();
    quit.request().then((ok) => { if (ok) app.quit(); });
  });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(start);
}
