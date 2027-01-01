'use strict';

/*
 * Clicks through the real interface in headless Chrome, using a throwaway copy of
 * the demo library, and fails on any page error.
 *
 *   node scripts/ui-check.js [folder for screenshots]
 *
 * Needs Chrome or Edge and `npm run seed`. No extra packages.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-ui-'));
process.env.SGT_CACHE_DIR = path.join(tmp, 'cache');
const shots = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'sgt-ui-shots'));
const { createApp, shutdown } = require('../src/api/server');

const { openPage } = require('./browser');
const demo = path.join(__dirname, '..', 'demo-photos');
const DEMO_PHOTOS = fs.existsSync(demo) ? fs.readdirSync(demo, { recursive: true }).filter((f) => /\.jpe?g$/i.test(f)).length : 0;

async function main() {
  if (!DEMO_PHOTOS) throw new Error('Run "npm run seed" first');
  fs.mkdirSync(shots, { recursive: true });
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const page = await openPage(`http://127.0.0.1:${server.address().port}/`, { tmp, shots });
  const failures = [];
  const step = async (name, fn) => {
    try { await fn(); console.log(`ok    ${name}`); }
    catch (e) { failures.push(name); console.log(`FAIL  ${name}\n      ${e.message}`); await page.shot(`failed-${failures.length}`); }
  };
  const check = async (expression) => { if (!(await page.js(expression))) throw new Error(`Not true: ${expression}`); };
  const total = "Number(document.querySelector('#libraryCount').dataset.total)";
  const text = (sel, words) => `[...document.querySelectorAll(${JSON.stringify(sel)})].some((n) => n.textContent.includes(${JSON.stringify(words)}))`;
  /** Click the element matching `sel` whose text or label contains `words`. */
  const press = async (sel, words) => {
    const find = `[...document.querySelectorAll(${JSON.stringify(sel)})].find((n) => (n.textContent + (n.getAttribute('aria-label') || '')).includes(${JSON.stringify(words)}) && n.getClientRects().length)`;
    await page.until(`!!(${find})`);
    await page.js(`(${find}).click()`);
  };
  const type = async (q) => {
    await page.js("document.querySelector('#searchInput').focus()");
    await page.send('Input.insertText', { text: q });
  };
  const noDialog = "!document.querySelector('dialog[open]')";
  const gridReady = "document.querySelectorAll('#view-timeline .tile.loaded').length > 0";

  await step('first screen, then import the demo library', async () => {
    await page.until("document.readyState === 'complete' && !document.querySelector('#launcher').hidden");
    await check(text('.start', 'Nothing is copied into the folder'));
    await page.shot('01-first-screen');
    await page.click('#lcDemo');
    await page.until(`${total} === ${DEMO_PHOTOS}`, 60000);
    await page.until(`App.busy() === false && ${gridReady}`, 60000);
    await page.shot('02-timeline');
  });
  // Everything below needs the library, so don't sit through a timeout for each.
  if (failures.length) { page.close(); await shutdown(); throw new Error('The demo library did not open'); }

  // The main path: Search for Italy, open a trip, select photos, create a video, preview it.
  let chosen = [];
  await step('search for Italy', async () => {
    await type('ita');
    await page.until(text('#searchPanel .search-option', 'Italy'));
    await page.shot('03-searching');
    await press('#searchPanel .search-option', 'Italy');
    await page.until("document.querySelectorAll('.token').length === 1 && Search.total > 0");
    await page.until(`${gridReady} && document.querySelectorAll('#view-timeline .section-title').length > 0`);
    await page.shot('04-italy');
  });
  await step('open the trip', async () => {
    await page.click('#view-timeline .section-title');
    await page.until("App.view === 'event' && document.querySelectorAll('#view-event .tile.loaded').length > 3");
    await page.until("document.querySelector('.event-map-canvas canvas')");
    await page.shot('05-trip');
  });
  await step('select photos: one, a range, and one off', async () => {
    await page.click('#view-event .tile:nth-child(1) .tile-check');
    await page.js("document.querySelectorAll('#view-event .tile')[4].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))");
    await check('Selection.size === 5');
    await page.js("document.querySelectorAll('#view-event .tile')[2].click()");
    await check('Selection.size === 4 && !document.querySelector("#selectionBar").hidden');
    chosen = await page.js('Selection.ordered()');
    await page.shot('06-selected');
  });
  await step('create the video from exactly those photos', async () => {
    await press('#selectionBar button', 'More');
    await press('.menu-item', 'Create video');
    await page.until("(document.querySelector('.video-preview img') || {}).naturalWidth > 0", 20000);
    await check(text('#videoEstimate', 'From the 4 photos you selected: 4 photos'));
    await page.shot('07-video-options');
    await page.click('#videoStart');
    await page.until("!!document.querySelector('.video-result')", 90000);
  });
  await step('preview the finished video', async () => {
    await page.until("document.querySelector('.video-result').duration > 5 && document.querySelector('.video-result').videoWidth > 0", 15000);
    await page.shot('08-video-ready');
    await page.key('Escape');
    await page.until(noDialog);
    await check('Selection.size === 4');
  });
  await step('the same photos, in the same order, on the map and in the slideshow', async () => {
    await press('#selectionBar .bar-btn', 'Show on map');
    await page.until("App.view === 'map' && MapView.ids().length === 4");
    await check(`JSON.stringify(MapView.ids()) === ${JSON.stringify(JSON.stringify(chosen))}`);
    await page.shot('09-map-selection');
    await press('#selectionBar .bar-btn', 'Slideshow');
    await page.until("document.querySelector('#ssCount') && document.querySelector('#ssCount').textContent.endsWith('of 4')");
    await page.until("document.querySelector('.ss-img.active').naturalWidth > 0");
    await page.shot('10-slideshow');
    await page.js('Selection.clear()');
  });
  await step('put photos in an album and reorder it', async () => {
    await page.click('.rail [data-view="timeline"]'); // a slideshow has no selection bar
    await page.js(`Selection.set(${JSON.stringify(chosen)})`);
    await press('#selectionBar .bar-btn', 'Add to album');
    await page.until("!!document.querySelector('dialog[open] .inline-form input')");
    await page.send('Input.insertText', { text: 'Roman holiday' });
    await press('dialog[open] button', 'Create');
    await page.until(`${noDialog} && Selection.size === 0`);
    await page.click('.rail [data-view="albums"]');
    await press('#albumList .cover', 'Roman holiday');
    await page.until("document.querySelectorAll('#albumPage .tile.loaded').length === 4");
    await page.js(`Selection.set([${chosen[3]}])`);
    await press('#selectionBar button', 'More');
    await press('.menu-item', 'Move to the start');
    await page.until(`App.visibleIds()[0] === ${chosen[3]}`);
    await page.js('Selection.set(App.visibleIds())');
    await check(`(async () => JSON.stringify(await Selection.ordered()) === JSON.stringify(App.visibleIds()))()`);
    await page.js('Selection.clear()');
    await page.shot('11-album');
  });

  await step('tokens can be removed and typing never moves the photo', async () => {
    await page.click('.rail [data-view="timeline"]');
    await page.click('.token');
    await page.until("!Search.q && document.querySelectorAll('.token').length === 0");
    await page.until(gridReady);
    await page.click('#view-timeline .tile');
    await page.until("!!document.querySelector('#tagInput')");
    const id = await page.js('Viewer.id');
    await page.shot('12-photo');
    await page.js("document.querySelector('#tagInput').focus()");
    await page.send('Input.insertText', { text: 'holiday' });
    await page.key('ArrowLeft'); await page.key('ArrowRight');
    await check(`document.querySelector('#tagInput').value === 'holiday' && Viewer.id === ${id}`);
    await page.click('#addTagBtn');
    await page.until(text('#curTags .chip', 'holiday'));
    await page.key('Escape'); await page.key('Escape');
    await page.until('!Viewer.isOpen()');
  });
  await step('favorites from the keyboard, and finding them', async () => {
    await page.click('#view-timeline .tile');
    await page.until("!!document.querySelector('#tagInput')");
    await page.key('f');
    await page.until("document.querySelector('#viewer [aria-label=\"Favorite\"]').getAttribute('aria-pressed') === 'true'");
    await page.key('ArrowRight');
    await page.until("document.querySelector('.viewer-count').textContent.startsWith('2 ')");
    await page.key('Escape');
    await page.until("!Viewer.isOpen() && document.querySelectorAll('#view-timeline .tile-heart').length === 1");
    await type('favorites'); await page.key('Enter');
    await page.until("Search.total === 1 && App.visibleIds().length === 1");
    await page.click('#searchClear');
    await page.until(`App.visibleIds().length === ${DEMO_PHOTOS}`);
  });
  await step('filters are the same as typing', async () => {
    await page.click('#filterBtn');
    await press('#filterYears .filter-item', '2024');
    await page.until("Search.q === '2024' && document.querySelectorAll('.token').length === 1");
    await page.until("document.querySelector('#filterYears [aria-pressed=\"true\"]')");
    await page.shot('13-filters');
    await press('#filterYears .filter-item', '2024');
    await page.until("Search.q === ''");
    await page.click('#filterClose');
  });
  await step('grouping, photo size, order and dates keep their place', async () => {
    await page.until(`App.visibleIds().length === ${DEMO_PHOTOS}`);
    await page.js("Timeline.grid.scrollToIndex(20)");
    await new Promise((r) => setTimeout(r, 200));
    const before = await page.js('Timeline.grid.data.ids[Timeline.grid.topIndex()]');
    await press('#zoomControl button', 'Months');
    await page.until("Prefs.get('step') === 16 && !!document.querySelector('#view-timeline .section-title')");
    await new Promise((r) => setTimeout(r, 300));
    const row = (id) => `(() => { const g = Timeline.grid; return Math.abs(g.yOf(g.indexOf(${id})) + g.offset() - document.querySelector('#timelineScroller').scrollTop) < g.rowHeight * 2.2; })()`;
    await check(row(before));
    await page.js('Timeline.grid.setRowHeight(120)');
    await check(row(before));
    await page.js('Timeline.grid.setRowHeight(210)');
    await press('#zoomControl button', 'Events');
    await page.click('#whenBtn');
    await press('.jump-year', '2022');
    await press('.jump-month:not(:disabled)', 'Dec');
    await page.until("document.querySelector('#whenBtn').textContent.includes('December 2022')");
  });
  await step('name, split and merge an event; the changes survive a rescan', async () => {
    await page.js("document.querySelector('#timelineScroller').scrollTop = 0");
    await press('#view-timeline .section-title', 'Tokyo');
    await page.until("App.view === 'event' && !!document.querySelector('#eventTitle')");
    await page.click('#eventTitle');
    await page.until("!!document.querySelector('dialog[open] input')");
    await page.send('Input.insertText', { text: 'Blossom season' });
    await page.until("document.querySelector('dialog[open] input').value === 'Blossom season'");
    await press('dialog[open] button', 'Save name');
    await page.until(text('#eventTitle', 'Blossom season'));
    const n = await page.js('App.visibleIds().length');
    await page.click('#eventMore');
    await press('.menu-item', 'Split into two');
    await page.until("document.querySelectorAll('.pick').length > 4");
    await page.js("document.querySelectorAll('.pick')[3].click()"); // the fifth photo starts the new event
    await page.until('App.visibleIds().length === 4');
    await page.click('#eventMore');
    await press('.menu-item', 'Merge with later');
    await page.until(`App.visibleIds().length === ${n}`);
    await page.js('App.runScan(() => API.rescan())');
    await page.until('App.busy() === false', 30000);
    await page.click('.rail [data-view="timeline"]');
    await page.until(text('#view-timeline .section-title', 'Blossom season'));
  });
  await step('home shows memories, and hiding one sticks', async () => {
    await page.click('.rail [data-view="home"]');
    await page.until("document.querySelectorAll('.home-section').length >= 3 && document.querySelectorAll('#view-home img.loaded').length > 3");
    await page.shot('14-home');
    await press('.home-places .icon-btn', 'Options');
    await press('.menu-item', 'Don’t show');
    await page.until("!document.querySelector('.home-places') && document.querySelectorAll('.home-section').length > 0");
  });
  await step('map: every place, and one photo beside it', async () => {
    await page.click('.rail [data-view="map"]');
    await page.until("document.querySelectorAll('.map-pin').length > 2");
    // Nothing is asked of the map service before the user agreed to it.
    await check("!document.querySelector('.leaflet-tile') && [...document.querySelectorAll('.map-land')].some((p) => p.getAttribute('d').length > 5000)");
    await page.shot('15-map');
    await press('#view-map .map-ask', 'Show streets');
    await press('dialog[open] .btn', 'Countries only');
    await check("document.querySelector('#view-map .map-ask').hidden && !document.querySelector('.leaflet-tile') && Streets.on() === false");
    await page.js("Search.apply('Tokyo')");
    await page.until("Search.tokens.length === 1 && MapView.ids().length > 0 && MapView.ids().length < 20");
    await page.js("Search.apply('')");
  });
  await step('changing the photos while another view is open leaves none of the old ones behind', async () => {
    await page.click('.rail [data-view="timeline"]');
    await page.until(gridReady);
    await page.js("(async () => { App.go('albums'); for (const q of ['Tokyo', 'Italy', '']) { Search.apply(q); await new Promise((r) => setTimeout(r, 150)); Timeline.stale(); } App.go('timeline'); })()");
    await page.until(gridReady);
    await new Promise((r) => setTimeout(r, 300));
    await check("(() => { const ids = [...document.querySelectorAll('#view-timeline .tile')].map((t) => t.dataset.id + '/' + t.index); const at = [...document.querySelectorAll('#view-timeline .tile')].map((t) => t.style.transform); return new Set(ids).size === ids.length && new Set(at).size === at.length; })()");
  });
  await step('covers, dark theme and a small window', async () => {
    await page.click('.rail [data-view="timeline"]');
    await page.js("Prefs.set('theme', 'dark')");
    await press('#view-timeline .segment', 'One cover per group');
    await page.until("document.querySelectorAll('.cover img.loaded').length > 2");
    await page.shot('16-covers-dark');
    await press('#view-timeline .segment', 'All photos');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 640, deviceScaleFactor: 1, mobile: false });
    await page.until(gridReady);
    await check('document.documentElement.scrollWidth <= innerWidth');
    await page.js('Selection.set(App.visibleIds().slice(0, 3))');
    await new Promise((r) => setTimeout(r, 300));
    await check("document.querySelector('#selectionBar').getBoundingClientRect().left >= 0 && document.querySelector('#selectionBar').scrollWidth <= innerWidth");
    await page.shot('17-small-window');
    await page.js("Selection.clear(); Prefs.set('theme', 'system')");
    await page.send('Emulation.clearDeviceMetricsOverride');
  });
  await step('a reload comes back to the same place', async () => {
    await page.js("Search.apply('Paris')");
    await page.until('Search.tokens.length === 1');
    await page.js("history.replaceState(null, '', location.pathname); location.reload()");
    await new Promise((r) => setTimeout(r, 300));
    await page.until("document.readyState === 'complete' && typeof App !== 'undefined' && App.view === 'timeline' && Search.q === 'Paris' && Search.tokens.length === 1");
    await page.js("Search.apply('')");
  });
  await step('browse a folder without changing it, also when it is unplugged', async () => {
    const dir = path.join(tmp, 'My Photos');
    fs.cpSync(path.join(demo, fs.readdirSync(demo).find((d) => d.startsWith('London'))), dir, { recursive: true });
    const before = fs.readdirSync(dir).sort().join();
    await page.js("Projects.showLauncher(true)");
    await page.click('#lcLink');
    await page.until("document.querySelector('#folderModal').open");
    await page.js(`document.querySelector('#fbPath').value = ${JSON.stringify(dir)}`);
    await page.click('#fbGo');
    await page.until("!document.querySelector('#fbConfirm').disabled && document.querySelector('#fbCount').textContent.includes('photos in here')");
    await page.shot('18-browse-folder');
    await page.click('#fbConfirm');
    await page.until(`App.project && App.project.linked && App.busy() === false && ${total} === ${fs.readdirSync(dir).length} && App.visibleIds().length === ${total} && ${gridReady}`, 30000);
    if (fs.readdirSync(dir).sort().join() !== before) throw new Error('The folder was changed');
    await check("document.querySelector('#importBtn').hidden");
    fs.renameSync(dir, `${dir} moved`);
    await page.js('App.checkConnection()');
    await page.until("!document.querySelector('#notice').hidden");
    await page.shot('19-unplugged');
    await press('#notice button', 'Find the folder');
    await page.until("document.querySelector('#folderModal').open");
    await page.js(`document.querySelector('#fbPath').value = ${JSON.stringify(`${dir} moved`)}`);
    await page.click('#fbGo');
    await page.until(`document.querySelector('#fbSelected').textContent.endsWith('moved')`);
    await page.click('#fbConfirm');
    await page.until("document.querySelector('#notice').hidden && App.busy() === false", 20000);
    await new Promise((r) => setTimeout(r, 500)); // the app looks for changes in a moment; the next step takes the folder away
    await page.until('App.busy() === false', 20000);
  });
  await step('opening another library starts clean', async () => {
    const other = path.join(tmp, 'Empty');
    await page.js("Search.apply('London')");
    await page.until('Search.tokens.length === 1');
    fs.renameSync(path.join(tmp, 'My Photos moved'), path.join(tmp, 'My Photos gone'));
    await page.js('App.checkConnection()');
    await page.until("!document.querySelector('#notice').hidden");
    await page.js(`API.newProject(${JSON.stringify(other)}, 'Empty')`);
    await page.js('Projects.showLauncher(true)');
    await page.shot('20-libraries');
    await press('.recent-open', 'Empty');
    await page.until(`${total} === 0 && App.project.name === 'Empty'`);
    await check("!Search.q && !document.querySelector('.token') && Selection.size === 0");
    await new Promise((r) => setTimeout(r, 500));
    await check("App.busy() === false && document.querySelector('#notice').hidden && !document.body.textContent.includes('is back')");
    await page.until("!!document.querySelector('#view-timeline .empty')");
    await page.shot('21-empty');
  });
  await step('a new library shows the photos already in its folder, without being asked to', async () => {
    const dir = path.join(tmp, 'New Library');
    fs.cpSync(path.join(demo, fs.readdirSync(demo).find((d) => d.startsWith('London'))), dir, { recursive: true });
    const count = fs.readdirSync(dir).length;
    await page.js('Projects.showLauncher(true)');
    await page.click('#lcNew');
    await page.until("document.querySelector('#folderModal').open");
    await page.js(`document.querySelector('#fbPath').value = ${JSON.stringify(dir)}`);
    await page.click('#fbGo');
    await page.until("!document.querySelector('#fbConfirm').disabled && document.querySelector('#fbCount').textContent.includes('photos in here')");
    await page.click('#fbConfirm');
    await page.until(`App.project.name === 'New Library' && App.busy() === false && ${total} === ${count} && App.visibleIds().length === ${count} && ${gridReady}`, 30000);
  });
  await step('a library that was made but never read is read when it is opened', async () => {
    const dir = path.join(tmp, 'Never Read');
    fs.cpSync(path.join(demo, fs.readdirSync(demo).find((d) => d.startsWith('London'))), dir, { recursive: true });
    const count = fs.readdirSync(dir).length;
    await page.js(`API.newProject(${JSON.stringify(dir)}, 'Never Read')`); // as version 0.1.0 left them
    await page.js('Projects.showLauncher(true)');
    await press('.recent-open', 'Never Read');
    await page.until(`App.project.name === 'Never Read' && App.busy() === false && ${total} === ${count} && ${gridReady}`, 20000);
  });
  await step('new photos in the folder show up without being asked for', async () => {
    fs.copyFileSync(path.join(demo, fs.readdirSync(demo).find((d) => d.startsWith('Tokyo')), fs.readdirSync(path.join(demo, fs.readdirSync(demo).find((d) => d.startsWith('Tokyo'))))[0]), path.join(tmp, 'Never Read', 'new one.jpg'));
    const before = await page.js(total);
    await page.js('location.reload()');
    await new Promise((r) => setTimeout(r, 300));
    await page.until(`document.readyState === 'complete' && typeof App !== 'undefined' && App.stats && ${total} === ${before + 1}`, 20000);
    await page.until(text('#toast', '1 photo added'));
  });
  await step('the app starts with the library that was open last', async () => {
    await page.until('App.busy() === false');
    require('../src/services/project').closeProject(); // as after ending the app
    await page.js("history.replaceState(null, '', location.pathname); location.reload()");
    await new Promise((r) => setTimeout(r, 300));
    await page.until(`document.readyState === 'complete' && typeof App !== 'undefined' && App.project && App.project.name === 'Never Read' && document.querySelector('#launcher').hidden && ${total} > 0`, 20000);
  });
  await step('right-click on a photo', async () => {
    await page.js("App.go('timeline')");
    await page.until(gridReady);
    const at = await page.js("(() => { const b = document.querySelector('#view-timeline .tile.loaded').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()");
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, ...at, button: 'right', clickCount: 1 });
    await page.until(text('.popup .menu-item', 'Add to album'));
    await page.shot('22-right-click');
    await press('.popup .menu-item', 'Favorite');
    await page.until(`!document.querySelector('.popup, .menu-point') && ${text('#toast', 'to favorites')}`);
    await check('Selection.size === 0');
  });
  if (page.errors.length) { failures.push('page errors'); console.log(`FAIL  page errors\n      ${[...new Set(page.errors)].join('\n      ')}`); }

  page.close();
  server.closeAllConnections();
  server.close();
  await shutdown();
  await new Promise((r) => setTimeout(r, 500));
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (_) { console.log(`Could not delete ${tmp}`); }
  console.log(`Screenshots: ${shots}`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
