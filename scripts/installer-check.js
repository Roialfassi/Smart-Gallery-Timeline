'use strict';

/*
 * Tests the real installer on the real app, in isolation: another product name, so other
 * registry keys, another data folder and another install folder. An installed Smart Gallery
 * Timeline and its libraries are not touched, and no shortcuts are made.
 *
 *   node scripts/rebuild-native.js electron
 *   node scripts/installer-check.js [previous release, a git ref; default the last commit]
 *
 * Installs the previous release, uses it, upgrades, uses the new features, goes back,
 * upgrades again and uninstalls, comparing every photo with its original after each step.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync, spawn } = require('child_process');
const { listPayload, writeManifest, readFileList } = require('../build/payload-manifest');
const { findMakensis } = require('./build-installer');
const { openPage } = require('./browser');

const ROOT = path.join(__dirname, '..');
const OLD_REF = process.argv[2] || 'HEAD';
const APP = 'SGT Install Check';
const KEYS = [`HKCU\\Software\\${APP}`, `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP}`];
const DATA = path.join(process.env.APPDATA, APP);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-install-'));
const dir = path.join(tmp, 'Programs', APP);
const photos = path.join(tmp, 'My Photos');
const exe = path.join(dir, `${APP}.exe`);

const exists = (key) => spawnSync('reg', ['query', key]).status === 0;
const must = (ok, what) => { if (!ok) throw new Error(what); };
const say = (t) => console.log(`ok    ${t}`);
const seconds = (t) => `${((Date.now() - t) / 1000).toFixed(0)} s`;
const print = () => fs.readdirSync(photos, { recursive: true }).map(String).sort().filter((f) => fs.statSync(path.join(photos, f)).isFile())
  .map((f) => `${f} ${fs.statSync(path.join(photos, f)).mtimeMs} ${crypto.createHash('sha256').update(fs.readFileSync(path.join(photos, f))).digest('hex')}`).join('\n');

function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...options });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    c.on('error', reject);
    c.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`${path.basename(cmd)} ended with ${code}\n${out.slice(-1500)}`))));
  });
}

/** The new app packed by electron-builder, and the previous one: the same runtime with its own sources. */
async function pack() {
  const out = path.join(tmp, 'packed');
  await run(process.execPath, [path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js'), '--dir', `-c.directories.output=${out}`, `-c.productName=${APP}`,
    `-c.extraMetadata.productName=${APP}`, '-c.extraMetadata.version=9.2.0', '-c.appId=com.smartgallery.check']);
  const now = path.join(out, 'win-unpacked');
  const before = path.join(tmp, 'before');
  fs.cpSync(now, before, { recursive: true });
  const app = path.join(before, 'resources', 'app');
  const source = path.join(tmp, 'source');
  fs.mkdirSync(source);
  await run('git', ['archive', '--format=tar', '-o', path.join(tmp, 'source.tar'), OLD_REF, 'electron', 'src', 'public', 'data']);
  await run(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', path.join(tmp, 'source.tar'), '-C', source]);
  for (const part of ['electron', 'src', 'public', 'data']) { fs.rmSync(path.join(app, part), { recursive: true }); fs.cpSync(path.join(source, part), path.join(app, part), { recursive: true }); }
  const pkg = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ ...pkg, version: '9.1.0' }));
  return { now, before };
}

async function compile(name, payload, version, extra = []) {
  const { files, sizeKb } = listPayload(payload);
  const manifest = path.join(tmp, `${name}.txt`);
  const legacy = path.join(tmp, `${name}-legacy.txt`);
  writeManifest(manifest, files, APP);
  writeManifest(legacy, readFileList(path.join(ROOT, 'build', 'legacy-files.txt')), APP);
  const setup = path.join(tmp, `${name}.exe`);
  await run(findMakensis(), ['-V2', ...extra, `-DAPPNAME=${APP}`, `-DVERSION=${version}`, `-DROOT=${ROOT}`, `-DSOURCE=${payload}`, `-DOUTFILE=${setup}`,
    `-DMANIFEST=${manifest}`, `-DLEGACY_MANIFEST=${legacy}`, `-DSIZE_KB=${sizeKb}`, '-DNO_SHORTCUTS', path.join(ROOT, 'build', 'installer.nsi')]);
  return setup;
}

function install(setup) {
  const t = Date.now();
  const r = spawnSync(setup, ['/S', `/D=${dir}`], { windowsVerbatimArguments: true, timeout: 180000 });
  must(r.status === 0 && fs.existsSync(exe), `The installer ended with ${r.status}`);
  return seconds(t);
}
const versionInside = () => JSON.parse(fs.readFileSync(path.join(dir, 'resources', 'app', 'package.json'), 'utf8')).version;

/** Start the installed app with its own data folder, use it, and close it. */
async function use(fn) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SGT_CACHE_DIR;
  const page = await openPage(null, { tmp: fs.mkdtempSync(path.join(tmp, 'page-')), shots: tmp, app: { exe, args: [], env, keepProfile: true } });
  try {
    await page.until("document.readyState === 'complete' && typeof API !== 'undefined'", 30000);
    return await fn(page);
  } finally {
    page.close();
    await new Promise((r) => setTimeout(r, 2500));
  }
}
const catalogs = () => fs.readdirSync(path.join(DATA, 'cache', 'libraries')).map((n) => path.join(DATA, 'cache', 'libraries', n));
const request = (method, url, body) => `(async () => { const r = await fetch(${JSON.stringify(url)}, { method: '${method}', headers: { 'Content-Type': 'application/json' }, body: ${body === undefined ? 'undefined' : `JSON.stringify(${JSON.stringify(body)})`} }); return { status: r.status, body: await r.json() }; })()`;
const idle = async (page, url, still) => { for (let i = 0; i < 300; i++) { const { body } = await page.js(request('GET', url)); if (!still(body)) return body; await new Promise((r) => setTimeout(r, 200)); } throw new Error(`${url} never finished`); };

async function main() {
  must(!fs.existsSync(DATA) && !KEYS.some(exists), `Something of an earlier check is left: ${DATA} or ${KEYS.join(', ')}`);
  const demo = path.join(ROOT, 'demo-photos');
  fs.cpSync(path.join(demo, fs.readdirSync(demo).find((d) => d.startsWith('London'))), photos, { recursive: true });
  const original = print();
  const count = original.split('\n').length;
  const safe = (when) => must(print() === original, `Photos changed ${when}`);

  let t = Date.now();
  const { now, before } = await pack();
  say(`packed both versions (${seconds(t)})`);
  t = Date.now();
  // The previous one is only a means here, so it is compressed quickly; the new one as for a release.
  const [oldSetup, newSetup] = await Promise.all([compile('old', before, '9.1.0', ['-XSetCompressor /FINAL zlib']), compile('new', now, '9.2.0')]);
  say(`compiled both installers (${seconds(t)}), the new one is ${(fs.statSync(newSetup).size / 1e6).toFixed(0)} MB`);

  say(`installed the previous release (${install(oldSetup)})`);
  must(versionInside() === '9.1.0' && KEYS.every(exists), 'Version or registry');
  must(spawnSync(exe, ['--smoke-test'], { timeout: 60000 }).status === 0, 'Smoke test of the previous release');
  await use(async (page) => {
    must((await page.js(request('POST', '/api/projects/link', { baseDir: photos, name: 'Check', confirmed: true }))).status === 200, 'Could not open the folder');
    await page.js(request('POST', '/api/scan', {}));
    await idle(page, '/api/scan/status', (s) => s.running);
    must((await page.js(request('POST', '/api/photos/favorite', { ids: [1, 2], favorite: true }))).status === 200, 'Favorites');
    must((await page.js(request('POST', '/api/albums', { name: 'Kept', ids: [3, 4, 5] }))).status === 200, 'Album');
  });
  safe('while using the previous release');
  say('used it: folder opened, two favorites, one album');
  const [catalog] = catalogs();

  fs.writeFileSync(path.join(dir, 'my notes.txt'), 'not part of the app');
  say(`upgraded (${install(newSetup)})`);
  must(versionInside() === '9.2.0' && fs.existsSync(path.join(dir, 'my notes.txt')), 'Version, or a file that is not ours was removed');
  must(!fs.existsSync(path.join(dir, 'resources', 'app', 'scripts')), 'Leftovers');
  must(spawnSync(exe, ['--smoke-test'], { timeout: 60000 }).status === 0, 'Smoke test of the new version');
  const kept = async (page) => {
    const stats = (await page.js(request('GET', '/api/stats'))).body;
    const { albums } = (await page.js(request('GET', '/api/albums'))).body;
    must(stats.total === count && stats.favorites === 2 && albums.length === 1 && albums[0].name === 'Kept' && albums[0].count === 3, `Lost something: ${JSON.stringify([stats.total, stats.favorites, albums])}`);
  };
  await use(async (page) => {
    must((await page.js(request('POST', '/api/projects/open', { baseDir: photos }))).status === 200, 'Could not open the library after the upgrade');
    await kept(page);
    await page.js(request('POST', '/api/analysis/start', {}));
    const a = await idle(page, '/api/analysis', (s) => s.running);
    must(a.analysed === count, `Analysis in the packaged app: ${JSON.stringify(a)}`);
    const ids = (await page.js(request('GET', '/api/layout'))).body.ids;
    const story = (await page.js(request('POST', '/api/stories', { ids, length: 10 }))).body;
    await page.js(request('POST', `/api/stories/${story.id}/export`, {}));
    const e = await idle(page, '/api/export/status', (s) => s.running);
    must(e.lastResult && fs.statSync(e.lastResult.path).size > 50000, `Video in the packaged app: ${JSON.stringify(e)}`);
  });
  safe('during the upgrade');
  const backups = path.join(catalog, fs.existsSync(path.join(catalog, 'backups')) ? 'backups' : '.smartgallery/backups');
  const backup = fs.readdirSync(backups).filter((f) => f.endsWith('.db')).sort().pop();
  must(backup, 'No backup was made before the catalog changed');
  say(`the library came along; analysis and a story video work in the installed app; the old catalog was kept as ${backup}`);

  say(`went back to the previous release (${install(oldSetup)})`);
  await use(async (page) => {
    const r = await page.js(request('POST', '/api/projects/open', { baseDir: photos }));
    must(r.status >= 400 && r.body.errorCode === 'CATALOG_TOO_NEW', `Expected a refusal: ${JSON.stringify(r)}`);
  });
  say('it refuses the newer catalog instead of damaging it');
  const db = path.join(path.dirname(backups), 'gallery.db');
  must(fs.existsSync(db), `No catalog at ${db}`);
  for (const end of ['', '-wal', '-shm']) if (fs.existsSync(db + end)) fs.renameSync(db + end, `${db}${end}.newer`);
  fs.copyFileSync(path.join(backups, backup), db);
  await use(async (page) => {
    must((await page.js(request('POST', '/api/projects/open', { baseDir: photos }))).status === 200, 'Could not open the restored catalog');
    await kept(page);
  });
  safe('while going back');
  say('with the backup in place it opens again, favorites and album included');

  install(newSetup);
  await use(async (page) => { must((await page.js(request('POST', '/api/projects/open', { baseDir: photos }))).status === 200, 'Second upgrade'); await kept(page); });
  spawnSync(path.join(dir, `Uninstall ${APP}.exe`), ['/S'], { timeout: 60000 });
  for (let i = 0; i < 300 && (exists(KEYS[1]) || fs.existsSync(exe)); i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 1000));
  const left = fs.readdirSync(dir, { recursive: true }).map(String);
  must(left.join() === 'my notes.txt', `Left after uninstalling: ${left.slice(0, 5)}`);
  must(!KEYS.some(exists), 'Registry keys are left');
  must(fs.existsSync(db), 'The library was removed with the app');
  safe('by uninstalling');
  say('uninstalled: the app and its registry keys are gone; photos, libraries and a file that is not ours remain');
}

main().then(() => 0, (e) => { console.error(`FAIL  ${e.message}`); return 1; }).then((code) => {
  // Only what this check made under its own name.
  const un = path.join(dir, `Uninstall ${APP}.exe`);
  if (fs.existsSync(un)) spawnSync(un, ['/S', `_?=${dir}`], { windowsVerbatimArguments: true, timeout: 60000 });
  for (const k of KEYS) if (exists(k)) spawnSync('reg', ['delete', k, '/f']);
  for (const d of [DATA, tmp]) try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); } catch (_) { console.log(`Could not delete ${d}`); }
  process.exit(code);
});
