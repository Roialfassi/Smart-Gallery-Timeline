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
    if (page.errors.length) throw new Error(page.errors.join('\n'));
    console.log(`ok    the desktop app works\nScreenshots: ${shots}`);
  } finally {
    page.close();
    await new Promise((r) => setTimeout(r, 800));
    if (shots !== tmp) try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (_) { /* still held for a moment */ }
  }
}
main().catch((e) => { console.error(`FAIL  ${e.message}`); process.exit(1); });
