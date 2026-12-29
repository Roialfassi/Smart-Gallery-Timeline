'use strict';

/*
 * The second walkthrough: similar photos, the best of a trip, and stories from the first
 * draft to the finished video, in a library made for the purpose. Independent of
 * ui-check.js, so both can run at the same time.
 *
 *   node scripts/ui-check-stories.js [folder for screenshots]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-stories-'));
process.env.SGT_CACHE_DIR = path.join(tmp, 'cache');
const shots = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'sgt-ui-shots'));
const piexif = require('piexifjs');
const { createApp, shutdown } = require('../src/api/server');
const { openPage } = require('./browser');
const { scene } = require('../test-support/scenes');

const dms = (v) => { const a = Math.abs(v); const d = Math.floor(a); const m = Math.floor((a - d) * 60); return [[d, 1], [m, 1], [Math.round(((a - d) * 60 - m) * 6000), 100]]; };

/** Four days in two cities: single shots, bursts, tries at one view, blurry, dark and copied photos. */
async function makePhotos(dir) {
  const G = piexif.GPSIFD;
  const jobs = [];
  const put = (name, day, time, [lat, lon], n, o) => jobs.push(async () => {
    const exif = {
      '0th': {}, Exif: { [piexif.ExifIFD.DateTimeOriginal]: `2024:05:0${day} ${time}` },
      GPS: { [G.GPSLatitudeRef]: lat < 0 ? 'S' : 'N', [G.GPSLatitude]: dms(lat), [G.GPSLongitudeRef]: lon < 0 ? 'W' : 'E', [G.GPSLongitude]: dms(lon) },
    };
    const buf = await scene(n, o);
    fs.writeFileSync(path.join(dir, name), Buffer.from(piexif.insert(piexif.dump(exif), buf.toString('binary')), 'binary'));
  });
  const cities = [[41.9, 12.49], [41.9, 12.49], [43.77, 11.25], [43.77, 11.25]];
  let n = 100;
  for (let d = 0; d < 4; d++) {
    const at = (h) => [cities[d][0] + h * 0.004, cities[d][1] + h * 0.003];
    for (let h = 0; h < 8; h++) put(`d${d}h${h}.jpg`, d + 1, `${String(9 + h).padStart(2, '0')}:05:00`, at(h), n++, h % 3 === 2 ? { width: 800, height: 1200 } : {});
    for (let k = 0; k < 4; k++) put(`d${d}burst${k}.jpg`, d + 1, `12:30:0${k}`, at(3), n, { shift: k, blur: k === 2 ? 0 : 1.5 + k });
    n++;
  }
  put('blurry.jpg', 1, '19:00:00', cities[0], 4, { blur: 6 });
  put('dark.jpg', 2, '22:00:00', cities[1], 5, { gain: 0.07 });
  put('bright.jpg', 3, '13:00:00', cities[2], 6, { gain: 1.4, lift: 170 });
  fs.mkdirSync(dir, { recursive: true });
  while (jobs.length) await Promise.all(jobs.splice(0, 6).map((j) => j()));
  fs.copyFileSync(path.join(dir, 'd0h0.jpg'), path.join(dir, 'd0h0 copy.jpg'));
}
const fingerprint = (dir) => fs.readdirSync(dir).sort().map((f) => `${f}:${fs.statSync(path.join(dir, f)).mtimeMs}:${crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, f))).digest('hex')}`).join('\n');

async function main() {
  fs.mkdirSync(shots, { recursive: true });
  const dir = path.join(tmp, 'Italy');
  await makePhotos(dir);
  const before = fingerprint(dir);
  const count = fs.readdirSync(dir).length;
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const page = await openPage(`http://127.0.0.1:${server.address().port}/`, { tmp, shots });
  const failures = [];
  const step = async (name, fn) => {
    try { await fn(); console.log(`ok    ${name}`); }
    catch (e) { failures.push(name); console.log(`FAIL  ${name}\n      ${e.message}`); await page.shot(`failed-stories-${failures.length}`); }
  };
  const check = async (expression) => { if (!(await page.js(expression))) throw new Error(`Not true: ${expression}`); };
  const text = (sel, words) => `[...document.querySelectorAll(${JSON.stringify(sel)})].some((n) => n.textContent.includes(${JSON.stringify(words)}))`;
  const press = async (sel, words) => {
    const find = `[...document.querySelectorAll(${JSON.stringify(sel)})].find((n) => (n.textContent + ' ' + (n.getAttribute('aria-label') || '')).includes(${JSON.stringify(words)}) && !n.disabled)`;
    await page.until(`!!${find}`);
    await page.js(`${find}.click()`);
  };
  const analysis = () => page.js("API.get('/api/analysis')");
  const quiet = async () => { await page.until("(async () => !(await API.get('/api/analysis')).running)()", 60000); };
  const noDialog = "!document.querySelector('dialog[open]')";
  const scenes = 'Story.story.doc.scenes';

  await step('browse the folder', async () => {
    await page.until("document.readyState === 'complete' && typeof App !== 'undefined' && !document.querySelector('#launcher').hidden");
    await page.js(`(async () => { const r = await API.linkProject(${JSON.stringify(dir)}, 'Italy'); document.querySelector('#launcher').hidden = true; await App.openProject(r.project, { fresh: true }); App.runScan(() => API.rescan()); })()`);
    await page.until(`App.busy() === false && Number(document.querySelector('#libraryCount').dataset.total) === ${count}`, 30000);
    await page.shot('30-timeline-rows');
    await page.js("(async () => { Prefs.set('step', 14); Timeline.stale(); App.go('timeline'); await Search.apply('Italy'); await Search.apply(''); })()");
  });
  if (failures.length) { page.close(); await shutdown(); throw new Error('The library did not open'); }

  await step('home offers a first story', async () => {
    await page.click('.rail [data-view="home"]');
    await page.until("document.querySelector('.story-offer img.loaded')");
    await page.shot('s0-home');
    await page.click('.story-offer .btn-primary');
    await page.until("document.querySelectorAll('.story-length').length === 3");
    await page.key('Escape');
    await page.until("!document.querySelector('.story-length')");
    await page.click('.rail [data-view="timeline"]');
  });
  await step('analysis turned off: a story and a selection of the best still work', async () => {
    await page.js("API.post('/api/analysis/mode', { mode: 'off' })");
    await press('#view-timeline .section-title', '');
    await page.until(`App.view === 'event' && App.visibleIds().length >= 12`);
    await page.js("document.querySelector('.best-row [data-value=\"best\"]').click()");
    await page.until(`document.querySelector('.best-row').textContent.includes('spread over days and places')`);
    await check(`App.visibleIds().length < ${count} / 2`);
    await press('#view-event .btn-primary', 'Create story');
    await press('.story-length', 'Highlights');
    await page.until(`App.view === 'story' && !!Story.story && ${noDialog}`);
    await check(`${scenes}.length > 5 && ${scenes}[0].type === 'title' && Story.story.analysed === 0`);
    if ((await analysis()).analysed) throw new Error('Something was analysed although it is off');
    await page.js("API.post('/api/analysis/mode', { mode: 'ask' })");
  });
  await step('review: look at the photos, stop, continue', async () => {
    await page.click('#libraryBtn');
    await press('.menu-item', 'Review photos');
    await page.until("App.view === 'review' && !!document.querySelector('#view-review .notice .btn-primary')");
    await page.shot('31-review-start');
    await press('#view-review .notice .btn-primary', 'Look at my photos');
    await page.until("(async () => { const a = await API.get('/api/analysis'); return a.running && a.job.done >= 2; })()", 20000);
    await page.js("API.post('/api/analysis/stop')");
    const part = await analysis();
    if (part.running || !part.analysed) throw new Error('Did not stop, or lost what was done');
    await page.js('Analysis.start(null)');
    await quiet();
    if ((await analysis()).analysed !== count) throw new Error('Not everything was looked at');
    await page.until("document.querySelectorAll('.review-group').length >= 4");
  });
  await step('similar photos are grouped, the best is marked, and another can be chosen', async () => {
    await check("[...document.querySelectorAll('.review-group')].every((g) => g.querySelectorAll('.best').length === 1)");
    await check(text('.review-head', 'Taken in a burst'));
    await check(text('.review-photo.best figcaption', 'Sharpest'));
    await page.until("[...document.querySelectorAll('.review-open img')].every((i) => i.classList.contains('loaded'))");
    await page.shot('32-review-similar');
    await page.js("document.querySelector('.review-photo:not(.best) .link').click()");
    await page.until(text('.review-photo.best figcaption', 'Your choice'));
    await press('.review-group:nth-of-type(1) .btn', 'Select the other 3');
    await check("Selection.size === 3 && !document.querySelector('#selectionBar').hidden");
    await page.js('Selection.clear()');
  });
  await step('dismiss and bring back; blurry, dark and duplicate photos', async () => {
    const groups = await page.js("document.querySelectorAll('.review-group').length");
    await press('.review-group .btn', 'Dismiss');
    await page.until(`document.querySelectorAll('.review-group').length === ${groups - 1}`);
    await press('#view-review .link', 'Show dismissed');
    await press('.review-group .btn', 'Suggest again');
    await page.until("document.querySelectorAll('.review-group').length === 0");
    await press('#view-review .link', 'Back to suggestions');
    await page.until(`document.querySelectorAll('.review-group').length === ${groups}`);
    await page.click('[data-kind="duplicate"]');
    await page.until(text('.review-head', 'Identical files'));
    await page.click('[data-kind="blurry"]');
    await page.until("document.querySelectorAll('.review-issues .review-photo').length >= 1");
    await page.shot('33-review-blurry');
    await page.click('[data-kind="dark"]');
    await page.until("document.querySelectorAll('.review-issues .review-photo').length === 1");
    await press('.review-issues .link', 'Protect');
    await page.until("document.querySelectorAll('.review-issues .review-photo').length === 0");
  });
  await step('the best of a trip holds one photo of each burst', async () => {
    await page.click('.rail [data-view="timeline"]');
    await press('#view-timeline .section-title', '');
    await page.until("App.view === 'event' && !!document.querySelector('.best-row')");
    await page.js("document.querySelector('.best-row [data-value=\"best\"]').click()");
    await page.until("document.querySelector('.best-row').textContent.includes('sharp, varied')");
    const names = await page.js("API.photos(App.visibleIds()).then((l) => l.map((p) => p.file_name))");
    for (const d of [0, 1, 2, 3]) if (names.filter((n) => n.startsWith(`d${d}burst`)).length > 1) throw new Error(`Repeats: ${names}`);
    if (names.includes('blurry.jpg') || names.includes('dark.jpg')) throw new Error(`Faulty: ${names}`);
    await page.until("document.querySelectorAll('#view-event .tile.loaded').length > 5");
    await page.shot('34-best');
  });
  await step('create a story: a full draft in one step', async () => {
    await press('#view-event .btn-primary', 'Create story');
    await page.until("!!document.querySelector('.story-length')");
    await check(text('dialog[open] p', `all ${count} photos`));
    await page.shot('35-story-length');
    await press('.story-length', 'Recap');
    await page.until(`App.view === 'story' && ${noDialog} && !!Story.story && Story.story.doc.options.length === 60`);
    const types = await page.js(`${scenes}.map((x) => x.type)`);
    for (const t of ['title', 'map', 'chapter', 'photo', 'closing']) if (!types.includes(t)) throw new Error(`No ${t} in ${types}`);
    await check(`Math.abs(${scenes}.reduce((n, x) => n + x.seconds, 0) - 60) < 8`);
    await check(`${scenes}.filter((x) => x.heading && /Rome|Florence/.test(x.heading)).length >= 1`);
    await page.until("document.querySelectorAll('.scene img.loaded').length > 6");
    await page.shot('36-story');
  });
  await step('play it: scenes change by themselves, pause stops', async () => {
    await page.click('#storyPlay');
    await page.until('Story.player.playing && Story.player.time > 3.2', 20000);
    await page.shot('37-story-playing');
    await page.js("document.querySelector('.story-stage').focus()");
    await page.key(' ');
    await check('!Story.player.playing');
  });
  await step('edit it: words, order, length, remove and undo; changes are kept', async () => {
    const first = await page.js(`${scenes}.findIndex((x) => x.type === 'photo')`);
    await page.js(`document.querySelectorAll('.scene')[${first}].click()`);
    await page.until("document.querySelector('.story-side h2').textContent.startsWith('Photo')");
    await page.js("document.querySelector('.story-side input[type=text]').focus()");
    await page.send('Input.insertText', { text: 'Where it began' });
    await page.until(text('.story-caption strong', 'Where it began'));
    await page.shot('38-story-edited');
    const n = await page.js(`${scenes}.length`);
    const moved = await page.js(`${scenes}[${first}].photo`);
    await page.js(`document.querySelectorAll('.scene')[${first}].focus()`);
    await page.js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }))`);
    await page.until(`${scenes}[${first + 1}].photo === ${moved}`);
    await page.js(`document.querySelectorAll('.scene')[${first + 1}].focus()`);
    await page.key('Delete');
    await page.until(`${scenes}.length === ${n - 1}`);
    await page.js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))");
    await page.until(`${scenes}.length === ${n}`);
    await press('.story-side .btn', 'Swap photo');
    await page.until("document.querySelectorAll('.pick img.loaded').length > 2");
    await page.click('.pick');
    await page.until(`${noDialog} && ${scenes}[${first + 1}].photo !== ${moved}`);
    await page.until("(async () => { const r = await API.get('/api/stories/' + Story.story.id); return r.doc.edited && r.doc.scenes.some((x) => x.note === 'Where it began') && JSON.stringify(r.doc.scenes) === JSON.stringify(Story.story.doc.scenes); })()");
  });
  await step('stop making the video, then make it and play it', async () => {
    await press('#view-story .segment', '30 seconds');
    await page.until('Story.story.doc.options.length === 30');
    await page.click('#storyExport');
    await press('.video-progress .btn', 'Stop');
    await page.until(`${noDialog} && App.busy() === false`, 20000);
    const left = fs.readdirSync(path.join(tmp, 'cache'), { recursive: true }).filter((f) => /partial\.mp4$/.test(f));
    if (left.length) throw new Error(`Left behind: ${left}`);
    await page.click('#storyExport');
    await page.until("!!document.querySelector('.video-result') && document.querySelector('.video-result').readyState >= 2", 90000);
    await check(`Math.abs(document.querySelector('.video-result').duration - ${scenes}.reduce((n, x) => n + x.seconds, 0)) < 0.6 && document.querySelector('.video-result').videoWidth === 1280`);
    await page.until("document.querySelector('.video-result').currentTime > 0.5", 10000);
    await page.shot('39-story-video');
    await page.key('Escape');
    await page.until(noDialog);
  });
  await step('stories are kept with the albums, in both themes', async () => {
    await page.click('.rail [data-view="albums"]');
    await page.until("document.querySelectorAll('.story-cover').length === 2");
    await page.js("Prefs.set('theme', 'dark')");
    await page.until("document.querySelectorAll('.story-cover img.loaded').length === 2");
    await page.shot('40-stories-dark');
    await page.click('.story-cover');
    await page.until("App.view === 'story' && document.querySelectorAll('.scene').length > 3");
    await page.shot('41-story-dark');
    await page.js("Prefs.set('theme', 'system')");
  });
  await step('settings explain the analysis and can delete its data; decisions stay', async () => {
    await page.click('#settingsBtn');
    await page.until(text('dialog[open] .setting', `${count} of ${count} photos looked at`));
    await page.shot('42-settings');
    await press('dialog[open] .link', 'Delete analysis data');
    await page.until(noDialog);
    const a = await analysis();
    if (a.analysed || a.bytes) throw new Error('Still there');
    await check("API.get('/api/stories').then((r) => r.stories.length === 2)");
  });
  if (fingerprint(dir) !== before) { failures.push('photos changed'); console.log('FAIL  the photo files were changed'); } else console.log('ok    every photo file is exactly as it was');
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
