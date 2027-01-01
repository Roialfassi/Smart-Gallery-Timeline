'use strict';

/*
 * Opens every screen at several window sizes, in both themes and with Windows display scaling,
 * saves a picture of each and reports what doesn't fit: text that is cut off, controls outside
 * the window and pages that scroll sideways. Looking at the pictures is the point; the report
 * only says where to look first.
 *
 *   node scripts/ui-tour.js <folder for pictures> [photos] [model folder] [only: words in screen or size names]
 *
 * Without [photos] the demo photos are used. Files are only read.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const [out, photos, modelDir, ...only] = process.argv.slice(2);
if (!out) { console.error('Usage: node scripts/ui-tour.js <folder for pictures> [photos] [model folder] [only]'); process.exit(1); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-tour-'));
process.env.SGT_CACHE_DIR = path.join(tmp, 'cache');
const { createApp, shutdown } = require('../src/api/server');
const model = require('../src/services/discovery/model');
const { openPage } = require('./browser');

const SIZES = [
  { name: '1024x640', width: 1024, height: 640, scale: 1 },
  { name: '1366x768', width: 1366, height: 768, scale: 1 },
  { name: '1920x1080', width: 1920, height: 1080, scale: 1 },
  { name: '1920x1080at150', width: 1280, height: 720, scale: 1.5 }, // Windows display scaling of 150%
];

/** Things that are cut off or out of reach, as short descriptions. */
const PROBLEMS = `(() => {
  const out = []; const W = innerWidth; const H = innerHeight;
  const root = [...document.querySelectorAll('dialog[open]')].pop() || document.body;
  if (document.documentElement.scrollWidth > W + 1) out.push('the page is ' + document.documentElement.scrollWidth + ' px wide');
  const name = (e) => (e.id ? '#' + e.id : e.className && typeof e.className === 'string' ? '.' + e.className.split(' ').join('.') : e.tagName) + ' "' + (e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 40) + '"';
  for (const e of root.querySelectorAll('button, h1, h2, h3, p, label, input, select, a, summary, dt, dd, small')) {
    if (!e.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || e.closest('.grid-canvas, .leaflet-container, [aria-hidden=true]')) continue;
    const r = e.getBoundingClientRect(); if (!r.width) continue;
    let scroller = e.parentElement; let sideways = false; let hidden = false;
    for (; scroller && scroller !== document.body; scroller = scroller.parentElement) { const s = getComputedStyle(scroller); if (/auto|scroll/.test(s.overflowX) && scroller.scrollWidth > scroller.clientWidth) sideways = true; if (/hidden|clip/.test(s.overflowX)) { const q = scroller.getBoundingClientRect(); if (r.right > q.right + 2 && !sideways) hidden = true; } }
    if (!sideways && (r.right > W + 1 || r.left < -1 || hidden)) out.push('out of the window: ' + name(e));
    const s = getComputedStyle(e);
    if (e.scrollWidth > e.clientWidth + 2 && s.overflowX !== 'visible' && s.textOverflow !== 'ellipsis' && !/INPUT|SELECT/.test(e.tagName)) out.push('cut off: ' + name(e));
  }
  const d = root.tagName === 'DIALOG' ? root.getBoundingClientRect() : null;
  if (d && (d.bottom > H + 1 || d.top < -1)) out.push('the dialog is taller than the window');
  return [...new Set(out)].slice(0, 6);
})()`;

async function main() {
  fs.mkdirSync(out, { recursive: true });
  if (modelDir) fs.cpSync(modelDir, path.join(process.env.SGT_CACHE_DIR, 'models', model.KEY), { recursive: true });
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const page = await openPage(`http://127.0.0.1:${server.address().port}/`, { tmp, shots: out });
  const wanted = (n) => !only.length || only.some((o) => `${n}.`.includes(o));
  let found = 0;
  const idle = "App.busy() === false";
  const noDialogs = async () => { await page.js("document.querySelectorAll('dialog[open]').forEach((d) => d.close()); document.querySelectorAll('[popover]').forEach((p) => p.matches(':popover-open') && p.hidePopover()); if (App.viewerOpen()) Viewer.close();"); };
  const click = (sel, words = '') => page.js(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find((n) => (n.textContent + (n.getAttribute('aria-label') || '')).includes(${JSON.stringify(words)})); if (!b) throw new Error('Not there: ${sel} ${words}'); b.click(); })()`);
  const pictures = "[...document.querySelectorAll('main img, dialog[open] img')].filter((i) => i.checkVisibility() && i.getBoundingClientRect().top < innerHeight && i.getBoundingClientRect().bottom > 0).every((i) => i.classList.contains('loaded') || i.classList.contains('failed') || i.complete)";

  const start = async () => {
    await page.until("document.readyState === 'complete' && typeof App !== 'undefined' && !document.querySelector('#launcher').hidden");
  };
  const open = async () => {
    if (photos) await page.js(`(async () => { const r = await API.linkProject(${JSON.stringify(path.resolve(photos))}, 'Our photos'); document.querySelector('#launcher').hidden = true; await App.openProject(r.project, { fresh: true }); App.runScan(() => API.rescan()); })()`);
    else await page.click('#lcDemo');
    await page.until(`App.stats && App.stats.total > 10 && ${idle}`, 120000);
    await page.js('Analysis.start(null)');
    await page.until("(async () => { const a = await API.get('/api/analysis'); return !a.running && a.analysed >= a.total; })()", 240000);
    if (modelDir) { await page.js("API.post('/api/discovery/start')"); await page.until("(async () => { const d = await API.get('/api/discovery'); return !d.running && d.described >= d.total; })()", 240000); }
    await page.js(`(async () => {
      const { ids } = await API.post('/api/photos/ids', { q: '' });
      await API.post('/api/photos/favorite', { ids: ids.filter((_, i) => i % 9 === 0), favorite: true });
      await API.post('/api/albums', { name: 'Favorites of the year', ids: ids.slice(0, 24) }); await API.post('/api/albums', { name: 'For the living room', ids: ids.slice(24, 40) });
      await API.post('/api/backups');
      const s = await API.post('/api/stories', { ids: ids.slice(-400), length: 60 }); window.__story = s.id;
      await API.post('/api/stories/' + s.id + '/drafts', { kind: 'other' });
      await API.post('/api/evaluation', { on: true }); App.refreshAll(); })()`);
    await page.until(idle);
  };
  const SCREENS = {
    home: () => page.js("App.go('home')"),
    timeline: () => page.js("App.go('timeline')"),
    covers: () => page.js("Prefs.set('display', 'covers'); Timeline.stale(); App.go('home'); App.go('timeline')"),
    event: async () => { await page.js("Prefs.set('display', 'photos'); Timeline.stale(); App.go('home'); App.go('timeline')"); await page.until("!!document.querySelector('#view-timeline .section-title')"); await click('#view-timeline .section-title'); },
    search: async () => { await page.js("App.go('timeline')"); await page.js("(() => { const i = document.querySelector('#searchInput'); i.focus(); i.value = 'it'; i.dispatchEvent(new Event('input')); })()"); await page.until("document.querySelectorAll('.search-option').length > 0"); },
    results: async () => { await page.js("document.activeElement.blur(); Search.apply('Italy')"); await page.js("App.go('timeline')"); },
    nothing: () => page.js("Search.apply('Italy Japan 1999')"),
    found: async () => { await page.js("Search.apply(''); Found.open('a church or a tower')"); await page.until("!!Found.result", 20000); },
    map: () => page.js("Search.apply(''); App.go('map')"),
    viewer: async () => { await page.js("App.go('timeline')"); await page.until("!!document.querySelector('#view-timeline .tile.loaded')"); await page.js("(() => { const ids = App.visibleIds(); Viewer.open(ids[3], ids); })()"); },
    review: () => page.js("App.go('review')"),
    compare: async () => { await page.js("App.go('review')"); await page.until("!!document.querySelector('.review-group')"); await click('.review-group .btn', 'Compare'); },
    albums: () => page.js("App.go('albums')"),
    album: async () => { await page.js("API.get('/api/albums').then((r) => App.go('album/' + r.albums[0].id))"); },
    story: async () => { await page.js("App.go('story/' + window.__story)"); await page.until("App.view === 'story' && !!Story.story && document.querySelectorAll('.scene').length > 3"); },
    look: async () => { await SCREENS.story(); await click('.event-head .btn', 'Look and music'); },
    drafts: async () => { await SCREENS.story(); await click('.story-page .icon-btn', 'More'); await click('.menu-item', 'Drafts'); await page.until("!!document.querySelector('.draft-slot')"); },
    newstory: () => page.js("API.post('/api/photos/ids', { q: '' }).then(({ ids }) => Story.make({ ids }))"),
    slideshow: () => page.js("App.go('slideshow')"),
    settings: async () => { await page.click('#settingsBtn'); await page.until("!!document.querySelector('dialog[open]')"); },
    backups: () => page.js('Backups.open()'),
    judging: () => page.js('Judging.open()'),
    guide: () => page.js('Judging.guide()'),
    launcher: () => page.js('Projects.showLauncher(true)'),
  };

  const visit = async (name, go, size, theme) => {
    const id = `${name}-${size.name}-${theme}`;
    if (!wanted(id)) return;
    try {
      await go();
      await page.until(pictures, 6000).catch(() => {});
      await new Promise((r) => setTimeout(r, 350));
      const bad = await page.js(PROBLEMS);
      if (bad.length) { found++; console.log(`${id}\n  ${bad.join('\n  ')}`); }
      await page.shot(id);
    } catch (e) { found++; console.log(`${id}\n  FAILED ${e.message.slice(0, 200)}`); await page.shot(id); }
    await noDialogs();
  };
  const set = async (size, theme) => {
    await page.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: size.scale, mobile: false });
    await page.js(`Prefs.set('theme', '${theme}')`);
  };
  await start();
  for (const size of SIZES) for (const theme of ['light', 'dark']) { await set(size, theme); await visit('first', async () => {}, size, theme); }
  await open();
  for (const size of SIZES) {
    for (const theme of ['light', 'dark']) {
      if (only.length && !Object.keys(SCREENS).some((n) => wanted(`${n}-${size.name}-${theme}`))) continue;
      await set(size, theme);
      for (const [name, go] of Object.entries(SCREENS)) await visit(name, go, size, theme);
      await page.js("document.querySelector('#launcher').hidden = true");
    }
  }
  if (page.errors.length) console.log(`Errors in the page:\n  ${[...new Set(page.errors)].join('\n  ')}`);
  console.log(found ? `${found} pictures to look at first` : 'Everything fits');
  page.close();
  server.closeAllConnections();
  server.close();
  await shutdown();
  await new Promise((r) => setTimeout(r, 500));
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (_) { console.log(`Could not delete ${tmp}`); }
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
