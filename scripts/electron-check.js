'use strict';

/*
 * Opens the desktop app on throwaway data and uses it: the demo, a search, a trip, a photo
 * and a menu command. Run `node scripts/rebuild-native.js electron` first.
 *
 *   node scripts/electron-check.js [folder for screenshots]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { openPage } = require('./browser');

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-electron-'));
  const shots = path.resolve(process.argv[2] || tmp);
  fs.mkdirSync(shots, { recursive: true });
  const env = { ...process.env, SGT_CACHE_DIR: path.join(tmp, 'cache') };
  delete env.ELECTRON_RUN_AS_NODE;
  const page = await openPage(null, { tmp, shots, app: { exe: require('electron'), args: [path.join(__dirname, '..')], env } });
  try {
    await page.until("document.readyState === 'complete' && typeof App !== 'undefined' && !document.querySelector('#launcher').hidden", 15000);
    await page.shot('e1-first-screen');
    await page.click('#lcDemo');
    await page.until("App.stats && App.stats.total > 0 && !App.busy() && document.querySelectorAll('#view-timeline .tile.loaded').length > 3", 60000);
    await page.js("Search.apply('Italy')");
    await page.until("Search.total > 0 && document.querySelector('#view-timeline .section-title')");
    await page.click('#view-timeline .section-title');
    await page.until("App.view === 'event' && document.querySelectorAll('#view-event .tile.loaded').length > 3");
    await page.shot('e2-trip');
    await page.click('#view-event .tile');
    await page.until("Viewer.isOpen() && document.querySelector('#tagInput')");
    await page.shot('e3-photo');
    await page.key('Escape');
    await page.click('.rail [data-view="map"]');
    await page.until("document.querySelectorAll('.map-pin').length > 0");
    // A folder dragged in from Explorer, onto the first screen.
    const folder = path.join(tmp, 'Dropped photos');
    const demo = path.join(__dirname, '..', 'demo-photos');
    fs.cpSync(path.join(demo, fs.readdirSync(demo).find((d) => d.startsWith('London'))), folder, { recursive: true });
    const count = fs.readdirSync(folder).length;
    await page.js('Projects.showLauncher(true)');
    const drag = (type) => page.send('Input.dispatchDragEvent', { type, x: 400, y: 300, data: { items: [], files: [folder], dragOperationsMask: 1 } });
    await drag('dragEnter');
    // A pointer over the window keeps sending this; the hint goes away soon after the last one.
    let over = true;
    const hovering = (async () => { while (over) { await drag('dragOver'); await new Promise((r) => setTimeout(r, 50)); } })();
    try {
      await page.until("!!document.querySelector('.drop-hint')");
      await page.shot('e4-drop');
    } finally { over = false; await hovering; }
    await drag('drop');
    await page.until(`App.project && App.project.name === 'Dropped photos' && App.project.linked && !App.busy() && App.stats && App.stats.total === ${count} && document.querySelector('#launcher').hidden && !document.querySelector('.drop-hint')`, 20000);
    if (fs.readdirSync(folder).length !== count) throw new Error('The dropped folder was changed');
    if (page.errors.length) throw new Error(page.errors.join('\n'));
    console.log(`ok    the desktop app works\nScreenshots: ${shots}`);
  } finally {
    page.close();
    await new Promise((r) => setTimeout(r, 800));
    if (shots !== tmp) try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (_) { /* still held for a moment */ }
  }
}
main().catch((e) => { console.error(`FAIL  ${e.message}`); process.exit(1); });
