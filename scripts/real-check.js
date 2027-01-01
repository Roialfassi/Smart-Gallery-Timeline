'use strict';

/*
 * A folder of real photos, used the way a person does: opened as a linked library, read in,
 * closed and opened again, searched, scrolled and paged through for a while. The other bench
 * scripts use generated catalogs; this one reads real files from whatever drive they are on.
 *
 *   node scripts/real-check.js <folder> [rounds of browsing, 12]
 *
 * Nothing is written to the folder, which is checked at the end: names, sizes, dates, and the
 * bytes of 300 of the files. The catalog and previews go to a temporary folder.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');
const { openPage } = require('./browser');

const [folder, rounds = '12'] = process.argv.slice(2);
if (!folder) { console.error('Usage: node scripts/real-check.js <folder> [rounds]'); process.exit(1); }

if (process.env.SGT_REAL_SERVER) {
  const server = require('../src/api/server').createApp().listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
  process.on('message', () => process.send({ mb: Math.round(process.memoryUsage().rss / 1e6) }));
  process.on('disconnect', () => process.exit(0));
} else main().catch((e) => { console.error(e); process.exit(1); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const at = (l, p) => { const s = [...l].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]); };

function fingerprint(dir) {
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();
  const h = crypto.createHash('sha1');
  const every = Math.max(1, Math.floor(files.length / 300));
  files.forEach((f, i) => { const s = fs.statSync(f); h.update(`${f}|${s.size}|${s.mtimeMs}`); if (i % every === 0) h.update(fs.readFileSync(f)); });
  return h.digest('hex');
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-real-'));
  const dir = path.resolve(folder);
  const before = fingerprint(dir);
  const child = fork(__filename, process.argv.slice(2), { env: { ...process.env, SGT_REAL_SERVER: '1', SGT_CACHE_DIR: path.join(tmp, 'cache') } });
  const { port } = await new Promise((r) => child.once('message', r));
  const memory = () => new Promise((r) => { child.once('message', (m) => r(m.mb)); child.send('memory'); });
  const base = `http://127.0.0.1:${port}`;
  const api = async (method, url, body) => { const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); const j = await r.json(); if (!r.ok) throw new Error(j.message); return j; };

  await api('POST', '/api/projects/link', { baseDir: dir, name: 'Real photos' });
  let t = performance.now();
  await api('POST', '/api/scan', {});
  let peak = 0;
  const waits = []; // how long the app takes to answer while it reads
  let s;
  do { await sleep(500); const q = performance.now(); s = await api('GET', '/api/scan/status'); await api('GET', '/api/stats'); waits.push(performance.now() - q); peak = Math.max(peak, await memory()); } while (s.running);
  const took = (performance.now() - t) / 1000;
  const { total } = await api('GET', '/api/stats');
  if (!total) throw new Error(`Nothing was read: ${s.error || 'no photos'}`);
  const r = s.lastResult || {};
  console.log(`read ${total} photos in ${took.toFixed(0)} s (${(total / took).toFixed(0)} a second), server at most ${peak} MB, answers meanwhile p95 ${at(waits, 0.95)} ms${r.failed ? `, ${r.failed} could not be read` : ''}`);
  t = performance.now();
  await api('POST', '/api/scan', {});
  do { await sleep(100); s = await api('GET', '/api/scan/status'); } while (s.running);
  console.log(`looking for changes: ${((performance.now() - t) / 1000).toFixed(1)} s`);

  const page = await openPage(`${base}/`, { tmp, shots: tmp });
  await page.until("document.readyState === 'complete' && typeof App !== 'undefined' && App.stats && App.stats.total > 0 && App.busy() === false", 120000);
  await page.js('App.closeProject()');
  const openIt = `(async () => { const t = performance.now(); document.querySelector('#launcher').hidden = true; const r = await API.openProject(${JSON.stringify(dir)}); await App.openProject(r.project, { fresh: true }); App.go('timeline'); while (!document.querySelector('#view-timeline .tile.loaded')) await new Promise((q) => setTimeout(q, 5)); return performance.now() - t; })()`;
  const opened = [];
  for (let i = 0; i < 4; i++) { opened.push(await page.js(openIt)); await page.until('App.busy() === false', 120000); await page.js('App.closeProject()'); await sleep(200); }
  console.log(`opening until the first photo is seen: ${opened.map((x) => Math.round(x)).join(', ')} ms`);
  await page.js(openIt);
  await page.until('App.busy() === false', 120000);

  const words = ['2023', 'jan', 'img', '2006', 'canon', 'dec', 'summer', 'jpg', '0001', 'november 2006', 'nikon', '2007', 'photo', 'march', 'weekend', '000'];
  const times = [];
  for (let i = 0; i < 64; i++) { const q = performance.now(); await api('GET', `/api/search?q=${encodeURIComponent(words[i % words.length] + (i < 16 ? '' : ` ${i % 10}`))}`).catch(() => api('GET', `/api/library/search?q=${words[i % words.length]}`)); times.push(performance.now() - q); }
  console.log(`ordinary searches: median ${at(times, 0.5)} ms, p95 ${at(times, 0.95)} ms`);

  // Browsing: scrolling through the timeline, paging through photos, the map, a search.
  const heap = async () => { await page.send('HeapProfiler.collectGarbage'); const m = await page.send('Runtime.getHeapUsage'); const d = await page.js("document.getElementsByTagName('*').length"); return { mb: m.usedSize / 1e6, nodes: d }; };
  await page.send('HeapProfiler.enable');
  const line = [];
  for (let k = 0; k <= Number(rounds); k++) {
    if (k) {
      await page.js(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        App.go('timeline'); await wait(150);
        const g = Timeline.grid; const sc = g.scroller;
        for (let i = 0; i < 25; i++) { sc.scrollTop = (sc.scrollHeight * ((i * 7 + ${k}) % 25)) / 25; await wait(45); }
        const ids = App.visibleIds(); Viewer.open(ids[${k} * 13 % ids.length], ids); await wait(200);
        for (let i = 0; i < 12; i++) { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); await wait(70); }
        Viewer.close();
        App.go('map'); await wait(200); App.go('albums'); await wait(80); App.go('home'); await wait(200);
        await Search.apply('${2006 + (k % 3)}'); await wait(150); await Search.apply(''); await wait(150);
      })()`);
    }
    const h = await heap();
    line.push({ ...h, server: await memory() });
  }
  const show = (i) => `${line[i].mb.toFixed(1)} MB page, ${line[i].nodes} elements, ${line[i].server} MB server`;
  const mid = line.length >> 1;
  console.log(`memory at the start: ${show(0)}\n        after ${mid} rounds: ${show(mid)}\n        after ${line.length - 1} rounds: ${show(line.length - 1)}`);
  if (page.errors.length) console.log(`Errors in the page: ${[...new Set(page.errors)].slice(0, 5).join(' | ')}`);
  page.close();
  child.disconnect();
  await sleep(800);
  const same = fingerprint(dir) === before;
  console.log(same ? 'ok    the folder is exactly as it was' : 'FAIL  something in the folder changed');
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); } catch (_) { console.log(`Could not delete ${tmp}`); }
  process.exit(same ? 0 : 1);
}
