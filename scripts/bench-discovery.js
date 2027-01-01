'use strict';

/*
 * Searching by content in libraries of different sizes: time to the answer, memory, disk.
 *
 *   node scripts/bench-discovery.js <folder with the downloaded model> [1000 10000 50000 100000]
 *
 * The libraries are those of bench-library.js in a temporary folder. Their photos get
 * made-up descriptions: comparing takes as long with those as with real ones. What is found
 * says nothing here; evaluate-search.js measures that with real photos.
 */

const { fork, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const at = (list, q) => { const s = [...list].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]); };

async function serve(base, count) {
  await require('./bench-library').build(count, base);
  const project = require('../src/services/project');
  const { getDb, setMeta } = require('../src/db/database');
  const { KEY } = require('../src/services/discovery/model');
  project.closeProject();
  project.openProject(base);
  const db = getDb();
  const size = () => { db.pragma('wal_checkpoint(TRUNCATE)'); return db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true }); };
  const before = size();
  let seed = 7;
  const put = db.prepare('INSERT INTO photo_vectors (content_hash, model, vector, common) VALUES (?, ?, ?, ?)');
  db.transaction(() => {
    db.prepare("UPDATE photos SET content_hash = substr('00000000' || id, -8) || substr(content_hash, 9)").run();
    for (const hash of db.prepare('SELECT content_hash FROM photos ORDER BY id').pluck().all()) {
      const v = Buffer.alloc(512);
      for (let i = 0; i < 512; i++) { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; v.writeInt8((seed >>> 16) % 23 - 11, i); }
      put.run(hash, KEY, v, 12);
    }
    setMeta(db, 'discovery_mode', 'paused');
  })();
  const extra = size() - before;
  const server = require('../src/api/server').createApp().listen(0, '127.0.0.1', () => process.send({ port: server.address().port, extra }));
  process.on('message', () => process.send({ rss: process.memoryUsage().rss }));
}

/** Memory of the processes a process has started. */
function childrenMB(pid) {
  if (process.platform !== 'win32') return null;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid} AND Name='node.exe'" | Measure-Object WorkingSetSize -Sum).Sum`], { encoding: 'utf8' });
  return Math.round(Number(out) / 1048576);
}

async function measure(count, model) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-bench-content-'));
  const cache = path.join(tmp, 'cache');
  const { KEY } = require('../src/services/discovery/model');
  fs.mkdirSync(path.join(cache, 'models'), { recursive: true });
  fs.cpSync(model, path.join(cache, 'models', KEY), { recursive: true });
  const child = fork(__filename, ['--serve', path.join(tmp, 'lib'), String(count)], { env: { ...process.env, SGT_CACHE_DIR: cache } });
  const once = () => new Promise((resolve, reject) => { child.once('message', resolve); child.once('exit', () => reject(new Error('The server stopped'))); });
  try {
    const { port, extra } = await once();
    const get = async (url) => { const t = performance.now(); const r = await fetch(`http://127.0.0.1:${port}/api${url}`); const body = await r.json(); if (!r.ok) throw new Error(JSON.stringify(body)); return { ms: performance.now() - t, body }; };
    const look = (q) => get(`/search/visual?q=${encodeURIComponent(q)}`);
    await get('/library/stats').catch(() => {});
    const first = await look('sunset over the sea');
    if (first.body.compared < count * 0.99) throw new Error(`Only ${first.body.compared} compared`);
    const fresh = [];
    const again = [];
    const within = [];
    const things = ['snowy mountains', 'birthday cake', 'boats', 'castle', 'children playing', 'red car', 'bicycle', 'waterfall', 'market stall', 'bridge', 'horse', 'fireworks'];
    for (const q of things) fresh.push((await look(q)).ms);
    for (const q of things) again.push((await look(q)).ms);
    for (const q of things) within.push((await look(`${q} Italy 2022`)).ms);
    // Ordinary requests while the process is comparing.
    const beside = [];
    let busy = true;
    const load = (async () => { for (const q of things) await look(`${q} at night`); busy = false; })();
    while (busy) beside.push((await get('/search?q=paris')).ms);
    await load;
    const memory = childrenMB(child.pid);
    child.send('rss');
    const { rss } = await once();
    return { photos: count, firstMs: Math.round(first.ms), newWordsMedianMs: at(fresh, 0.5), newWordsP95Ms: at(fresh, 0.95), sameWordsMedianMs: at(again, 0.5), withFiltersMedianMs: at(within, 0.5), ordinarySearchMeanwhileP95Ms: at(beside, 0.95), searchProcessMB: memory, serverMB: Math.round(rss / 1048576), catalogGrowsMB: Math.round(extra / 1e5) / 10 };
  } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 800));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
}

if (process.argv[2] === '--serve') serve(process.argv[3], Number(process.argv[4])).catch((e) => { console.error(e); process.exit(1); });
else {
  const [model, ...sizes] = process.argv.slice(2);
  if (!model) { console.error('Usage: node scripts/bench-discovery.js <model folder> [sizes]'); process.exit(1); }
  (async () => {
    const rows = [];
    for (const n of sizes.length ? sizes.map(Number) : [1000, 10000, 50000, 100000]) rows.push(await measure(n, path.resolve(model)));
    console.table(rows);
  })().catch((e) => { console.error(e); process.exit(1); });
}
