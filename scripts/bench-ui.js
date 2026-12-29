'use strict';

/*
 * Measures the interface in a real browser against the libraries of bench-library.js.
 *
 *   node scripts/bench-ui.js [folder] [1000,10000,50000,100000]
 *
 * Libraries are built in the folder when missing. Results are printed and written to
 * <folder>/results.json. The server runs in its own process, as in real use, and sizes
 * are measured one after the other so that they don't disturb each other.
 */

const { fork } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

if (process.argv[2] === '--serve') { serve(process.argv[3]); return; }

async function serve(base) {
  const project = require('../src/services/project');
  const { createApp } = require('../src/api/server');
  const t0 = performance.now();
  project.openProject(base);
  const server = createApp().listen(0, '127.0.0.1', () => process.send({ port: server.address().port, openMs: performance.now() - t0 }));
  process.on('message', () => process.send({ rss: process.memoryUsage().rss }));
}

const { openPage } = require('./browser');
const p = (list, q) => { const s = [...list].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] * 10) / 10; };

const QUERIES = ['italy', 'italy 2022', 'tokyo april 2019', 'paris favorites', 'favorites', 'christmas', '2019', 'beach', 'canon', 'dog 2021',
  'summer 2020', 'new york', 'img_0042', 'since 2023 family', 'london or paris', 'japan', 'december', 'iphone 12 beach', 'rome -food', 'garden school'];

/** Runs before the page's own scripts: notes when the first photos are on screen. */
const WATCH = `(() => { const look = () => {
  const n = document.querySelectorAll('.tile.loaded').length;
  if (n && !window.__first) window.__first = performance.now();
  if (n && n === document.querySelectorAll('.tile').length) { window.__screen = performance.now(); return; } // the first screen is complete
  requestAnimationFrame(look); }; requestAnimationFrame(look); })()`;

async function measure(count, folder) {
  const base = path.join(folder, `lib${count}`);
  const env = { ...process.env, SGT_CACHE_DIR: path.join(folder, `cache${count}`) };
  const child = fork(__filename, ['--serve', base], { env });
  const ready = await new Promise((resolve, reject) => { child.once('message', resolve); child.once('exit', () => reject(new Error('The server stopped'))); });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-bench-'));
  const url = `http://127.0.0.1:${ready.port}/`;
  const page = await openPage('about:blank', { tmp, shots: tmp });
  const out = { photos: count, openLibraryMs: Math.round(ready.openMs) };
  try {
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH });
    await page.send('Performance.enable');
    const load = async () => {
      await page.send('Page.navigate', { url: `${url}?n=${Math.random()}#timeline` });
      await page.until('window.__screen > 0', 20000);
      return page.js('({ first: Math.round(__first), screen: Math.round(__screen) })');
    };
    out.coldOpen = await load(); // server caches and browser cache both empty
    const warm = [];
    for (let i = 0; i < 5; i++) warm.push(await load());
    out.warmOpen = { firstPhotoMedian: p(warm.map((w) => w.first), 0.5), firstPhotoWorst: p(warm.map((w) => w.first), 1), firstScreenMedian: p(warm.map((w) => w.screen), 0.5) };

    // Typing: from the key press to results on screen, including the short typing pause.
    out.typing = await page.js(`(async () => {
      const input = document.querySelector('#searchInput'); const panel = document.querySelector('#searchPanel'); const times = [];
      input.focus();
      for (const q of ${JSON.stringify(QUERIES)}) {
        const done = new Promise((r) => { const o = new MutationObserver(() => { o.disconnect(); requestAnimationFrame(() => r()); }); o.observe(panel, { childList: true }); });
        const t = performance.now(); input.value = q; input.dispatchEvent(new Event('input')); await done; times.push(performance.now() - t);
      }
      input.value = ''; input.blur(); return times; })()`);
    // Applying a search or a filter: from the click to the new grid being drawn.
    out.apply = await page.js(`(async () => {
      const times = []; const canvas = document.querySelector('#view-timeline .grid-canvas'); const scroller = document.querySelector('#timelineScroller');
      for (const q of [...${JSON.stringify(QUERIES)}, '']) {
        const done = new Promise((r) => { const o = new MutationObserver(() => { o.disconnect(); requestAnimationFrame(() => r()); }); o.observe(scroller, { childList: true, subtree: true }); });
        const t = performance.now(); Search.apply(q); await done; times.push(performance.now() - t);
      }
      return times; })()`);
    for (const k of ['typing', 'apply']) out[k] = { medianMs: p(out[k], 0.5), p95Ms: p(out[k], 0.95), worstMs: p(out[k], 1) };

    await page.until("document.querySelectorAll('.tile.loaded').length > 3");
    // Steady scrolling at about three screens a second for five seconds, then a drag
    // through the whole library on the ruler. The browser compiles each kind of drawing the first
    // time it is needed (100-170 ms each, once per installation), so the first pass is kept apart.
    const scrolling = () => page.js(`(async () => {
      const s = document.querySelector('#timelineScroller'); const frames = []; let dom = 0; let blank = 0; let seen = 0;
      const run = (ms, step) => new Promise((done) => { const t0 = performance.now(); let last = t0; const tick = (now) => {
        frames.push(now - last); last = now; step(now - t0); dom = Math.max(dom, document.getElementsByTagName('*').length);
        if (frames.length % 10 === 0) { const b = s.getBoundingClientRect(); for (const t of document.querySelectorAll('.tile')) { const r = t.getBoundingClientRect(); if (r.bottom > b.top && r.top < b.bottom) { seen++; if (!t.classList.contains('loaded')) blank++; } } }
        if (now - t0 < ms) requestAnimationFrame(tick); else done(); }; requestAnimationFrame(tick); });
      await run(5000, (t) => { s.scrollTop = t * s.clientHeight * 3 / 1000; });
      const steady = frames.splice(0).slice(2); const waiting = blank / Math.max(1, seen);
      await run(3000, (t) => { s.scrollTop = (t / 3000) * (s.scrollHeight - s.clientHeight); });
      return { steady, drag: frames.slice(2), dom, waiting }; })()`);
    const first = await scrolling();
    out.scroll = await scrolling();
    const fps = (f) => ({ fps: Math.round(1000 / (f.reduce((a, b) => a + b, 0) / f.length)), p95FrameMs: p(f, 0.95), worstFrameMs: p(f, 1), over50ms: f.filter((x) => x > 50).length });
    out.scroll = { firstEver: fps(first.steady), steady: fps(out.scroll.steady), wholeLibrary: fps(out.scroll.drag), maxElements: out.scroll.dom, tilesStillLoadingPercent: Math.round(out.scroll.waiting * 1000) / 10 };
    await page.send('HeapProfiler.collectGarbage');
    const m = Object.fromEntries((await page.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value]));
    out.pageHeapMB = Math.round(m.JSHeapUsedSize / 1048576 * 10) / 10;

    await page.js("document.querySelector('#timelineScroller').scrollTop = 0");
    await page.until("document.querySelectorAll('.tile.loaded').length > 3");
    // Interaction: from a click on a tile's check mark to the painted selection.
    out.selectMs = await page.js(`(async () => { const times = []; for (let i = 0; i < 12; i++) { const list = document.querySelectorAll('.tile .tile-check'); const c = list[i % list.length]; const t = performance.now(); c.click(); await new Promise((r) => requestAnimationFrame(() => setTimeout(r))); times.push(performance.now() - t); } Selection.clear(); return times; })()`).then((t) => p(t, 0.95));
    out.selectAllMs = await page.js("(async () => { const t = performance.now(); Selection.set(App.visibleIds()); await new Promise((r) => requestAnimationFrame(() => setTimeout(r))); const ms = performance.now() - t; Selection.clear(); return Math.round(ms); })()");
    out.zoomMs = await page.js("(async () => { const g = Timeline.grid; const h = g.rowHeight; const times = []; for (const k of [150, 260, 120, 210]) { const t = performance.now(); g.setRowHeight(k); await new Promise((r) => requestAnimationFrame(() => setTimeout(r))); times.push(performance.now() - t); } g.setRowHeight(h); return Math.round(Math.max(...times)); })()");

    // Fetching and decoding thumbnails that the browser has not seen yet.
    out.thumbnailsPerSecond = await page.js(`(async () => { const ids = App.visibleIds(); const list = Array.from({ length: 300 }, (_, i) => ids[Math.floor(i * ids.length / 300)]);
      const t = performance.now(); let next = 0; await Promise.all(Array.from({ length: 6 }, async () => { while (next < list.length) { const b = await (await fetch(API.thumb(list[next++]) + '&bench=1', { cache: 'no-store' })).blob(); (await createImageBitmap(b)).close(); } }));
      return Math.round(300000 / (performance.now() - t)); })()`);

    out.viewsMs = await page.js(`(async () => { const r = {}; const paint = () => new Promise((x) => requestAnimationFrame(() => setTimeout(x)));
      for (const [v, ok] of [['home', '#view-home .home-section'], ['map', '#view-map .map-pin'], ['timeline', '#view-timeline .tile']]) {
        const t = performance.now(); App.go(v); while (!document.querySelector(ok) || document.querySelector('#view-' + v).hidden) { await paint(); if (performance.now() - t > 15000) break; } r[v] = Math.round(performance.now() - t); }
      return r; })()`);

    // Work done while the timeline is hidden must be nothing.
    out.hiddenTimelineRequests = await page.js("(async () => { App.go('albums'); await new Promise((r) => setTimeout(r, 500)); performance.clearResourceTimings(); Timeline.refresh(); MapView.refresh(); await new Promise((r) => setTimeout(r, 500)); return performance.getEntriesByType('resource').length; })()");

    child.send('rss');
    out.serverMB = Math.round((await new Promise((r) => child.once('message', r))).rss / 1048576);
    out.errors = [...new Set(page.errors)];
  } finally {
    page.close();
    child.kill();
    await new Promise((r) => setTimeout(r, 400));
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (_) { /* the browser may hold a file a little longer */ }
  }
  return out;
}

async function main() {
  const folder = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'sgt-bench'));
  const sizes = (process.argv[3] || '1000,10000,50000,100000').split(',').map(Number);
  for (const n of sizes) {
    if (fs.existsSync(path.join(folder, `lib${n}`, '.smartgallery', 'gallery.db'))) continue;
    await new Promise((r) => fork(path.join(__dirname, 'bench-library.js'), [String(n), path.join(folder, `lib${n}`)], { env: { ...process.env, SGT_CACHE_DIR: path.join(folder, `cache${n}`) } }).once('exit', r));
  }
  const cpu = os.cpus();
  const result = { date: new Date().toISOString().slice(0, 10), machine: { cpu: cpu[0].model.trim(), threads: cpu.length, memoryGB: Math.round(os.totalmem() / 1073741824), os: `${os.type()} ${os.release()}`, node: process.version }, sizes: [] };
  for (const n of sizes) { const r = await measure(n, folder); result.sizes.push(r); console.log(JSON.stringify(r)); }
  fs.writeFileSync(path.join(folder, 'results.json'), `${JSON.stringify(result, null, 2)}\n`);
}
main().catch((e) => { console.error(e); process.exit(1); });
