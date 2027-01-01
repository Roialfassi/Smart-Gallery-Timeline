'use strict';

/*
 * The walkthrough for a library in which no photo knows where it was taken: the show while it
 * is read, what Home offers, the calendar, opening and closing a photo, and saying where an
 * event was. Independent of the other walkthroughs, so they can run at the same time.
 *
 *   node scripts/ui-check-noplaces.js [folder for screenshots]
 *
 * Needs Chrome or Edge and `npm run seed`, whose photos it uses without their locations.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const piexif = require('piexifjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-noplaces-'));
process.env.SGT_CACHE_DIR = path.join(tmp, 'cache');
const shots = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'sgt-ui-shots'));
const { createApp, shutdown } = require('../src/api/server');
const { openPage } = require('./browser');
const demo = path.join(__dirname, '..', 'demo-photos');

const pad = (n) => String(n).padStart(2, '0');
/** Everyday photos over eight years in one folder, and a few folders about one occasion each. */
async function makePhotos(dir) {
  const source = fs.readdirSync(demo, { recursive: true }).filter((f) => /\.jpe?g$/i.test(f)).map((f) => path.join(demo, f));
  if (!source.length) throw new Error('Run "npm run seed" first');
  const jobs = [];
  let n = 0;
  const put = (folder, y, m, d, minute) => {
    const i = n++;
    jobs.push(async () => {
      const cut = 4 + 2 * Math.floor(i / source.length); // so that no two files are the same picture
      const { width, height } = await sharp(source[i % source.length]).metadata();
      const buf = await sharp(source[i % source.length]).extract({ left: cut, top: 0, width: width - 2 * cut, height }).jpeg({ quality: 85 }).toBuffer();
      const exif = { '0th': {}, Exif: { [piexif.ExifIFD.DateTimeOriginal]: `${y}:${pad(m)}:${pad(d)} ${pad(9 + Math.floor(minute / 60))}:${pad(minute % 60)}:00` }, GPS: {} };
      const file = path.join(dir, folder, `IMG_${1000 + i}.jpg`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(piexif.insert(piexif.dump(exif), buf.toString('binary')), 'binary'));
    });
  };
  for (let y = 2017; y <= 2024; y++) for (let m = 1; m <= 12; m += 1) for (let k = 0; k < 3; k++) put('Camera Roll', y, m, 3 + ((m * 5 + k * 6 + y) % 24), 60 + k * 40);
  for (let k = 0; k < 26; k++) put('Noa Birthday', 2022, 6, 18, k * 9);
  for (let k = 0; k < 30; k++) put('Paris France 2019', 2019, 4, 12 + Math.floor(k / 10), (k % 10) * 31);
  await Promise.all([0, 1, 2, 3].map(async () => { while (jobs.length) await jobs.shift()(); }));
  return n;
}

async function main() {
  fs.mkdirSync(shots, { recursive: true });
  const dir = path.join(tmp, 'Family');
  const count = await makePhotos(dir);
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const page = await openPage(`http://127.0.0.1:${server.address().port}/`, { tmp, shots });
  const failures = [];
  const step = async (name, fn) => {
    try { await fn(); console.log(`ok    ${name}`); }
    catch (e) { failures.push(name); console.log(`FAIL  ${name}\n      ${e.message}`); await page.shot(`failed-noplaces-${failures.length}`); }
  };
  const check = async (expression) => { if (!(await page.js(expression))) throw new Error(`Not true: ${expression}`); };
  const text = (sel, words) => `[...document.querySelectorAll(${JSON.stringify(sel)})].some((n) => n.textContent.includes(${JSON.stringify(words)}))`;
  const press = async (sel, words) => {
    const find = `[...document.querySelectorAll(${JSON.stringify(sel)})].find((n) => (n.textContent + ' ' + (n.getAttribute('aria-label') || '')).includes(${JSON.stringify(words)}) && !n.disabled)`;
    await page.until(`!!${find}`);
    await page.js(`${find}.click()`);
  };
  /** Hold what moves in the photo window at `ms`, so that a picture can be taken of it. */
  const hold = (ms) => page.js(`(() => { const a = document.querySelector('#viewer').getAnimations({ subtree: true }); for (const x of a) { x.pause(); x.currentTime = ${ms}; } return a.length; })()`);
  const mapShown = "getComputedStyle(document.querySelector('.rail [data-view=\"map\"]')).display !== 'none'";

  await step('while a library is read for the first time, its photos are shown', async () => {
    await page.until("document.readyState === 'complete' && !document.querySelector('#launcher').hidden");
    await page.shot('50-first-screen');
    await page.click('#lcLink');
    await page.until("document.querySelector('#folderModal').open");
    await page.js(`document.querySelector('#fbPath').value = ${JSON.stringify(dir)}`);
    await page.click('#fbGo');
    await page.until("!document.querySelector('#fbConfirm').disabled && document.querySelector('#fbCount').textContent.includes('photos in here')");
    await page.click('#fbConfirm');
    await page.until("Meanwhile.isOpen && document.querySelector('.mw-img.active') && document.querySelector('.mw-img.active').naturalWidth > 0", 20000);
    await page.shot('51-meanwhile');
    await page.js("document.querySelector('.mw-heart').click()");
    await page.until("document.querySelector('.mw-heart').getAttribute('aria-pressed') === 'true'");
    await page.until("document.querySelector('.meanwhile').classList.contains('ready')", 60000);
    await check(text('.mw-text', `Ready: ${count} photos, 2017 to 2024`));
    await page.shot('52-ready');
    await page.key('ArrowRight');
    await press('.meanwhile .btn-primary', 'See what you can do');
    await page.until("App.view === 'home' && !Meanwhile.isOpen && !document.body.classList.contains('has-meanwhile')");
  });
  if (failures.length) { page.close(); await shutdown(); throw new Error('The library did not open'); }

  await step('Home says what can be done, and shows no places it does not know', async () => {
    await page.until("document.querySelectorAll('.idea img.loaded').length === 6 && document.querySelectorAll('.home-section').length >= 5");
    await check(`${mapShown} && !document.querySelector('#searchInput').placeholder.includes('places')`);
    await check(`${text('.home-highlights .cover-title', 'Noa Birthday')} && ${text('.home-everyYear h2', 'through the years')} && !document.querySelector('.home-places')`);
    await page.shot('53-home');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 2600, deviceScaleFactor: 1, mobile: false });
    await new Promise((r) => setTimeout(r, 700));
    await page.shot('54-home-whole');
    await page.send('Emulation.clearDeviceMetricsOverride');
    await press('.idea', 'Clean up');
    await page.until("App.view === 'review'");
    await page.js("App.go('home')");
    await press('.idea', 'Sit back');
    await page.until("App.view === 'slideshow' && document.querySelector('.ss-img.active') && document.querySelector('.ss-img.active').naturalWidth > 0");
    await check("getComputedStyle(document.querySelector('#view-slideshow [aria-label=\"Map\"]')).display === 'none'");
  });
  await step('the calendar shows every day and opens its photos', async () => {
    await page.click('.rail [data-view="calendar"]');
    await page.until("document.querySelectorAll('.cal-year').length === 8 && document.querySelectorAll('.cal-day img.loaded').length > 10");
    await check("[...document.querySelectorAll('.cal-day small')].reduce((n, s) => n + Number(s.textContent), 0) + document.querySelectorAll('.cal-day.has').length - document.querySelectorAll('.cal-day small').length === App.stats.total");
    await page.shot('55-calendar');
    await page.js("[...document.querySelectorAll('.cal-day.has')].find((n) => n.getAttribute('aria-label').includes('June 18, 2022')).focus()");
    await press('.cal-day.has', 'June 18, 2022');
    await page.until("Viewer.isOpen() && document.querySelector('.viewer-count').textContent.endsWith('of 26')");
    await page.key('ArrowRight');
    await page.key('Escape');
    await page.until("!document.querySelector('#viewer').open");
    await check("App.view === 'calendar' && document.activeElement.classList.contains('cal-day')");
  });
  await step('a photo grows out of its thumbnail and goes back into it', async () => {
    await page.click('.rail [data-view="timeline"]');
    await page.until("document.querySelectorAll('#view-timeline .tile.loaded').length > 6");
    await page.js("document.querySelectorAll('#view-timeline .tile')[4].click()");
    await page.until("Viewer.isOpen() && !document.querySelector('#viewer').classList.contains('moving')");
    await page.key('ArrowRight');
    await page.until("document.querySelector('.viewer-stage img').naturalWidth > 0 && document.querySelector('.viewer-stage img').complete");
    await page.js('Viewer.close()');
    if (!(await hold(60))) throw new Error('Nothing moves');
    await page.shot('56-closing-early');
    // The page is in use again already: a message now stays, and keys work.
    await page.js("toast('Still here')");
    await check("!document.querySelector('dialog[open]') && !document.querySelector('#viewer').contains(document.querySelector('#toast')) && document.activeElement.closest('#view-timeline')");
    await page.key('/');
    await check("document.activeElement.id === 'searchInput'");
    await hold(258);
    // The picture lies where its thumbnail is, to the pixel.
    const off = await page.js("(() => { const i = document.querySelector('.viewer-stage img'); const t = document.querySelector('.landing').getBoundingClientRect(); const b = i.getBoundingClientRect(); return Math.max(Math.abs(b.left + b.width / 2 - t.left - t.width / 2), Math.abs(b.top + b.height / 2 - t.top - t.height / 2)); })()");
    if (off > 3) throw new Error(`The picture ends ${off} px beside its thumbnail`);
    await page.shot('57-closing-late');
    await page.until("!document.querySelector('#viewer').open && !document.querySelector('.landing') && !document.querySelector('#viewer').className.includes('leaving') && document.activeElement.id === 'searchInput'");
    await new Promise((r) => setTimeout(r, 100));
    await page.shot('58-closed');
    // Opening another one while the last is still closing, and leaving with the mouse's back button.
    await page.js("document.querySelectorAll('#view-timeline .tile')[2].click(); Viewer.close(); document.querySelectorAll('#view-timeline .tile')[3].click()");
    await new Promise((r) => setTimeout(r, 700));
    await check("Viewer.isOpen() && document.querySelector('#viewer').open && document.querySelector('.viewer-stage img').naturalWidth > 0");
    await page.js("for (const t of ['mousedown', 'mouseup']) document.querySelector('.viewer-stage').dispatchEvent(new MouseEvent(t, { button: 3, bubbles: true, cancelable: true }))");
    await page.until("!Viewer.isOpen() && !document.querySelector('#viewer').open && App.view === 'timeline'");
  });
  await step('saying where an event was puts it on the map and names it', async () => {
    await page.js("App.go('home')");
    await press('.idea', 'Put photos on a map');
    const ready = "App.view === 'map' && MapView.state && MapView.state.ready";
    await page.until(`${ready} && MapView.state.mode === 'tag' && document.querySelectorAll('.tag-grid img.loaded').length >= 2`);
    await page.shot('59-where');
    const at = (words) => page.js(`MapView.state.groups.findIndex((g) => g.title.includes(${JSON.stringify(words)}))`);
    const openGroup = async (words) => {
      const i = await at(words);
      if (i < 0) throw new Error(`No group called ${words}`);
      await page.js(`document.querySelector('.strip-scroll').scrollLeft = ${i} * 176 - 300`);
      await press('.strip-btn', words);
      await page.until(`MapView.state.active === ${i} && ${text('.tag-head h2', words)}`);
    };
    // A snapshot of the same days belongs to the trip too, so the count comes from the group.
    const lack = () => page.js('MapView.state.groups[MapView.state.active].noPlace');
    await openGroup('Paris France');
    const paris = await lack();
    if (paris < 30 || paris > 33) throw new Error(`Paris has ${paris} photos`);
    await press('.tag-offers .offer', 'Paris, France');
    await page.until(`${ready} && App.stats.geotagged === ${paris} && MapView.state.groups.every((g) => g.noPlace < 30)`);
    await openGroup('Noa Birthday');
    const party = await lack();
    await page.js("document.querySelector('.place-pick input').focus()");
    await page.send('Input.insertText', { text: 'lisb' });
    await page.until(text('.place-list .menu-item', 'Lisbon'));
    await page.shot('60-say-where');
    await press('.place-list .menu-item', 'Lisbon');
    await page.until(`${ready} && App.stats.geotagged === ${paris + party}`);
    await page.click('.rail [data-view="map"]');
    await page.until(`${ready} && MapView.state.mode === 'show'`);
    await page.until('MapView.ids().length === App.stats.geotagged && MapView.pins() === 2');
    await page.shot('61-map');
    await page.js("App.go('timeline')");
    await page.js("Search.apply('Paris')");
    await page.until("Search.tokens.length === 1 && Search.tokens[0].type === 'city' && Search.total >= 30");
    await page.js("Search.apply('')");
  });
  await step('stories have a page that starts from the user’s own events', async () => {
    await page.click('.rail [data-view="stories"]');
    await page.until("document.querySelectorAll('.idea-event img.loaded').length >= 2");
    await page.shot('62-stories');
    await press('.idea-event', 'Noa Birthday');
    await page.until("document.querySelectorAll('.story-length').length === 3");
    await page.key('Escape');
    await page.until("!document.querySelector('dialog[open]')");
  });
  await step('dark, in a small window', async () => {
    await page.js("Prefs.set('theme', 'dark')");
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 640, deviceScaleFactor: 1, mobile: false });
    await page.js("App.go('home')");
    await page.until("document.querySelectorAll('.idea img.loaded').length === 6");
    await check("(() => { const r = document.querySelector('.rail'); return r.scrollHeight <= r.clientHeight && document.documentElement.scrollWidth <= innerWidth; })()");
    await page.shot('63-home-dark-small');
    await page.click('.rail [data-view="calendar"]');
    await page.until("document.querySelectorAll('.cal-day img.loaded').length > 5");
    await page.shot('64-calendar-dark-small');
    await page.send('Emulation.clearDeviceMetricsOverride');
    await page.js("Prefs.set('theme', 'system')");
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
