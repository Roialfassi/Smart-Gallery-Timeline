'use strict';

/*
 * Compiles the real build/installer.nsi with dummy files and a throwaway app name,
 * then installs, upgrades and uninstalls it next to unrelated files that must survive.
 * Uses its own registry keys and creates no shortcuts. Skipped without makensis.
 */

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { isSafeRelativePath, manifestText, writeManifest, listPayload, readFileList } = require('../build/payload-manifest');
const { findMakensis } = require('../scripts/build-installer');

const NSI = path.join(__dirname, '..', 'build', 'installer.nsi');

test('manifest: lists files, then folders deepest first', () => {
  assert.deepStrictEqual(manifestText(['a/b/c.txt', 'a/d.txt', 'e.exe'], 'App').split('\r\n'), [
    'SGT-INSTALL-MANIFEST-1|App',
    'F a\\b\\c.txt', 'F a\\d.txt', 'F e.exe',
    'D a\\b', 'D a', '',
  ]);
});

test('manifest: refuses paths that could reach outside the install folder', () => {
  for (const p of ['..\\x', 'a\\..\\..\\x', 'C:\\x', '\\x', 'a*', 'a?', 'a/b', '', 'a\nF b']) {
    assert.strictEqual(isSafeRelativePath(p), false, JSON.stringify(p));
  }
  assert.ok(isSafeRelativePath('resources\\app\\Café ü.js'));
  assert.throws(() => manifestText(['../x'], 'App'));
});

test('manifest: the list of 0.1.x files is usable', () => {
  const files = readFileList(path.join(__dirname, '..', 'build', 'legacy-files.txt'));
  assert.ok(files.length > 900);
  assert.ok(files.includes('Smart Gallery Timeline.exe'));
  assert.ok(manifestText(files, 'App'));
});

const makensis = process.platform === 'win32' ? findMakensis() : null;
const opts = { skip: makensis ? false : 'makensis is not available' };

const APP = `SGT Installer Harness ${process.pid}`;
const EXE = `${APP}.exe`;
const UNINST = `Uninstall ${APP}.exe`;
const KEYS = [`HKCU\\Software\\${APP}`, `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP}`];
const PING = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'PING.EXE');

let root; // compiled installers
let work; // per-test folder
const setups = {};

const write = (base, files) => {
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(base, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
};
const tree = (dir) => (fs.existsSync(dir)
  ? fs.readdirSync(dir, { recursive: true }).map(String)
    .filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort()
  : null);
const regExists = (key) => spawnSync('reg', ['query', key]).status === 0;
const deleteKeys = () => { for (const k of KEYS) if (regExists(k)) spawnSync('reg', ['delete', k, '/f']); };
const install = (setup, dir) => spawnSync(setup, dir ? ['/S', `/D=${dir}`] : ['/S'],
  { windowsVerbatimArguments: true, timeout: 60000 }).status;

// The uninstaller re-launches itself from a temp copy and returns at once.
async function uninstall(dir) {
  spawnSync(path.join(dir, UNINST), ['/S'], { timeout: 60000 });
  for (let i = 0; i < 150 && (regExists(KEYS[1]) || fs.existsSync(path.join(dir, UNINST))); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 300));
}

function compile(version, payload, legacyFiles) {
  const base = path.join(root, version);
  const source = path.join(base, 'payload');
  write(source, payload);
  fs.copyFileSync(PING, path.join(source, EXE)); // a real program, so it can be running
  const { files, sizeKb } = listPayload(source);
  writeManifest(path.join(base, 'manifest.txt'), files, APP);
  writeManifest(path.join(base, 'legacy.txt'), legacyFiles, APP);
  const outfile = path.join(base, 'Harness Setup.exe');
  const r = spawnSync(makensis, [
    '-V2', '-DNO_SHORTCUTS', '-DCLOSE_WAIT_SECONDS=1', `-DAPPNAME=${APP}`, `-DVERSION=${version}`,
    `-DSOURCE=${source}`, `-DOUTFILE=${outfile}`, `-DSIZE_KB=${sizeKb}`,
    `-DMANIFEST=${path.join(base, 'manifest.txt')}`, `-DLEGACY_MANIFEST=${path.join(base, 'legacy.txt')}`, NSI,
  ], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  setups[version] = outfile;
}

const V1 = {
  'ffmpeg.dll': 'v1', 'locales/en.pak': 'v1',
  'resources/app/main.js': 'v1', 'resources/app/old-module/stale.js': 'v1', 'resources/app/Café ü.js': 'v1',
};
const V2 = { 'ffmpeg.dll': 'v2', 'locales/en.pak': 'v2', 'resources/app/main.js': 'v2', 'resources/app/new.js': 'v2' };
const UNRELATED = {
  'family.jpg': 'precious', 'Photos/2019/trip.jpg': 'precious', 'resources/notes.txt': 'mine',
  'resources/app/mine.txt': 'mine', 'locales/mine.pak': 'mine', 'Other App.exe': 'other',
};

before(() => {
  if (!makensis) return;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-installer-'));
  const legacyFiles = [EXE, ...Object.keys(V1)];
  compile('1.0.0', V1, legacyFiles);
  compile('2.0.0', V2, legacyFiles);
}, { timeout: 120000 });
after(() => { if (root) { deleteKeys(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } });
beforeEach(() => { if (root) { deleteKeys(); work = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-installer-run-')); } });
afterEach(() => { if (root) { deleteKeys(); fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } });

test('installer: a shared folder survives install and uninstall', opts, async () => {
  const shared = path.join(work, 'Shared Apps');
  write(shared, UNRELATED);
  assert.strictEqual(install(setups['1.0.0'], shared), 0);

  const dir = path.join(shared, APP);
  assert.deepStrictEqual(tree(dir),
    [EXE, UNINST, 'install-manifest.txt', ...Object.keys(V1).map((f) => path.normalize(f))].sort());

  await uninstall(dir);
  assert.strictEqual(fs.existsSync(dir), false, 'its own folder is gone');
  assert.deepStrictEqual(tree(shared), Object.keys(UNRELATED).map((f) => path.normalize(f)).sort());
  assert.ok(KEYS.every((k) => !regExists(k)), 'registration removed');
});

test('uninstaller: keeps files the user added inside the app folder', opts, async () => {
  const dir = path.join(work, APP);
  assert.strictEqual(install(setups['1.0.0'], dir), 0);
  write(dir, UNRELATED);
  await uninstall(dir);
  assert.deepStrictEqual(tree(dir), Object.keys(UNRELATED).map((f) => path.normalize(f)).sort());
});

test('upgrade: stale files go, added files are kept but cannot shadow new code', opts, async () => {
  const dir = path.join(work, APP);
  assert.strictEqual(install(setups['1.0.0'], dir), 0);
  write(dir, { 'resources/app/mine.txt': 'mine', 'notes.txt': 'mine' });
  assert.strictEqual(install(setups['2.0.0']), 0, 'finds the old folder through the registry');

  assert.deepStrictEqual(tree(path.join(dir, 'resources', 'app')), ['main.js', 'new.js']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'resources/app/main.js'), 'utf8'), 'v2');
  assert.deepStrictEqual(tree(path.join(dir, 'resources', 'app.kept1')), ['mine.txt']);

  await uninstall(dir);
  assert.deepStrictEqual(tree(dir), ['notes.txt', path.join('resources', 'app.kept1', 'mine.txt')]);
});

// What a 0.1.x installer left behind when pointed at an existing folder.
function legacyInstall(dir, uninstallerName = UNINST) {
  write(dir, V1);
  fs.copyFileSync(PING, path.join(dir, EXE));
  write(dir, { [uninstallerName]: 'the dangerous old uninstaller' });
  spawnSync('reg', ['add', KEYS[0], '/v', 'InstallDir', '/d', dir, '/f']);
}

test('upgrade from 0.1.x in a shared folder: moves out and disarms the old uninstaller', opts, async () => {
  const shared = path.join(work, 'Shared Apps');
  legacyInstall(shared);
  write(shared, UNRELATED);
  assert.strictEqual(install(setups['2.0.0']), 0);

  const dir = path.join(shared, APP);
  assert.ok(fs.existsSync(path.join(dir, EXE)));
  const left = tree(shared).filter((f) => !f.startsWith(APP + path.sep));
  // Other App.exe may use the runtime files, so those stay.
  assert.deepStrictEqual(left,
    [...Object.keys(UNRELATED), 'ffmpeg.dll', 'locales/en.pak'].map((f) => path.normalize(f)).sort());

  await uninstall(dir);
  assert.deepStrictEqual(tree(shared), left);
});

test('upgrade from 0.1.x in its own folder: replaced in place', opts, async () => {
  const dir = path.join(work, APP);
  legacyInstall(dir);
  assert.strictEqual(install(setups['2.0.0']), 0);
  assert.deepStrictEqual(tree(dir),
    [EXE, UNINST, 'install-manifest.txt', ...Object.keys(V2).map((f) => path.normalize(f))].sort());
  await uninstall(dir);
  assert.strictEqual(fs.existsSync(dir), false);
});

test('upgrade from 0.1.x cut off while the old files are removed: Setup can simply be run again', opts, async () => {
  const many = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`resources/app/node_modules/m${i % 60}/${i}.js`, 'v1']));
  compile('3.0.0', V2, [EXE, ...Object.keys(V1), ...Object.keys(many)]);
  const dir = path.join(work, APP);
  write(dir, { ...V1, ...many, [UNINST]: 'old uninstaller', 'my notes.txt': 'mine' });
  fs.copyFileSync(PING, path.join(dir, EXE));
  const setup = spawn(setups['3.0.0'], ['/S', `/D=${dir}`], { windowsVerbatimArguments: true });
  const ended = new Promise((r) => setup.once('exit', r));
  while (fs.existsSync(path.join(dir, EXE)) && setup.exitCode === null) await new Promise((r) => setTimeout(r, 1));
  setup.kill();
  await ended;
  assert.ok(!fs.existsSync(path.join(dir, 'resources', 'app', 'new.js')), 'it was cut off before the new files');
  assert.strictEqual(install(setups['3.0.0'], dir), 0);
  assert.deepStrictEqual(tree(dir), [EXE, UNINST, 'install-manifest.txt', 'my notes.txt', ...Object.keys(V2).map((f) => path.normalize(f))].sort());
});

test('installer: refuses an app-named folder that holds something else', opts, () => {
  const dir = path.join(work, APP);
  write(dir, UNRELATED);
  assert.strictEqual(install(setups['1.0.0'], dir), 4);
  assert.deepStrictEqual(tree(dir), Object.keys(UNRELATED).map((f) => path.normalize(f)).sort());
  assert.ok(KEYS.every((k) => !regExists(k)));
});

test('a damaged manifest cannot name files elsewhere or use wildcards', opts, () => {
  const dir = path.join(work, APP);
  assert.strictEqual(install(setups['1.0.0'], dir), 0);
  write(work, { 'outside.txt': 'mine' });
  write(dir, { 'notes.txt': 'mine' });
  fs.writeFileSync(path.join(dir, 'install-manifest.txt'), '\ufeff' + [
    `SGT-INSTALL-MANIFEST-1|${APP}`, 'F ..\\outside.txt', 'F *', 'F resources\\app\\..\\..\\notes.txt',
    `F ${path.join(work, 'outside.txt')}`, 'D ..', 'F ', '',
  ].join('\r\n'), 'utf16le');
  assert.strictEqual(install(setups['2.0.0']), 0);
  assert.ok(fs.existsSync(path.join(work, 'outside.txt')));
  assert.ok(fs.existsSync(path.join(dir, 'notes.txt')));
});

test('a copied uninstaller does nothing in another folder', opts, async () => {
  const dir = path.join(work, APP);
  assert.strictEqual(install(setups['1.0.0'], dir), 0);
  const other = path.join(work, 'Elsewhere');
  write(other, V1);
  fs.copyFileSync(path.join(dir, UNINST), path.join(other, UNINST));
  spawnSync(path.join(other, UNINST), ['/S'], { timeout: 60000 });
  await new Promise((r) => setTimeout(r, 1500));
  assert.strictEqual(tree(other).length, Object.keys(V1).length + 1);
  assert.ok(fs.existsSync(path.join(dir, EXE)), 'the real install is untouched too');
});

test('a running app blocks install and uninstall without changing anything', opts, async () => {
  const dir = path.join(work, APP);
  assert.strictEqual(install(setups['1.0.0'], dir), 0);
  const before = tree(dir);
  const running = spawn(path.join(dir, EXE), ['-n', '60', '127.0.0.1'], { stdio: 'ignore' });
  const exited = new Promise((r) => running.on('exit', r));
  await new Promise((r) => running.on('spawn', r));
  try {
    assert.strictEqual(install(setups['2.0.0']), 3);
    spawnSync(path.join(dir, UNINST), ['/S'], { timeout: 60000 });
    await new Promise((r) => setTimeout(r, 3000));
    assert.deepStrictEqual(tree(dir), before);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'resources/app/main.js'), 'utf8'), 'v1');
  } finally {
    running.kill();
    await exited;
  }
  await uninstall(dir);
  assert.strictEqual(fs.existsSync(dir), false);
});

test('the program and Setup have the app’s own icon, in the sizes Windows asks for', () => {
  const root = path.join(__dirname, '..');
  const ico = fs.readFileSync(path.join(root, require('../package.json').build.win.icon));
  const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + 16 * i] || 256);
  for (const n of [16, 32, 48, 256]) assert.ok(sizes.includes(n), `${n} pixels`);
  const nsi = fs.readFileSync(path.join(root, 'build', 'installer.nsi'), 'utf8');
  assert.match(nsi, /MUI_ICON\s+"\$\{ROOT\}\\build\\icon\.ico"/);
});

test('the licences page names every package that ships with the app', () => {
  const pkg = require('../package.json');
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'licences.txt'), 'utf8');
  const lock = require('../package-lock.json');
  assert.deepStrictEqual([lock.version, lock.packages[''].version], [pkg.version, pkg.version], 'one version number everywhere');
  // Packages that come without a licence file need theirs on the page.
  for (const [dir, p] of Object.entries(lock.packages)) {
    if (!dir || p.dev || p.devOptional) continue;
    const at = path.join(__dirname, '..', dir);
    if (!fs.existsSync(at) || fs.readdirSync(at).some((f) => /licen[cs]e|copying/i.test(f))) continue;
    assert.ok(page.includes(`${dir.replace(/^.*node_modules\//, '')} — `), `${dir} has no licence file and is not on the page`);
  }
  for (const name of [...Object.keys(pkg.dependencies), ...Object.keys(pkg.optionalDependencies), 'Electron', 'Leaflet', 'GeoNames', 'Twemoji', 'TinyCLIP', 'ONNX Runtime']) assert.ok(page.includes(name), name);
});
