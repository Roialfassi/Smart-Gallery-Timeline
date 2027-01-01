'use strict';

/* The desktop shell's modules, and main.js itself against a fake Electron. */

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const Module = require('module');
const os = require('os');
const path = require('path');

const { isAppUrl, isExternalUrl } = require('../electron/navigation');
const { createQuitGuard } = require('../electron/quit-guard');
const { initialBounds } = require('../electron/window-state');
const { createLogger } = require('../electron/logger');
const { createSettings } = require('../electron/settings');
const { diagnostics, hideHome } = require('../electron/diagnostics');
const files = require('../electron/file-access');

const quiet = { info() {}, warn() {}, error() {} };
const onWindows = process.platform === 'win32';
let dir;
beforeEach(() => { dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-shell-test-'))); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const write = (rel, text = 'x') => {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('navigation: only the exact app origin is the app', () => {
  const origin = 'http://127.0.0.1:5000';
  assert.ok(isAppUrl('http://127.0.0.1:5000/api/export/download', origin));
  for (const url of ['http://127.0.0.1:5001/', 'http://127.0.0.1:5000@evil.com/', 'https://leafletjs.com', 'file:///C:/a.jpg', 'junk']) {
    assert.ok(!isAppUrl(url, origin), url);
  }
});

test('navigation: only web and mail links leave the app', () => {
  assert.ok(isExternalUrl('https://example.com'));
  assert.ok(isExternalUrl('mailto:a@example.com'));
  for (const url of ['http://example.com', 'file:///C:/Windows/System32/calc.exe', 'ms-msdt:/id', 'search-ms:x', 'javascript:1', '\\\\srv\\x', '']) {
    assert.ok(!isExternalUrl(url), url);
  }
});

test('quit guard: idle quits, busy asks once, staying does not shut down', async () => {
  let busy = null;
  let answer = false;
  let asked = 0;
  let stopped = 0;
  const make = () => createQuitGuard({
    log: quiet,
    busy: () => busy,
    ask: async () => { asked++; await wait(10); return answer; },
    shutdown: async () => { stopped++; },
  });
  let guard = make();
  assert.strictEqual(await guard.request(), true);
  assert.deepStrictEqual([asked, stopped, guard.isDone()], [0, 1, true]);

  busy = 'a video export';
  guard = make();
  assert.deepStrictEqual(await Promise.all([guard.request(), guard.request()]), [false, false]);
  assert.deepStrictEqual([asked, stopped, guard.isDone()], [1, 1, false], 'one dialog for two clicks');

  answer = true;
  assert.deepStrictEqual(await Promise.all([guard.request(), guard.request()]), [true, true]);
  assert.strictEqual(stopped, 2, 'shut down once');
});

test('quit guard: a stuck or failing shutdown cannot keep the app open', async () => {
  const stuck = createQuitGuard({ log: quiet, busy: () => null, shutdown: () => new Promise(() => {}), timeoutMs: 50 });
  assert.strictEqual(await stuck.request(), true);
  const failing = createQuitGuard({
    log: quiet, busy: () => { throw new Error('x'); }, shutdown: () => { throw new Error('y'); },
  });
  assert.strictEqual(await failing.request(), true);
});

test('window: opens on a screen, and fits small ones', () => {
  const main = { x: 0, y: 0, width: 1920, height: 1040 };
  const right = { x: 1920, y: 0, width: 1920, height: 1040 };
  const box = ({ x, y, width, height }) => [x, y, width, height];
  assert.deepStrictEqual(box(initialBounds(null, [main])), [260, 70, 1400, 900]);
  const onRight = { x: 2000, y: 50, width: 1200, height: 800, maximized: true };
  assert.deepStrictEqual(box(initialBounds(onRight, [main, right])), [2000, 50, 1200, 800]);
  assert.strictEqual(initialBounds(onRight, [main, right]).maximized, true);
  assert.deepStrictEqual(box(initialBounds(onRight, [main])), [360, 120, 1200, 800], 'that screen was unplugged');
  assert.deepStrictEqual(box(initialBounds({ x: 1800, y: 1000, width: 1200, height: 800 }, [main])),
    [720, 240, 1200, 800], 'mostly off screen');
  const small = initialBounds(null, [{ x: 0, y: 0, width: 960, height: 600 }]);
  assert.deepStrictEqual([...box(small), small.minWidth, small.minHeight], [0, 0, 960, 600, 960, 600]);
  for (const bad of [{}, 'x', { x: NaN, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: -5, height: 5 }]) {
    assert.deepStrictEqual(box(initialBounds(bad, [main])), [260, 70, 1400, 900]);
  }
});

test('logger: rotates, keeps a fixed number of files, never throws', () => {
  const log = createLogger(path.join(dir, 'logs'), { maxBytes: 500, keep: 3 });
  for (let i = 0; i < 100; i++) log.info('line', i);
  assert.deepStrictEqual(fs.readdirSync(log.dir).sort(), ['main.1.log', 'main.2.log', 'main.log']);
  for (const f of fs.readdirSync(log.dir)) assert.ok(fs.statSync(path.join(log.dir, f)).size <= 500);
  assert.match(fs.readFileSync(log.file, 'utf8'), /INFO line 99\n$/);

  const target = { log() {}, info() {}, warn() {}, error() {} };
  log.captureConsole(target);
  target.error('failed:', new Error('boom'));
  assert.match(fs.readFileSync(log.file, 'utf8'), /ERROR failed: Error: boom/);
  createLogger(write('a-file')).info('ignored');
});

test('settings: saved, reloaded, and a damaged file means defaults', () => {
  const f = path.join(dir, 'settings.json');
  createSettings(f, quiet).set({ skippedVersion: '1.0.0', autoCheck: false });
  assert.strictEqual(createSettings(f, quiet).get('skippedVersion'), '1.0.0');
  fs.writeFileSync(f, '{"autoCheck": fal');
  assert.strictEqual(createSettings(f, quiet).get('autoCheck'), true);
});

test('diagnostics: reports failures and hides the home folder', () => {
  const text = diagnostics(
    { appVersion: '1.0.0', packaged: true, projectOpen: true, logFile: path.join(os.homedir(), 'logs', 'main.log') },
    { good: () => 'ok', bad: () => { throw new Error('wrong ABI\nmore'); } }
  );
  assert.match(text, /good: ok\nbad: FAILED: wrong ABI$/);
  assert.ok(!text.includes(os.homedir()));
  assert.strictEqual(hideHome('at c:\\users\\Jo\\x and C:/Users/jo/y', 'C:\\Users\\jo'), 'at ~\\x and ~/y');
});

test('files: only existing files inside the project are reachable', (t) => {
  const project = path.join(dir, 'Project');
  const photo = write('Project/2024/a.jpg');
  const outside = write('Project secrets/b.jpg');
  const inside = (p) => files.resolveInside([null, project], p);
  assert.strictEqual(inside(photo), photo);
  const refused = [outside, project, path.join(project, '..', 'Project secrets', 'b.jpg'), path.join(project, 'none.jpg'),
    '2024/a.jpg', '\\\\server\\share\\a.jpg', photo + '\0', undefined, {}];
  if (onWindows) refused.push(photo + '::$DATA');
  for (const p of refused) assert.strictEqual(inside(p), null, String(p));
  assert.strictEqual(files.resolveInside([null], photo), null, 'no project open');
  try {
    fs.symlinkSync(path.dirname(outside), path.join(project, 'link'), 'junction');
  } catch (_) { t.diagnostic('links are not available here'); return; }
  assert.strictEqual(inside(path.join(project, 'link', 'b.jpg')), null, 'a link out of the project');
});

test('files: only photos and videos can be saved, under a safe name', () => {
  const project = path.join(dir, 'Project');
  const movie = write('Project/.smartgallery/export.mp4');
  assert.strictEqual(files.savableSource([project], movie), movie);
  assert.strictEqual(files.savableSource([project], write('Project/.smartgallery/gallery.db')), null);
  assert.strictEqual(files.savableSource([project], write('Project/run.exe')), null);
  assert.strictEqual(files.safeFileName('..\\..\\Startup\\x.exe', movie), 'x.exe.mp4');
  assert.strictEqual(files.safeFileName('Trip: "Rome".mp4', movie), 'Trip_ _Rome_.mp4');
  assert.strictEqual(files.safeFileName('', movie), 'export.mp4');
});

test('files: saving a copy keeps the type and never touches the original', async () => {
  const source = write('Project/a.jpg', 'photo');
  assert.strictEqual(await files.copyTo(source, path.join(dir, 'copy.exe')), path.join(dir, 'copy.exe.jpg'));
  await assert.rejects(files.copyTo(source, path.join(dir, 'copy.exe')), /already exists/);
  await assert.rejects(files.copyTo(source, source), /original/);
  await files.copyTo(source, write('old.jpg', 'old'));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'old.jpg'), 'utf8'), 'photo');
  await assert.rejects(files.copyTo(source, path.join(dir, 'missing', 'x.jpg')));
  assert.strictEqual(fs.readFileSync(source, 'utf8'), 'photo');
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.sgt-part')));
});

/* ------------------------ main.js with a fake Electron ------------------------ */

function loadMain(t, { busyJob = () => null, serverIsOld = false, answer = 0, argv = [], open = null } = {}) {
  const calls = { messages: [], external: [], revealed: [], sent: [], shutdowns: 0, closed: 0, reloads: 0, exit: null, quit: false };
  const handlers = {};
  let menu = [];
  let win;
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });

  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: (name) => path.join(dir, name),
    setPath: (_name, p) => { t.after(() => fs.rmSync(p, { recursive: true, force: true })); },
    getVersion: () => '0.2.0',
    requestSingleInstanceLock: () => true,
    whenReady: () => ready,
    exit: (code) => { calls.exit = code; },
    // Like Electron: before-quit first, then close every window.
    quit() {
      let stopped = false;
      const event = { preventDefault: () => { stopped = true; } };
      app.emit('before-quit', event);
      if (!stopped && win) win.emit('close', event);
      if (!stopped) calls.quit = true;
    },
  });

  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      win = this;
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler: (fn) => { this.openHandler = fn; },
        send: (...a) => calls.sent.push(a),
        forcefullyCrashRenderer() {},
      });
    }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    getNormalBounds() { return { x: 5, y: 6, width: 1100, height: 700 }; }
    reload() { calls.reloads++; }
    isDestroyed() { return false; }
    isVisible() { return false; }
    isMaximized() { return false; }
    show() {}
    maximize() {}
    setProgressBar() {}
  }

  const electron = {
    app,
    BrowserWindow,
    shell: {
      openExternal: async (url) => { calls.external.push(url); },
      showItemInFolder: (p) => calls.revealed.push(p),
      openPath: async () => '',
    },
    dialog: {
      showMessageBox: async (...a) => { calls.messages.push(a.at(-1)); return { response: answer }; },
      showSaveDialog: async () => ({ canceled: false, filePath: path.join(dir, 'saved.jpg') }),
    },
    Menu: { buildFromTemplate: (template) => template, setApplicationMenu: (template) => { menu = template; } },
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; }, on: (name, fn) => { handlers[name] = fn; } },
    clipboard: { writeText: (text) => { calls.clipboard = text; } },
    screen: {
      getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
      getAllDisplays: () => [],
    },
  };
  const api = { createApp: () => http.createServer((_q, res) => res.end('{}')) };
  if (!serverIsOld) Object.assign(api, { busyJob, shutdown: async () => { calls.shutdowns++; } });
  const project = {
    getActive: () => (open ? { baseDir: open } : null),
    closeProject: () => { calls.closed++; },
  };

  // main.js changes process-wide things; put them back afterwards.
  const realLoad = Module._load;
  const realConsole = { ...console };
  const realArgv = process.argv;
  const realCache = process.env.SGT_CACHE_DIR;
  const listeners = ['uncaughtExceptionMonitor', 'unhandledRejection'].map((n) => [n, process.listeners(n)]);
  const restore = () => {
    Module._load = realLoad;
    Object.assign(console, realConsole);
    process.argv = realArgv;
    if (realCache === undefined) delete process.env.SGT_CACHE_DIR; else process.env.SGT_CACHE_DIR = realCache;
    for (const [n, before] of listeners) {
      for (const l of process.listeners(n)) if (!before.includes(l)) process.removeListener(n, l);
    }
  };
  t.after(restore);

  Module._load = function load(request, ...rest) {
    if (request === 'electron') return electron;
    if (/src\/api\/server$/.test(request)) return api;
    if (/src\/services\/project$/.test(request)) return project;
    return realLoad.call(this, request, ...rest);
  };
  process.argv = [...realArgv, ...argv];
  const file = require.resolve('../electron/main.js');
  delete require.cache[file];
  require(file);

  const pageEvent = () => ({ sender: win.webContents, senderFrame: { parent: null, url: win.url + '/' } });
  return {
    app, api, calls, restore,
    start: async () => { resolveReady(); await wait(60); return win; },
    invoke: async (name, ...a) => handlers[name](pageEvent(), ...a),
    invokeFrom: async (event, name, ...a) => handlers[name](event, ...a),
    menuItem: (label) => menu.flatMap((m) => m.submenu || []).find((i) => (i.label || '').startsWith(label)),
    quit: async () => { app.quit(); await wait(60); },
  };
}

test('main: the window is locked down and stays on the app', async (t) => {
  const m = loadMain(t);
  const win = await m.start();
  const { sandbox, contextIsolation, nodeIntegration, webSecurity } = win.options.webPreferences;
  assert.deepStrictEqual([sandbox, contextIsolation, nodeIntegration, webSecurity], [true, true, false, true]);

  const blocked = (url) => {
    let stopped = false;
    win.webContents.emit('will-navigate', { url, preventDefault: () => { stopped = true; } });
    return stopped;
  };
  assert.strictEqual(blocked(win.url + '/api/export/download'), false);
  assert.strictEqual(blocked('https://leafletjs.com/'), true);
  assert.strictEqual(blocked('file:///C:/photo.jpg'), true);
  assert.deepStrictEqual(win.openHandler({ url: 'ms-msdt:/x' }), { action: 'deny' });
  assert.deepStrictEqual(m.calls.external, ['https://leafletjs.com/']);
  await m.quit();
});

test('main: closing while busy asks, and staying changes nothing', async (t) => {
  const m = loadMain(t, { busyJob: () => 'a video export', answer: 0 });
  const win = await m.start();
  let prevented = false;
  win.emit('close', { preventDefault: () => { prevented = true; } });
  await wait(30);
  assert.ok(prevented);
  assert.match(m.calls.messages[0].message, /busy with a video export/);
  assert.deepStrictEqual([m.calls.quit, m.calls.shutdowns], [false, 0]);

  m.api.busyJob = () => null; // the job finished
  await m.quit();
  assert.deepStrictEqual([m.calls.quit, m.calls.shutdowns, m.calls.messages.length], [true, 1, 1]);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'userData', 'settings.json'), 'utf8'));
  assert.strictEqual(saved.window.width, 1100);
});

test('main: choosing to quit while busy stops the engine first', async (t) => {
  const m = loadMain(t, { busyJob: () => 'a scan or import', answer: 1 });
  await m.start();
  await m.quit();
  assert.deepStrictEqual([m.calls.quit, m.calls.shutdowns, m.calls.messages.length], [true, 1, 1]);
});

test('main: works with a server that has no busyJob or shutdown yet', async (t) => {
  const m = loadMain(t, { serverIsOld: true });
  await m.start();
  await m.quit();
  assert.deepStrictEqual([m.calls.quit, m.calls.closed], [true, 1]);
});

test('main: page requests are checked', async (t) => {
  const photo = write('Project/a.jpg', 'photo');
  const secret = write('secret.txt');
  const m = loadMain(t, { open: path.join(dir, 'Project') });
  const win = await m.start();

  await m.invoke('show-item-in-folder', photo);
  await assert.rejects(m.invoke('show-item-in-folder', secret), /not in the open library/);
  assert.deepStrictEqual(m.calls.revealed, [photo]);

  const saved = await m.invoke('save-file-as', photo, 'x.jpg');
  assert.strictEqual(fs.readFileSync(saved, 'utf8'), 'photo');
  await m.invoke('show-item-in-folder', saved);
  await assert.rejects(m.invoke('save-file-as', secret, 'x'), /Only photos/);
  await assert.rejects(m.invoke('update-action', 'run'), /Unknown action/);

  const url = win.url + '/';
  for (const event of [
    { sender: win.webContents, senderFrame: { parent: null, url: 'https://evil.com/' } },
    { sender: win.webContents, senderFrame: { parent: {}, url } },
    { sender: {}, senderFrame: { parent: null, url } },
    { sender: win.webContents, senderFrame: null },
  ]) await assert.rejects(m.invokeFrom(event, 'app-version'), /Not allowed/);
  await m.quit();
});

test('main: File commands wait for the page, and diagnostics are copied', async (t) => {
  const m = loadMain(t);
  const win = await m.start();
  assert.strictEqual(m.menuItem('New Library').enabled, false);
  await m.invoke('menu-ready');
  assert.strictEqual(m.menuItem('New Library').enabled, true);
  m.menuItem('New Library').click();
  assert.deepStrictEqual(m.calls.sent, [['menu', 'new-project']]);
  win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  assert.strictEqual(m.menuItem('New Library').enabled, false, 'reloading: the old listener is gone');
  m.menuItem('Copy Diagnostics').click();
  assert.match(m.calls.clipboard, /^Smart Gallery Timeline 0\.2\.0/);
  await m.quit();
});

test('main: a crashed page reloads, and asks when it keeps crashing', async (t) => {
  const m = loadMain(t);
  const win = await m.start();
  for (let i = 0; i < 3; i++) {
    win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    await wait(5);
  }
  assert.deepStrictEqual([m.calls.reloads, m.calls.messages.length], [3, 1]);
  await m.quit();
});

test('main: --smoke-test starts the engine without a window', async (t) => {
  const m = loadMain(t, { argv: ['--smoke-test'] });
  const win = await m.start();
  for (let i = 0; i < 100 && m.calls.exit === null; i++) await wait(50);
  assert.strictEqual(win, undefined);
  assert.strictEqual(m.calls.exit, 0);
});

test('the app keeps its address between starts, since the page keeps its preferences there', async () => {
  const { listen } = require('../electron/port');
  const app = { listen: (port, host) => http.createServer().listen(port, host) };
  const values = { port: 0 };
  const settings = { get: (k) => values[k], set: (v) => Object.assign(values, v) };
  const port = (s) => s.address().port;
  const stop = (s) => new Promise((r) => s.close(r));
  const first = await listen(app, settings);
  const known = port(first);
  assert.strictEqual(values.port, known);
  const second = await listen(app, settings); // the port is taken: still starts, and remembers the first
  assert.notStrictEqual(port(second), known);
  assert.strictEqual(values.port, known);
  await stop(first);
  const third = await listen(app, settings);
  assert.strictEqual(port(third), known);
  await stop(second);
  await stop(third);
});
