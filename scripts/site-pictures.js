'use strict';

/*
 * Takes the pictures of the app for the website (site/img) and makes the small copies of demo
 * photos it shows. Run it again when the app looks different:
 *
 *   npm run seed && node scripts/site-pictures.js
 *
 * Needs Chrome or Edge. Only the demo photos are used; they are CC0 or in the public domain.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'site', 'img');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-site-'));
process.env.SGT_CACHE_DIR = path.join(tmp, 'cache');
const { createApp, shutdown } = require('../src/api/server');
const { openPage } = require('./browser');

const PHOTOS = ['london-08', 'italy-06', 'paris-11', 'california-05', 'tokyo-05'];

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  for (const name of PHOTOS) await sharp(path.join(ROOT, 'assets', 'demo', `${name}.jpg`)).rotate().resize(520, 360, { fit: 'cover', position: 'attention' }).webp({ quality: 78 }).toFile(path.join(OUT, `${name}.webp`));

  const site = express().use(express.static(path.join(ROOT, 'site'))).listen(0, '127.0.0.1');
  await new Promise((r) => site.once('listening', r));
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const page = await openPage(`http://127.0.0.1:${server.address().port}/`, { tmp, shots: tmp });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const take = async (name) => {
    await page.js("(() => { const t = document.querySelector('#toast'); if (t.matches(':popover-open')) t.hidePopover(); document.activeElement.blur(); })()");
    await page.until("[...document.querySelectorAll('main img')].filter((i) => i.checkVisibility() && i.getBoundingClientRect().top < innerHeight && i.getBoundingClientRect().bottom > 0).every((i) => i.complete)", 8000).catch(() => {});
    await wait(1200);
    await page.shot(name);
    await sharp(path.join(tmp, `${name}.png`)).webp({ quality: 82 }).toFile(path.join(OUT, `app-${name}.webp`));
    console.log(name, Math.round(fs.statSync(path.join(OUT, `app-${name}.webp`)).size / 1024), 'KB');
  };
  try {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 750, deviceScaleFactor: 1.5, mobile: false });
    await page.until("document.readyState === 'complete' && typeof App !== 'undefined' && !document.querySelector('#launcher').hidden");
    await page.click('#lcDemo');
    await page.until('App.stats && App.stats.total > 10 && App.busy() === false', 60000);

    await page.js("App.go('timeline')");
    await page.until("document.querySelectorAll('#view-timeline .tile.loaded').length > 3");
    await take('timeline');
    await page.js("App.go('map/show')");
    await page.until('MapView.state && MapView.state.ready');
    await page.js("[...document.querySelectorAll('.strip-btn')].find((b) => b.textContent.includes('Italy')).click()");
    await take('show');
    await page.js("API.post('/api/photos/ids', { q: 'California' }).then(({ ids }) => API.post('/api/stories', { ids, length: 30 })).then((s) => App.go('story/' + s.id))");
    await page.until("App.view === 'story' && !!Story.story && document.querySelectorAll('.scene').length > 3");
    await page.js("document.querySelectorAll('.scene')[4].click()");
    await take('story');

    // Last, because it changes the library: Tag has something to ask once Paris has no places.
    await page.js("API.post('/api/photos/ids', { q: 'Paris' }).then(({ ids }) => API.post('/api/places/remove', { ids })).then(() => App.refreshAll())");
    await page.js("App.go('map/tag')");
    await page.until("App.view === 'map' && MapView.state.ready && MapView.state.mode === 'tag' && document.querySelectorAll('.tag-offers .offer').length > 0");
    await take('tag');

    // The picture that is shown where somebody shares a link to the site.
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 630, deviceScaleFactor: 1, mobile: false });
    await page.js(`location.href = 'http://127.0.0.1:${site.address().port}/'`);
    await page.until("document.readyState === 'complete' && !!document.querySelector('.pin')");
    await page.js("document.body.style.overflow = 'hidden'; document.querySelector('.get').remove()");
    await wait(800);
    await page.shot('share');
    await sharp(path.join(tmp, 'share.png')).jpeg({ quality: 86 }).toFile(path.join(OUT, 'share.jpg'));
  } finally {
    page.close();
    server.closeAllConnections();
    server.close();
    site.closeAllConnections();
    site.close();
    await shutdown();
    await wait(500);
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (_) { /* the browser still holds it */ }
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
