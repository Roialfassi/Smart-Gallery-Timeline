'use strict';

/*
 * Ends the app the hard way, as a power failure or Task Manager would, at several moments of
 * every long job, starts it again and looks at what is left:
 *
 *   the catalog is sound, the originals are byte for byte the same, no half-made file has a
 *   finished name, and doing the job again completes it.
 *
 *   node scripts/interrupt-check.js [folder with photos] [model folder] [only: words of job names]
 *
 * The photos are copied to a temporary folder first. Without a model folder the job for searching
 * by content is left out, and said so.
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const ffmpeg = require('ffmpeg-static');
const Database = require('better-sqlite3');
const { MIGRATIONS } = require('../src/db/migrations');
const model = require('../src/services/discovery/model');

const ROOT = path.join(__dirname, '..');
const [photos = path.join(ROOT, 'assets', 'demo'), modelDir, ...only] = process.argv.slice(2);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-interrupt-'));
const cache = path.join(tmp, 'cache');
const originals = path.join(tmp, 'Originals');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];

let child = null;
let base = '';
async function start() {
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => r(p)); }); });
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { env: { ...process.env, PORT: String(port), SGT_CACHE_DIR: cache }, stdio: 'ignore' });
  for (const end = Date.now() + 15000; ;) {
    try { if ((await fetch(`${base}/api/health`)).ok) return; } catch (_) { /* not yet */ }
    if (Date.now() > end) throw new Error('The app did not start');
    await sleep(40);
  }
}
/** No goodbye: nothing gets to finish or tidy up. */
const kill = () => new Promise((r) => { const c = child; child = null; if (!c || c.exitCode !== null) { r(); return; } c.once('exit', r); c.kill('SIGKILL'); });
async function api(method, url, body, quiet = false) {
  try {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok && !quiet) throw new Error(`${url}: ${j.message}`);
    return { status: r.status, ...j };
  } catch (e) { if (quiet) return null; throw e; }
}
async function until(fn, ms = 180000) { for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) { const v = await fn(); if (v) return v; } throw new Error('Took too long'); }

const walk = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)) : []);
const fingerprint = (dir) => walk(dir).filter((f) => !f.includes('.smartgallery')).sort().map((f) => `${f}|${fs.statSync(f).mtimeMs}|${crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex')}`).join('\n');
const catalogIn = (dir) => path.join(dir, 'gallery.db');
/** Read with a connection of its own. */
function look(file, fn) { const db = new Database(file, { readonly: true, fileMustExist: true }); try { return fn(db); } finally { db.close(); } }
const sound = (file) => look(file, (db) => { const a = db.pragma('integrity_check', { simple: true }); const b = db.pragma('foreign_key_check').length; return a === 'ok' && !b ? null : `${a}, ${b} broken links`; });

/**
 * Run `job.go` and end the app at several moments of it. `job.done(before)` says when it has
 * finished by itself, `job.after()` returns what is wrong once the library is open again.
 */
async function interrupt(job, at = [0.03, 0.2, 0.45, 0.7, 0.92]) {
  if (only.length && !only.some((o) => job.name.includes(o))) return;
  await job.reset();
  const t = performance.now();
  await job.go();
  await job.done();
  const took = performance.now() - t;
  let bad = 0;
  let cut = 0;
  for (const part of at) {
    await job.reset();
    const going = Promise.resolve(job.go()).catch(() => {});
    await sleep(Math.max(1, took * part));
    const unfinished = job.unfinished ? await job.unfinished() : true;
    await kill();
    await going;
    if (unfinished) cut++;
    const wrong = [];
    try {
      await start();
      wrong.push(...[].concat(await job.after()).filter(Boolean));
    } catch (e) { wrong.push(e.message); }
    if (fingerprint(originals) !== before) wrong.push('originals changed');
    if (wrong.length) { bad++; problems.push(job.name); console.log(`FAIL  ${job.name}, ended after ${Math.round(took * part)} ms: ${wrong.join('; ')}`); }
  }
  if (!bad) console.log(`ok    ${job.name}: ended at ${at.length} moments of ${(took / 1000).toFixed(1)} s${job.unfinished ? `, ${cut} of them while it was under way` : ''}`);
}
let before = '';

async function main() {
  fs.cpSync(photos, originals, { recursive: true, preserveTimestamps: true, filter: (f) => !/\.json$|\.smartgallery/.test(f) });
  if (modelDir) fs.cpSync(modelDir, path.join(cache, 'models', model.KEY), { recursive: true });
  before = fingerprint(originals);
  const total = walk(originals).length;
  await start();

  // A library with copies, for importing into.
  let n = 0;
  let copied = '';
  const idle = () => until(async () => { const s = await api('GET', '/api/scan/status'); return !s.running && s; });
  await interrupt({
    name: 'import',
    async reset() { copied = path.join(tmp, `Copies ${++n}`); await api('POST', '/api/projects/new', { baseDir: copied, name: `Copies ${n}` }); },
    go: () => api('POST', '/api/import/folders', { sources: [originals] }), done: idle,
    unfinished: async () => { const s = await api('GET', '/api/scan/status', undefined, true); return !!s && s.running; },
    async after() {
      const wrong = [];
      await api('POST', '/api/projects/open', { baseDir: copied });
      const file = catalogIn(path.join(copied, '.smartgallery'));
      wrong.push(sound(file));
      const missing = look(file, (db) => db.prepare("SELECT file_path FROM photos WHERE status = 'active'").pluck().all()).filter((f) => !fs.existsSync(f));
      if (missing.length) wrong.push(`${missing.length} photos in the catalog without a file`);
      await api('POST', '/api/import/folders', { sources: [originals] });
      await idle();
      await api('POST', '/api/scan', {}); // as the app does by itself after opening
      await idle();
      const half = /\.sgt-[0-9a-f]{8}\.part$/; // never taken for a photo; a scan deletes them when they are ten minutes old
      const hashes = (dir) => walk(dir).filter((f) => !f.includes('.smartgallery') && !half.test(f)).map((f) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex')).sort();
      const [a, b] = [new Set(hashes(originals)), hashes(copied)];
      if (new Set(b).size !== a.size || b.length !== a.size || !b.every((h) => a.has(h))) wrong.push(`after importing again: ${b.length} files, ${new Set(b).size} different, for ${a.size} photos`);
      const known = look(file, (db) => db.prepare("SELECT COUNT(*) FROM photos WHERE status = 'active'").pluck().get());
      if (known !== a.size) wrong.push(`${known} photos in the catalog instead of ${a.size}`);
      return wrong;
    },
  });

  // Everything else happens in a linked library.
  const open = async () => { const r = await api('POST', '/api/projects/open', { baseDir: originals }, true); if (!r || r.status !== 200) throw new Error(`The library does not open: ${r && r.message}`); return r.project; };
  const { project } = await api('POST', '/api/projects/link', { baseDir: originals, name: 'Linked' });
  const dir = project.catalogDir;
  const file = catalogIn(dir);
  const scan = async () => { await api('POST', '/api/scan', {}); return idle(); };
  const known = () => look(file, (db) => db.prepare("SELECT COUNT(*) FROM photos WHERE status = 'active'").pluck().get());
  await interrupt({
    name: 'scan',
    async reset() { await api('POST', '/api/projects/link', { baseDir: originals, name: 'Linked' }, true); await open(); const p = await api('GET', '/api/photos/ids?q=', undefined, true); void p; },
    go: scan, done: idle,
    async after() { await open(); const w = [sound(file)]; await scan(); if (known() !== total) w.push(`${known()} of ${total} photos`); return w; },
  }, [0.05, 0.3, 0.6]);
  await open();
  await scan();
  const { ids } = await api('POST', '/api/photos/ids', { q: '' });
  await api('POST', '/api/photos/favorite', { ids: ids.slice(0, 7), favorite: true });
  await api('POST', '/api/albums', { name: 'Kept', ids: ids.slice(0, 5) });
  const mine = () => look(file, (db) => { const a = db.prepare('SELECT COUNT(*) FROM photos WHERE favorite = 1').pluck().get(); const b = db.prepare("SELECT COUNT(*) FROM album_photos JOIN albums ON albums.id = album_id WHERE name = 'Kept'").pluck().get(); return a === 7 && b === 5 ? null : `${a} of 7 favorites, ${b} of 5 album photos`; });
  const checked = async () => { await open(); return [sound(file), mine()]; };

  const analysis = async () => { const a = await api('GET', '/api/analysis', undefined, true); return !!a && !a.running && a.analysed >= a.total; };
  await interrupt({
    name: 'photo analysis',
    async reset() { await open(); await api('DELETE', '/api/analysis'); },
    go: () => api('POST', '/api/analysis/start', {}), done: () => until(analysis),
    async after() { const w = await checked(); await api('POST', '/api/analysis/start', {}); await until(analysis); return w; },
  });
  if (modelDir) {
    const described = async () => { const s = await api('GET', '/api/discovery', undefined, true); return !!s && !s.running && s.described >= s.total; };
    await interrupt({
      name: 'reading for searches by content',
      async reset() { await open(); await api('DELETE', '/api/discovery'); },
      go: () => api('POST', '/api/discovery/start', {}), done: () => until(described),
      async after() {
        const w = await checked();
        await until(described); // continues by itself
        const r = await api('GET', '/api/search/visual?q=a%20boat');
        if (r.state !== 'ok') w.push(`searching says ${r.state}`);
        return w;
      },
    }, [0.1, 0.5, 0.85]);
  } else console.log('left out: reading for searches by content (no model folder given)');

  await interrupt({
    name: 'making a story',
    async reset() { await open(); },
    go: () => api('POST', '/api/stories', { ids, length: 60 }, true), done: async () => {},
    async after() {
      const w = await checked();
      for (const s of (await api('GET', '/api/stories')).stories) if (!(await api('GET', `/api/stories/${s.id}`)).doc.scenes.length) w.push('an empty story');
      const s = await api('POST', '/api/stories', { ids, length: 60 });
      if (s.doc.scenes.length < 5) w.push('no story afterwards');
      return w;
    },
  });

  const story = await api('POST', '/api/stories', { ids, length: 15 });
  const videos = () => walk(dir).filter((f) => f.endsWith('.mp4'));
  const exported = () => until(async () => { const s = await api('GET', '/api/export/status', undefined, true); return !!s && !s.running; });
  const make = () => api('POST', `/api/stories/${story.id}/export`, {});
  await interrupt({
    name: 'making a video',
    async reset() { await open(); for (const f of videos()) fs.rmSync(f, { force: true, maxRetries: 10, retryDelay: 100 }); },
    go: make, done: exported,
    async after() {
      const w = await checked();
      // On a fast run it may have been ready before the app was ended; then it has to be all there.
      const ready = videos().filter((f) => !/\.partial\.mp4$/.test(f));
      for (const f of ready) { const r = spawnSync(ffmpeg, ['-v', 'error', '-i', f, '-f', 'null', '-'], { encoding: 'utf8' }); if (r.status !== 0 || r.stderr) w.push('an unfinished video looks finished'); }
      await sleep(500);
      const r = await make();
      void r;
      await exported();
      const left = videos();
      if (left.length !== ready.length + 1 || left.some((f) => /partial/.test(f))) w.push(`afterwards: ${left.map((f) => path.basename(f)).join(', ') || 'no video'}`);
      return w;
    },
  }, [0.1, 0.5, 0.85]);

  // Copies of a large catalog, and putting one back.
  const big = path.join(tmp, 'Large');
  const bigDir = path.join(big, '.smartgallery');
  fs.mkdirSync(bigDir, { recursive: true });
  fs.writeFileSync(path.join(big, 'a.txt'), 'x');
  const old = path.join(tmp, 'v3.db');
  { // as the third version of the catalog left it, with 60,000 photos
    const db = new Database(old);
    for (const m of MIGRATIONS.slice(0, 3)) db.transaction(() => { m.up(db); db.pragma(`user_version = ${m.version}`); })();
    db.prepare("INSERT INTO directories (id, path, status) VALUES (1, ?, 'idle')").run(big);
    const add = db.prepare(`INSERT INTO photos (directory_id, file_path, file_name, folder_name, file_size, mtime, content_hash, format, date_taken, date_local, favorite, status, width, height) VALUES (1, ?, ?, 'x', 1, 1, ?, 'jpg', ?, ?, ?, 'active', 300, 200)`);
    db.transaction(() => { for (let i = 0; i < 60000; i++) { const at = new Date(1.2e12 + i * 3.6e6).toISOString(); add.run(path.join(big, `${i}.jpg`), `${i}.jpg`, `h${i}`, at, at.slice(0, 19), i % 100 ? 0 : 1); } })();
    db.close();
  }
  const place = () => { for (const f of fs.readdirSync(bigDir)) fs.rmSync(path.join(bigDir, f), { recursive: true, force: true }); fs.copyFileSync(old, catalogIn(bigDir)); };
  const all = () => look(catalogIn(bigDir), (db) => { const [a, b, v] = [db.prepare('SELECT COUNT(*) FROM photos').pluck().get(), db.prepare('SELECT SUM(favorite) FROM photos').pluck().get(), db.pragma('user_version', { simple: true })]; return a === 60000 && b === 600 && v === MIGRATIONS.length ? null : `${a} photos, ${b} favorites, version ${v}`; });
  const openBig = () => api('POST', '/api/projects/open', { baseDir: big });
  await interrupt({
    name: 'upgrading the catalog',
    async reset() { await kill(); await start(); place(); },
    go: openBig, done: async () => {},
    async after() {
      const w = [];
      await openBig();
      w.push(sound(catalogIn(bigDir)), all());
      if (walk(path.join(bigDir, 'backups')).some((f) => !/\.db$/.test(f)) ) w.push('a half-made backup was left');
      return w;
    },
  }, [0.02, 0.1, 0.25, 0.4, 0.55, 0.7, 0.85]);

  await kill(); await start(); place(); await openBig();
  await interrupt({
    name: 'making a backup',
    async reset() { await openBig(); },
    go: () => api('POST', '/api/backups', {}, true), done: async () => {},
    async after() {
      await openBig();
      const w = [sound(catalogIn(bigDir)), all()];
      if ((await api('GET', '/api/backups')).backups.some((b) => !b.usable || b.photos !== 60000)) w.push('an incomplete backup is offered');
      return w;
    },
  }, [0.1, 0.5, 0.9]);

  await openBig();
  const { name } = await api('POST', '/api/backups', {});
  await interrupt({
    name: 'putting a backup back',
    async reset() { await openBig(); await api('POST', '/api/albums', { name: 'Newer' }); },
    go: () => api('POST', '/api/projects/restore', { baseDir: big, name }, true), done: async () => {},
    async after() {
      await openBig();
      const w = [sound(catalogIn(bigDir)), all()];
      if (fs.readdirSync(bigDir).some((f) => f.endsWith('.restoring'))) w.push('a half-made catalog was left');
      if (!(await api('GET', '/api/backups')).backups.some((b) => b.name === name)) w.push('the backup is gone');
      return w;
    },
  }, [0.05, 0.2, 0.35, 0.5, 0.65, 0.8, 0.95]);

  console.log(fingerprint(originals) === before ? `ok    all ${total} original photos are exactly as they were` : 'FAIL  originals changed');
}
main().catch((e) => { problems.push('check'); console.error(e); }).finally(async () => {
  await kill();
  await sleep(700);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); } catch (_) { console.log(`Could not delete ${tmp}`); }
  console.log(problems.length ? `${problems.length} problems` : 'Every interruption was recovered from');
  process.exit(problems.length ? 1 : 0);
});
