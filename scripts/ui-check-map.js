'use strict';

/*
 * The walkthrough for the map: following trips through time, photos without a place beside
 * them, looking inside a group, and saying where and when photos were taken in every way there
 * is (suggestion, typing, clicking the map, dragging), with undo. Checks at the end that no
 * photo file was touched. Independent of the other walkthroughs, so they can run together.
 *
 *   node scripts/ui-check-map.js [folder for screenshots]
 *
 * Needs Chrome or Edge and `npm run seed`, whose photos it copies.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const piexif = require('piexifjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-map-'));
process.env.SGT_CACHE_DIR = path.join(tmp, 'cache');
const shots = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'sgt-ui-shots'));
const { createApp, shutdown } = require('../src/api/server');
const { openPage } = require('./browser');
const demo = path.join(__dirname, '..', 'demo-photos');

/** The demo trips; Paris lost its places, every third photo of Tokyo too, and two are scans without a date. */
function makePhotos(dir) {
  const files = fs.readdirSync(demo, { recursive: true }).map(String).filter((f) => /\.jpe?g$/i.test(f)).sort();
  if (!files.length) throw new Error('Run "npm run seed" first');
  let tokyo = 0;
  for (const f of files) {
    const to = path.join(dir, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    let bytes = fs.readFileSync(path.join(demo, f)).toString('binary');
    if (/^Paris/.test(f) || (/^Tokyo/.test(f) && tokyo++ % 3 === 1)) { const exif = piexif.load(bytes); exif.GPS = {}; bytes = piexif.insert(piexif.dump(exif), bytes); }
    fs.writeFileSync(to, Buffer.from(bytes, 'binary'));
  }
  const scans = path.join(dir, 'Grandma 1974');
  fs.mkdirSync(scans);
  for (const [i, f] of files.slice(0, 2).entries()) fs.writeFileSync(path.join(scans, `scan${i}.jpg`), Buffer.from(piexif.remove(fs.readFileSync(path.join(demo, f)).toString('binary')) + 'x'.repeat(i + 1), 'binary'));
  return files.length + 2;
}
const fingerprint = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort().filter((f) => fs.statSync(path.join(dir, f)).isFile())
  .map((f) => `${f} ${fs.statSync(path.join(dir, f)).mtimeMs} ${crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, f))).digest('hex')}`).join('\n');

async function main() {
  fs.mkdirSync(shots, { recursive: true });
  const dir = path.join(tmp, 'Trips');
  const count = makePhotos(dir);
  const before = fingerprint(dir);
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const page = await openPage(`http://127.0.0.1:${server.address().port}/`, { tmp, shots });
  const failures = [];
  const step = async (name, fn) => {
    try { await fn(); console.log(`ok    ${name}`); }
    catch (e) { failures.push(name); console.log(`FAIL  ${name}\n      ${e.message}\n      ${JSON.stringify(await page.js('MapView.state').catch(() => null)).slice(0, 600)}`); await page.shot(`failed-map-${failures.length}`); }
  };
  const check = async (expression) => { if (!(await page.js(expression))) throw new Error(`Not true: ${expression}`); };
  const found = (sel, words) => `[...document.querySelectorAll(${JSON.stringify(sel)})].find((n) => (n.textContent + ' ' + (n.getAttribute('aria-label') || '')).includes(${JSON.stringify(words)}) && !n.disabled && n.offsetParent)`;
  const press = async (sel, words) => { await page.until(`!!${found(sel, words)}`); await page.js(`${found(sel, words)}.click()`); };
  const S = 'MapView.state';
  const ready = `App.view === 'map' && ${S} && ${S}.ready`;
  const group = (words) => `${S}.groups.findIndex((g) => g.title.includes(${JSON.stringify(words)}))`;
  /** Open a group in the strip by its name, `nth` among those with that name. */
  const openGroup = async (words, open = null) => {
    const i = await page.js(`${S}.groups.findIndex((g) => g.title.includes(${JSON.stringify(words)}) && (${open} === null || g.open === ${open}))`);
    if (i < 0) throw new Error(`No group called ${words}`);
    await page.js(`document.querySelector('.strip-scroll').scrollLeft = ${i} * 176 - 300`);
    await new Promise((r) => setTimeout(r, 120));
    await page.js(`if (${S}.active !== ${i}) [...document.querySelectorAll('.strip-card')].find((c) => c.style.left === '${i * 176}px').querySelector('.strip-btn').click()`);
    await page.until(`${S}.active === ${i}`);
  };
  const settled = () => new Promise((r) => setTimeout(r, 1100)); // the map flies for 0.9 s
  const located = (n) => page.until(`${ready} && App.stats.geotagged === ${n}`);
  const point = (sel, fx = 0.5, fy = 0.5) => page.js(`(() => { const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: Math.round(b.left + b.width * ${fx}), y: Math.round(b.top + b.height * ${fy}) }; })()`);
  const mouse = (type, { x, y }, more = {}) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...more });

  await page.until("document.readyState === 'complete' && !document.querySelector('#launcher').hidden");
  await page.js(`(async () => { const r = await API.linkProject(${JSON.stringify(dir)}, 'Trips'); document.querySelector('#launcher').hidden = true; await App.openProject(r.project, { fresh: true }); App.runScan(() => API.rescan()); })()`);
  await page.until(`App.stats && App.stats.total === ${count} && !App.busy()`, 30000);
  const first = await page.js('App.stats.geotagged');

  await step('trips run in order of time, and photos without a place are groups of their own', async () => {
    await page.click('.rail [data-view="map"]');
    await page.until(`${ready} && ${S}.mode === 'show' && document.querySelectorAll('.strip-btn img.loaded').length >= 5 && MapView.pins() > 2`);
    const titles = await page.js(`${S}.groups.map((g) => g.title + (g.open ? '*' : ''))`);
    const want = ['London, December 2022', 'Italy, September 2023', 'United States, July 2024', 'Tokyo, March 2025', 'Tokyo, March 2025*'];
    if (want.some((t, i) => titles.indexOf(t) < 0 || (i && titles.indexOf(t) <= titles.indexOf(want[i - 1])))) throw new Error(titles.join(' | '));
    await check("!document.querySelector('.leaflet-tile') && document.querySelectorAll('.strip-card em').length >= 4");
    await page.shot('70-show');
    await press('.map-head .btn', 'without a place');
    await page.until(`${ready} && ${S}.groups.every((g) => !g.open)`);
    await press('.map-head .btn', 'without a place');
    await page.until(`${ready} && ${S}.groups.some((g) => g.open)`);
  });
  await step('a group: the map goes there, shows only its photos, and can be looked into', async () => {
    await openGroup('Italy');
    await settled();
    const n = await page.js(`${S}.groups[${S}.active].count`);
    await check(`MapView.ids().length === ${n} && document.querySelectorAll('.map-card-photos img').length > 2`);
    await page.shot('71-group');
    await press('.map-card .btn', 'Look inside');
    await page.until(`${ready} && ${S}.by === 'day' && ${S}.trail[0].startsWith('Italy') && ${S}.groups.reduce((n, g) => n + g.count, 0) === ${n}`);
    await press('.map-trail .link', 'All groups');
    await page.until(`${ready} && ${S}.by === 'trip' && !${S}.trail.length && ${S}.groups[${S}.active].title.startsWith('Italy')`);
    await page.key('ArrowRight');
    await page.until(`${S}.groups[${S}.active].title === 'Paris France'`);
    await page.key('Escape');
    await page.until(`${S}.active === -1`);
  });
  await step('the group without a place follows the distance', async () => {
    const shown = {};
    for (const [by, label] of [['all', 'Everything'], ['year', 'Years'], ['month', 'Months'], ['day', 'Days'], ['trip', 'Trips']]) {
      await press('#mapLevel .segment', label);
      await page.until(`${ready} && ${S}.by === '${by}'`);
      shown[by] = await page.js(`${S}.groups.filter((g) => g.open).length`);
      await check(`${S}.groups.reduce((n, g) => n + g.count, 0) === ${count}`);
      if (by === 'all') await page.shot('72-everything');
    }
    if (shown.all !== 1 || !(shown.year >= 3) || !(shown.day > shown.year)) throw new Error(JSON.stringify(shown));
  });
  await step('Play goes from group to group, and the map waits while a group has no place', async () => {
    await page.js("Prefs.set('seconds', 0.25)");
    await openGroup('Italy');
    await settled();
    await press('.map-strip button', 'Play');
    await page.until(`${S}.playing && !document.querySelector('.map-photo').hidden && document.querySelector('.map-photo img').naturalWidth > 0`);
    await page.until(`${S}.groups[${S}.active].title === 'Paris France'`, 15000);
    await page.shot('73-playing');
    await check("document.querySelector('.map-photo strong').textContent.startsWith('No place yet')");
    await page.until(`${S}.groups[${S}.active].title.startsWith('United States')`, 15000);
    await press('.map-strip button', 'Pause');
    await check(`!${S}.playing`);
    await page.key('Escape');
    await page.until("document.querySelector('.map-photo').hidden");
    await page.js("Prefs.set('seconds', 3)");
  });
  await step('tagging: a suggestion answers for the photos that lack a place, and Ctrl+Z takes it back', async () => {
    await openGroup('Tokyo', true);
    await press('.map-card .btn', 'Say where this was');
    await page.until(`${ready} && ${S}.mode === 'tag' && ${S}.groups[${S}.active].title.startsWith('Tokyo') && document.querySelectorAll('.tag-offers .offer').length > 0`);
    await settled();
    await page.shot('74-tag');
    const lack = await page.js(`${S}.groups[${S}.active].noPlace`);
    await press('.tag-offers .offer', 'Tokyo, Japan');
    await located(first + lack);
    await check(`${group('Tokyo')} === -1 && ${S}.active >= 0`); // on to the next one
    await page.js("document.activeElement.blur()");
    for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 });
    await located(first);
    await page.until(`${group('Tokyo')} >= 0`);
  });
  await step('tagging: typing, for picked photos only', async () => {
    await openGroup('Paris France');
    await page.until("document.querySelectorAll('.tag-grid img.loaded').length >= 6");
    await page.js("document.querySelectorAll('.tag-tile .shot')[0].click(); document.querySelectorAll('.tag-tile .shot')[1].click()");
    await check("TagPanel.targets().length === 2 && document.querySelector('.tag-picked').textContent.includes('2 photos you picked')");
    await page.js("document.querySelector('.place-pick input').focus()");
    await page.send('Input.insertText', { text: 'versail' });
    await page.until(`!!${found('.place-list .menu-item', 'Versailles')}`);
    await check("(() => { const r = document.querySelector('.place-list .menu-item').getBoundingClientRect(); return r.bottom <= document.querySelector('.tag-panel').getBoundingClientRect().bottom; })()");
    await page.shot('75-typing');
    await page.key('Enter');
    await located(first + 2);
  });
  await step('tagging: a click on the map offers the cities there', async () => {
    const i = await page.js(`${S}.groups.findIndex((g) => g.noPlace >= 5)`);
    await openGroup(await page.js(`${S}.groups[${i}].title`));
    await settled();
    await page.js('TagPanel.pool().length');
    const lack = await page.js(`${S}.groups[${S}.active].noPlace`);
    await mouse('mousePressed', await point('.map-canvas', 0.4, 0.45));
    await mouse('mouseReleased', await point('.map-canvas', 0.4, 0.45));
    await page.until("!!document.querySelector('.popup:popover-open .menu-title') && document.querySelectorAll('.popup .menu-item').length >= 3");
    await check(`document.querySelector('.menu-title').textContent.includes('${lack} photos')`);
    await page.shot('76-click');
    await press('.popup .menu-item', 'Somewhere in');
    await located(first + 2 + lack);
    await check('!document.querySelector(".menu-point")');
    await press('.map-head .btn', 'Undo');
    await located(first + 2);
    await page.until("document.querySelector('#toast').textContent === 'Undone'"); // and no second offer to undo it
  });
  await step('tagging: photos dragged onto the map with the mouse', async () => {
    const title = await page.js(`${S}.groups.find((g) => g.noPlace >= 5).title`);
    await openGroup(title);
    await settled();
    const intercepted = new Promise((resolve) => page.on('Input.dragIntercepted', resolve));
    await page.send('Input.setInterceptDrags', { enabled: true });
    const from = await point('.tag-tile .shot');
    await mouse('mousePressed', from);
    await mouse('mouseMoved', { x: from.x - 30, y: from.y + 5 }, { buttons: 1 });
    await mouse('mouseMoved', { x: from.x - 60, y: from.y + 10 }, { buttons: 1 });
    const { data } = await Promise.race([intercepted, new Promise((_, no) => setTimeout(() => no(new Error('Nothing was dragged')), 5000))]);
    const to = await point('.map-canvas', 0.45, 0.4);
    for (const type of ['dragEnter', 'dragOver']) await page.send('Input.dispatchDragEvent', { type, ...to, data });
    await page.until("!!document.querySelector('.map-canvas.dropping')");
    await page.shot('77-dragging');
    await page.send('Input.dispatchDragEvent', { type: 'drop', ...to, data });
    await mouse('mouseReleased', to);
    await page.send('Input.setInterceptDrags', { enabled: false });
    await page.until("!!document.querySelector('.popup:popover-open .menu-title') && !document.querySelector('.drop-hint, .dropping')");
    await check("document.querySelector('.menu-title').textContent.includes('1 photo')");
    await press('.popup .menu-item', 'Somewhere in');
    await located(first + 3);
  });
  await step('correcting: a recorded place can be changed, removed and brought back', async () => {
    await press('.map-head .segment', 'Everything');
    await page.until(`${ready}`);
    await page.js("[...document.querySelectorAll('.map-head .segmented')].at(-1).querySelector('[data-value=\"all\"]').click()");
    await page.until(`${ready} && ${S}.needs === 'all' && ${S}.by === 'all'`);
    await press('#mapLevel .segment', 'Trips');
    await page.until(`${ready} && ${S}.by === 'trip' && ${S}.needs === 'all'`);
    await openGroup('London');
    const n = await page.js(`${S}.groups[${S}.active].count`);
    const now = await page.js('App.stats.geotagged');
    await press('.tag-nav .icon-btn', 'More');
    await press('.popup .menu-item', 'Remove the place');
    await located(now - n);
    await press('.tag-nav .icon-btn', 'More');
    await press('.popup .menu-item', 'Use the place the camera recorded');
    await located(now);
    await page.until(`${group('London, December 2022')} >= 0`);
  });
  await step('dates: a scan gets its year, and a wrong clock is put right', async () => {
    await press('.map-head .segment', 'No real date');
    await page.until(`${ready} && ${S}.needs === 'date' && ${S}.groups.length === 1 && ${S}.groups[0].title === 'Grandma 1974'`);
    await page.until("!!document.querySelector('.tag-when .offer')");
    await page.shot('78-when');
    await press('.tag-when .offer', '1974');
    await page.until(`${ready} && ${S}.groups.length === 0 && ${found('.tag-panel h2', 'real date')}`);
    await page.js("[...document.querySelectorAll('.map-head .segment')].find((b) => b.dataset.value === 'place').click()");
    await page.until(`${ready} && ${S}.groups[0].title === 'Grandma'`);
    await check("MapView.state.groups[0].noDate === 0 && API.post('/api/map/groups', { by: 'month' }).then((r) => r.groups[0].title === '1974')");
    await openGroup('France');
    await press('.tag-when .link', 'Correct the date');
    await press('.when-form .segment', 'Wrong clock');
    await press('.when-fields .btn', '+ 1 day');
    await press('.when-fields .btn', '+ 1 hour');
    await check("document.querySelector('.when-fields p').textContent.includes('1 day and 1 hour later')");
    const id = await page.js('TagPanel.targets()[0]');
    const was = await page.js(`API.photo(${id}).then((p) => p.date_local)`);
    await page.shot('79-clock');
    await press('.when-form .btn', 'Save');
    await page.until(`API.photo(${id}).then((p) => Date.parse(p.date_local + 'Z') - Date.parse(${JSON.stringify(was)} + 'Z') === 90000000)`);
    await page.until(`${ready} && document.querySelector('#toast').textContent.includes('later')`); // not the one before
    await press('#toast .toast-action', 'Undo');
    await page.until(`API.photo(${id}).then((p) => p.date_local === ${JSON.stringify(was)})`);
  });
  await step('groups can be named and cut here, and the timeline knows', async () => {
    await page.until(ready);
    await openGroup('France');
    await press('.tag-nav .icon-btn', 'More');
    await press('.popup .menu-item', 'Rename this group');
    await page.until("!!document.querySelector('dialog[open] input')");
    await page.send('Input.insertText', { text: 'Honeymoon' });
    await press('dialog[open] .btn', 'Save name');
    await page.until(`${ready} && ${group('Honeymoon')} >= 0`);
    const n = await page.js(`${S}.groups.length`);
    await page.js("document.querySelectorAll('.tag-tile .shot')[3].click()");
    await press('.tag-nav .icon-btn', 'More');
    await press('.popup .menu-item', 'Start a new group');
    await page.until(`${ready} && ${S}.groups.length === ${n + 1}`);
    await check("API.get('/api/groups?mode=time&step=8').then((r) => r.groups.some((g) => g.title === 'Honeymoon'))");
  });
  await step('from any photo to Tag, and back', async () => {
    await page.js("App.go('timeline')");
    await page.until("document.querySelectorAll('#view-timeline .tile.loaded').length > 3");
    await page.js("document.querySelector('#view-timeline .tile').click()");
    await page.until("Viewer.isOpen() && !!document.querySelector('#viewerPanel .fact')");
    await page.js("document.querySelector('#viewer [aria-label=\"More\"]').click()");
    await press('.popup .menu-item', 'Say where or when');
    await page.until(`${ready} && ${S}.mode === 'tag' && !Viewer.isOpen() && ${S}.groups.length === 1 && ${S}.groups[0].count === 1 && document.querySelector('.tag-question').textContent.endsWith('this?') && !document.querySelector('.place-pick').hidden`);
    await page.shot('80-one-photo');
    await press('.tag-nav button', 'Back');
    await page.until("App.view === 'timeline' && !App.scope");
  });
  await step('dark, in a small window', async () => {
    await page.js("Prefs.set('theme', 'dark')");
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 640, deviceScaleFactor: 1, mobile: false });
    for (const side of ['tag', 'show']) {
      await page.js(`App.go('map/${side}')`);
      await page.until(`${ready} && ${S}.mode === '${side}'`);
      await settled();
      await check("document.documentElement.scrollWidth <= innerWidth && document.querySelector('.map-canvas').clientHeight > 250");
      if (side === 'tag') await check("(() => { const a = document.querySelector('.tag-offers .offer, .place-pick input').getBoundingClientRect(); const p = document.querySelector('.tag-panel').getBoundingClientRect(); return a.bottom <= p.bottom; })()");
      await page.shot(`81-${side}-dark-small`);
    }
    await page.send('Emulation.clearDeviceMetricsOverride');
    await page.js("Prefs.set('theme', 'system')");
  });
  await step('no photo file was touched', async () => { if (fingerprint(dir) !== before) throw new Error('Something in the photo folder changed'); });
  if (page.errors.length) { failures.push('page errors'); console.log(`FAIL  page errors\n      ${[...new Set(page.errors)].join('\n      ')}`); }

  page.close();
  server.closeAllConnections();
  server.close();
  await shutdown();
  await new Promise((r) => setTimeout(r, 500));
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (_) { console.log(`Could not delete ${tmp}`); }
  console.log(`Screenshots: ${shots}`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
