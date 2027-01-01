'use strict';

/*
 * Measures what a new user waits for: linking a folder of real photo files, the first photos
 * on screen, and how the app responds while the rest is still being read. Then the time to
 * switch between two large libraries, when those of bench-library.js are there.
 *
 *   node scripts/bench-scan.js [photos=2000] [folder with lib10000 and lib100000]
 */

const { fork } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

if (process.argv[2] === '--serve') {
  const server = require('../src/api/server').createApp().listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
  process.on('message', () => process.send({ rss: process.memoryUsage().rss }));
  return;
}

const { openPage } = require('./browser');
const at = (list, q) => { const s = [...list].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]); };

/** Real JPEG files; the bytes after the end of the picture make each a different photo. */
function makePhotos(dir, count, salt = 'photo') {
  const demo = path.join(__dirname, '..', 'demo-photos');
  const files = fs.readdirSync(demo, { recursive: true }).filter((f) => /\.jpg$/i.test(f)).map((f) => fs.readFileSync(path.join(demo, f)));
  for (let i = 0; i < count; i++) {
    const folder = path.join(dir, `Folder ${Math.floor(i / 200) + 1}`);
    if (i % 200 === 0) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `IMG_${10000 + i}.jpg`), Buffer.concat([files[i % files.length], Buffer.from(`${salt} ${i}`.padEnd(32 + (i % 97)))]));
  }
}

async function main() {
  const count = Number(process.argv[2] || 2000);
  const libs = path.resolve(process.argv[3] || path.join(os.tmpdir(), 'sgt-bench'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-bench-scan-'));
  const photos = path.join(tmp, 'Photos');
  const again = path.join(tmp, 'More photos');
  makePhotos(photos, count);
  makePhotos(again, count, 'again');
  const child = fork(__filename, ['--serve'], { env: { ...process.env, SGT_CACHE_DIR: path.join(tmp, 'cache') } });
  const ask = () => new Promise((r) => { child.once('message', r); child.send('rss'); });
  const { port } = await new Promise((r) => child.once('message', r));
  const page = await openPage(`http://127.0.0.1:${port}/`, { tmp, shots: tmp });
  try {
    await page.until("document.readyState === 'complete' && !document.querySelector('#launcher').hidden");
    const measure = (folder) => page.js(`(async () => {
      const t0 = performance.now(); const since = () => Math.round(performance.now() - t0);
      const out = { search: [], frames: [], long: [] };
      // What the page itself was doing in frames over 50 ms; drawing and shader compilation don't show up here.
      new PerformanceObserver((l) => { for (const e of l.getEntries()) out.long.push({ ms: Math.round(e.duration), blockingMs: Math.round(e.blockingDuration), scripts: e.scripts.map((x) => (x.sourceFunctionName || x.invoker) + ' ' + Math.round(x.duration) + ' ms') }); }).observe({ type: 'long-animation-frame' }); let last = t0; let running = true;
      const watch = (now) => { out.frames.push(now - last); last = now;
        if (!out.firstPhotoMs && document.querySelector('.tile.loaded')) out.firstPhotoMs = since();
        if (running) requestAnimationFrame(watch); };
      requestAnimationFrame(watch);
      const { project } = await API.linkProject(${JSON.stringify(folder)}, 'Bench');
      document.querySelector('#launcher').hidden = true;
      await App.openProject(project, { fresh: true });
      App.runScan(() => API.rescan());
      while (App.busy() && since() < 300000) {
        const t = performance.now(); await API.get('/api/search?q=paris'); out.search.push(performance.now() - t);
        await new Promise((r) => setTimeout(r, 150));
      }
      out.scanMs = since(); running = false; out.total = App.stats.total; return out; })()`);
    const scan = await measure(photos);
    // The browser compiles its drawing code once per installation, which holds up a few frames
    // the first time photos appear. A second scan shows what scanning itself costs.
    const second = await measure(again);
    const pauses = (s) => ({ frameP95Ms: at(s.frames, 0.95), worstFrameMs: at(s.frames, 1), framesOver50Ms: s.frames.filter((f) => f > 50).length, worstScriptBlockMs: Math.max(0, ...s.long.map((x) => x.blockingMs)) });
    const { rss } = await ask();
    const result = {
      photos: count, indexed: scan.total, firstPhotoMs: scan.firstPhotoMs, allPhotosMs: scan.scanMs,
      photosPerSecond: Math.round((count / scan.scanMs) * 1000),
      whileScanning: {
        searches: scan.search.length, searchMedianMs: at(scan.search, 0.5), searchP95Ms: at(scan.search, 0.95), searchWorstMs: at(scan.search, 1),
        firstEverScan: pauses(scan), nextScan: pauses(second),
        longFrames: scan.long.sort((a, b) => b.blockingMs - a.blockingMs).slice(0, 8),
      },
      serverMB: Math.round(rss / 1048576),
    };
    if (['lib10000', 'lib100000'].every((d) => fs.existsSync(path.join(libs, d)))) {
      await page.js("App.go('timeline')");
      await page.until("document.querySelector('#view-timeline .tile') && !document.querySelector('#view-timeline .tile:not(.loaded)')");
      const times = { lib10000: [], lib100000: [] };
      for (let i = 0; i < 6; i++) {
        const name = i % 2 ? 'lib100000' : 'lib10000';
        times[name].push(await page.js(`(async () => { const t = performance.now();
          const { project } = await API.openProject(${JSON.stringify(libs.replace(/\\/g, '/'))} + '/${name}');
          await App.openProject(project); const total = ${name.slice(3)};
          const ready = () => (App.visibleIds() || []).length === total && document.querySelector('#view-timeline .tile') && !document.querySelector('#view-timeline .tile:not(.loaded)');
          while (!ready()) { await new Promise((r) => requestAnimationFrame(r)); if (performance.now() - t > 20000) throw new Error('did not open'); }
          return Math.round(performance.now() - t); })()`));
      }
      result.switchLibraryMs = times;
    }
    result.errors = [...new Set(page.errors)];
    console.log(JSON.stringify(result, null, 2));
  } finally {
    page.close();
    child.kill();
    await new Promise((r) => setTimeout(r, 500));
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (_) { /* a file may be held a little longer */ }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
