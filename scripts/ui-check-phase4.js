'use strict';

/*
 * The third walkthrough: finding photos by what they show, comparing similar shots, locked
 * scenes, drafts and styles of a story, and putting a backup back. The download is played by
 * a small local server and the model by test-support/content-worker.js, so it needs no network.
 *
 *   node scripts/ui-check-phase4.js [folder for screenshots]
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-phase4-'));
process.env.SGT_CACHE_DIR = path.join(tmp, 'cache');
const shots = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'sgt-ui-shots'));
const piexif = require('piexifjs');
const sharp = require('sharp');
const { createApp, shutdown } = require('../src/api/server');
const model = require('../src/services/discovery/model');
const project = require('../src/services/project');
const discovery = require('../src/services/discovery/engine');
const { openPage } = require('./browser');
const { scene } = require('../test-support/scenes');

async function makePhotos(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const save = async (name, day, time, buf, [lat, lon] = [45.99, 9.26]) => {
    const dms = (v) => { const d = Math.floor(v); const m = Math.floor((v - d) * 60); return [[d, 1], [m, 1], [Math.round(((v - d) * 60 - m) * 6000), 100]]; };
    const G = piexif.GPSIFD;
    const exif = { '0th': {}, Exif: { [piexif.ExifIFD.DateTimeOriginal]: `2024:06:0${day} ${time}` }, GPS: { [G.GPSLatitudeRef]: 'N', [G.GPSLatitude]: dms(lat), [G.GPSLongitudeRef]: 'E', [G.GPSLongitude]: dms(lon) } };
    fs.writeFileSync(path.join(dir, name), Buffer.from(piexif.insert(piexif.dump(exif), buf.toString('binary')), 'binary'));
  };
  const places = [[45.99, 9.26], [45.99, 9.26], [41.9, 12.49], [41.9, 12.49]];
  for (let d = 0; d < 4; d++) for (let h = 0; h < 7; h++) await save(`d${d}h${h}.jpg`, d + 1, `${String(9 + h).padStart(2, '0')}:05:00`, await scene(200 + d * 10 + h, h % 3 === 2 ? { width: 800, height: 1200 } : {}), places[d].map((v) => v + h * 0.003));
  for (let k = 0; k < 4; k++) await save(`try${k}.jpg`, 2, `17:00:0${k * 2}`, await scene(290, { shift: k, blur: k === 2 ? 0 : 1.5 }));
  for (const [i, [name, rgb]] of [['red', [215, 20, 20]], ['red', [200, 30, 30]], ['blue', [20, 20, 215]]].entries()) {
    await save(`plain${i}.jpg`, 4, `2${i}:00:00`, await sharp({ create: { width: 900, height: 600, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } } }).composite([{ input: Buffer.from(`<svg width="900" height="600"><circle cx="${300 + i * 90}" cy="300" r="90" fill="${name === 'red' ? '#ff5040' : '#4050ff'}"/></svg>`) }]).jpeg().toBuffer());
  }
}

async function main() {
  fs.mkdirSync(shots, { recursive: true });
  const dir = path.join(tmp, 'Lake');
  await makePhotos(dir);
  const count = fs.readdirSync(dir).length;
  const print = () => fs.readdirSync(dir).sort().map((f) => `${f}${fs.statSync(path.join(dir, f)).mtimeMs}${crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, f))).digest('hex')}`).join();
  const before = print();
  const data = crypto.randomBytes(2e6);
  const files = http.createServer((req, res) => { let at = 0; const more = () => { if (at >= data.length) { res.end(); return; } res.write(data.subarray(at, at += 200000)); setTimeout(more, 120); }; more(); }).listen(0, '127.0.0.1');
  await new Promise((r) => files.once('listening', r));
  model._useFiles([{ name: 'model.onnx', url: `http://127.0.0.1:${files.address().port}/m`, bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') }]);
  discovery._useWorker(path.join(__dirname, '../test-support/content-worker.js'));

  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const page = await openPage(`http://127.0.0.1:${server.address().port}/`, { tmp, shots });
  const failures = [];
  const step = async (name, fn) => {
    try { await fn(); console.log(`ok    ${name}`); } catch (e) { failures.push(name); console.log(`FAIL  ${name}\n      ${e.message}`); await page.shot(`failed-phase4-${failures.length}`); }
  };
  const check = async (x) => { if (!(await page.js(x))) throw new Error(`Not true: ${x}`); };
  const text = (sel, words) => `[...document.querySelectorAll(${JSON.stringify(sel)})].some((n) => n.textContent.includes(${JSON.stringify(words)}))`;
  const press = async (sel, words) => {
    const find = `[...document.querySelectorAll(${JSON.stringify(sel)})].find((n) => (n.textContent + ' ' + (n.getAttribute('aria-label') || '')).includes(${JSON.stringify(words)}) && !n.disabled)`;
    await page.until(`!!${find}`);
    await page.js(`${find}.click()`);
  };
  const noDialog = "!document.querySelector('dialog[open]')";
  const type = async (words) => { await page.js("(() => { const i = document.querySelector('#searchInput'); i.focus(); i.value = ''; })()"); await page.send('Input.insertText', { text: words }); };

  await step('open the library', async () => {
    await page.until("document.readyState === 'complete' && typeof App !== 'undefined' && !document.querySelector('#launcher').hidden");
    await page.js(`(async () => { const r = await API.linkProject(${JSON.stringify(dir)}, 'Lake'); document.querySelector('#launcher').hidden = true; await App.openProject(r.project, { fresh: true }); App.runScan(() => API.rescan()); })()`);
    await page.until(`App.busy() === false && Number(document.querySelector('#libraryCount').dataset.total) === ${count}`, 30000);
  });
  await step('a search that finds nothing offers the pictures; the download needs agreement', async () => {
    await type('red things');
    await press('.search-option', 'Find photos by what they show');
    await page.until(text('dialog[open] p', 'never sent anywhere'));
    await page.shot('50-content-consent');
    if (model.installed() || model.status().downloading) throw new Error('Downloaded without being asked to');
    await press('dialog[open] .btn-primary', 'Download');
    await page.until(text('#jobs .job-text', 'Downloading'));
    await page.until("(async () => { const s = await API.get('/api/discovery'); return s.last && s.last.ended === 'complete'; })()", 30000);
    await check(`API.get('/api/discovery').then((s) => s.described === ${count})`);
  });
  await step('photos are found by what they show, apart from exact matches', async () => {
    await type('red');
    await press('.search-option', 'Photos that show “red”');
    await page.until("App.view === 'found' && Found.ids().length >= 2");
    await check(text('#foundPage .section-title', 'Looks like “red”'));
    await check("API.photos(Found.ids()).then((l) => { const n = l.map((p) => p.file_name); return n.includes('plain0.jpg') && n.includes('plain1.jpg') && !n.includes('plain2.jpg'); })");
    await page.until("document.querySelectorAll('#foundPage .tile.loaded').length >= 2");
    await page.shot('51-content-found');
    // A wrong result can be left out of this search, and brought back.
    const shown = await page.js('Found.ids()');
    await page.js(`Selection.set([${shown[0]}])`);
    await press('#selectionBar .bar-btn', 'Not this');
    await page.until(`!Found.ids().includes(${shown[0]}) && Selection.size === 0`);
    await press('#toast button', 'Undo');
    await page.until(`Found.ids().includes(${shown[0]})`);
  });
  await step('nothing that fits: said plainly, the nearest only when asked for', async () => {
    await type('elephant 2024');
    await page.key('Enter');
    await page.until(text('#foundPage .empty h2', 'No confident match'));
    await check('Found.ids().length === 0');
    await page.shot('52-content-none');
    await press('#foundPage .empty .btn', 'Show the closest anyway');
    await page.until("Found.ids().length > 0");
    await check(text('#foundPage .section-title', 'probably something else'));
  });
  await step('exact searches work as before', async () => {
    await type('Italy 2024');
    await page.key('Enter');
    await page.until("App.view === 'timeline' && Search.q === 'Italy 2024' && Search.total > 20");
    await check("document.querySelector('#searchLook').hidden");
    await page.js("Search.apply('')");
  });
  await step('compare similar shots with one zoom for both', async () => {
    await page.js('Analysis.start(null)');
    await page.until("(async () => !(await API.get('/api/analysis')).running)()", 60000);
    await page.js("App.go('review')");
    await press('.review-group .btn', 'Compare');
    await page.until("[...document.querySelectorAll('.compare-view img')].filter((i) => i.naturalWidth > 1000).length === 2", 15000);
    const at = () => page.js("[...document.querySelectorAll('.compare-view img')].map((i) => i.style.transform)");
    const plain = await at();
    await press('.compare-tools .icon-btn', 'Zoom in');
    await press('.compare-tools .icon-btn', 'Zoom in');
    const [a, b] = await at();
    if (a !== b || a === plain[0]) throw new Error(`Not in step: ${a} ${b}`);
    await page.shot('53-compare');
    await press('.compare-pane:nth-child(2) .btn', 'Make this the best');
    await page.until("document.querySelector('.compare-pane:nth-child(2) .compare-best')");
    await page.key('Escape');
    await page.until(`${noDialog} && ${text('.review-photo.best figcaption', 'Your choice')}`);
  });
  await step('how readily photos are put together, and taking a wrong group apart', async () => {
    await check(text('.review-head', 'Taken in a burst'));
    await page.shot('54-review');
    await press('.review-matching .segment', 'Only sure ones');
    await page.until("(async () => (await API.get('/api/suggestions')).mode === 'conservative')()");
    await press('.review-matching .segment', 'Balanced');
    await page.until("document.querySelectorAll('.review-group').length > 0");
    const n = await page.js("document.querySelectorAll('.review-group').length");
    await press('.review-group .btn', 'Wrong group');
    await page.until(`document.querySelectorAll('.review-group').length < ${n}`);
  });
  await step('a story: lock a scene, choose again, compare drafts', async () => {
    await page.js("(async () => { const { ids } = await API.post('/api/photos/ids', { q: '' }); const s = await API.post('/api/stories', { ids, length: 60 }); App.go('story/' + s.id); })()");
    await page.until("App.view === 'story' && !!Story.story && document.querySelectorAll('.scene img.loaded').length > 6");
    await check("document.querySelectorAll('.story-chapters .btn').length >= 2");
    const i = await page.js("Story.story.doc.scenes.findIndex((x) => x.type === 'photo')");
    const photo = await page.js(`Story.story.doc.scenes[${i}].photo`);
    await page.js(`document.querySelectorAll('.scene')[${i}].click()`);
    await press('.story-side .check', 'Lock');
    await page.until("document.querySelectorAll('.scene-lock').length === 1");
    await press('.story-page .icon-btn', 'More');
    await press('.menu-item', 'Drafts');
    await press('dialog[open] .btn', 'Other photos');
    await page.until("document.querySelectorAll('.draft-lane').length === 2 && document.querySelectorAll('.draft-slot img').length > 10 && document.querySelectorAll('.draft-changes li').length > 0");
    await page.shot('55-drafts');
    // Both versions line up: every column shows one photo twice, or one that only one of them has.
    await check("(() => { const [a, b] = [...document.querySelectorAll('.draft-lane')].map((l) => l.querySelectorAll('.draft-slot').length); return a === b && document.querySelectorAll('.draft-slot.only').length > 0; })()");
    await press('dialog[open] .btn-primary', 'Use this draft');
    await page.until(`${noDialog} && Story.story.doc.scenes.some((x) => x.locked && x.photo === ${photo})`);
    await check('Story.story.drafts === 1');
    await check("(() => { const l = Story.story.doc.scenes; const i = [...document.querySelectorAll('.scene')].findIndex((n) => n.getAttribute('aria-current') || n.getAttribute('aria-selected') === 'true' || n.classList.contains('chosen')); let t = 0; for (let k = 0; k < i; k++) t += l[k].seconds; return i >= 0 && Story.player.time >= t && Story.player.time <= t + l[i].seconds; })()");
  });
  for (const [k, name] of [['cinematic', 'Cinematic'], ['journal', 'Travel journal'], ['minimal', 'Minimal'], ['documentary', 'Documentary'], ['family', 'Family memories']]) {
    await step(`style ${name}: the preview and the video look alike`, async () => {
      await press('.event-head .btn', 'Look and music');
      await press('.theme', name);
      if (k === 'journal') await page.shot('56-look');
      await page.js("document.querySelectorAll('.popup').forEach((p) => p.hidePopover && p.matches(':popover-open') && p.hidePopover())");
      await page.until(`(async () => (await API.get('/api/stories/' + Story.story.id)).doc.options.theme === '${k}')()`);
      for (const type of ['title', 'photo', 'chapter']) {
        const i = await page.js(`Story.story.doc.scenes.findIndex((x) => x.type === '${type}'${type === 'photo' ? ' && x.caption' : ''})`);
        if (i < 0) continue;
        await page.js(`(() => { const [w] = [Story.story.doc.scenes]; let t = 0; for (let k = 0; k < ${i}; k++) t += w[k].seconds; Story.player.seek(t + w[${i}].seconds * 0.75); })()`);
        await page.until("[...document.querySelectorAll('.story-layer')].filter((n) => n.style.opacity > 0).every((n) => [...n.querySelectorAll('img')].every((i) => i.classList.contains('loaded')))");
        const box = await page.js("(() => { const r = document.querySelector('.story-stage').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 }; })()");
        const { data: png } = await page.send('Page.captureScreenshot', { format: 'png', clip: box });
        const still = Buffer.from(await page.js(`fetch('/api/stories/' + Story.story.id + '/still?scene=' + Story.story.doc.scenes[${i}].id).then((r) => r.arrayBuffer()).then((b) => { let s = ''; for (const x of new Uint8Array(b)) s += String.fromCharCode(x); return btoa(s); })`), 'base64');
        const size = { width: 640, height: 360, fit: 'fill' };
        const [a, b] = await Promise.all([Buffer.from(png, 'base64'), still].map((x) => sharp(x).removeAlpha().resize(size).toBuffer()));
        await sharp({ create: { width: 1290, height: 360, channels: 3, background: '#f0f' } }).composite([{ input: a, left: 0, top: 0 }, { input: b, left: 650, top: 0 }]).png().toFile(path.join(shots, `57-${k}-${type}.png`));
        const [p, q] = await Promise.all([a, b].map((x) => sharp(x).resize(32, 18).blur(1).raw().toBuffer()));
        let off = 0;
        for (let n = 0; n < p.length; n++) off += Math.abs(p[n] - q[n]);
        if (off / p.length > 16) throw new Error(`${type} differs by ${(off / p.length).toFixed(1)} of 255 on average`);
      }
    });
  }
  await step('a backup can be made and put back from Settings', async () => {
    await page.js("API.post('/api/albums', { name: 'Before' })");
    await page.click('#settingsBtn');
    await page.until(text('dialog[open] .setting', 'Find by what photos show'));
    await page.shot('58-settings');
    await page.until("!!document.querySelector('dialog[open] .settings')");
    await page.js("[...document.querySelectorAll('dialog[open] .setting')].find((n) => n.querySelector('strong').textContent === 'Backups').querySelector('.btn').click()");
    await press('dialog[open] .btn-primary', 'Back up now');
    // The weekly one may be in the list too, when this takes longer than a minute.
    const own = "[...document.querySelectorAll('.backup-list .setting')].filter((n) => n.textContent.includes('Made by you'))";
    await page.until(`${own}.length === 1`);
    await page.shot('59-backups');
    await page.js("API.post('/api/albums', { name: 'After' })");
    await page.js(`${own}[0].querySelector('.btn').click()`);
    await press('dialog[open] .btn', 'Put it back');
    await page.until("(async () => { const { albums } = await API.get('/api/albums'); return albums.length === 1 && albums[0].name === 'Before'; })()", 15000);
    await page.until(`App.busy() === false && ${noDialog}`, 15000);
  });
  await step('a damaged catalog: the app says so and puts a backup back', async () => {
    await page.js("API.post('/api/albums', { name: 'Kept' })");
    await page.js("API.post('/api/backups')");
    const folder = await page.js("API.get('/api/backups').then((r) => r.folder)");
    const file = path.join(path.dirname(folder), 'gallery.db');
    await page.js('App.closeProject()');
    project.closeProject();
    for (const end of ['-wal', '-shm']) fs.rmSync(file + end, { force: true });
    fs.writeFileSync(file, crypto.randomBytes(200000));
    await page.js('Projects.showLauncher(false)');
    await press('.recent-open', 'Lake');
    await page.until(text('dialog[open] h2', 'can’t be opened'));
    await page.shot('61-rescue');
    await press('.backup-list .btn', 'Put back');
    await press('dialog[open] .btn', 'Put it back');
    await page.until("(async () => { try { const { albums } = await API.get('/api/albums'); return albums.some((a) => a.name === 'Kept'); } catch (_) { return false; } })()", 15000);
    await page.until(`App.busy() === false && ${noDialog} && document.querySelector('#launcher').hidden`, 15000);
    // The browser notes these two refusals; they are what this step is about.
    for (const part of ['/api/projects/open', '/api/albums']) { const i = page.errors.findIndex((e) => /status of 4(00|09)/.test(e) && e.endsWith(part)); if (i >= 0) page.errors.splice(i, 1); }
  });
  await step('counting how often suggestions were right', async () => {
    await page.js('Judging.open()');
    await page.click('dialog[open] .judge-start input');
    await page.until("API.get('/api/evaluation').then((r) => r.on)");
    // The guided part: two selections without saying which is whose, then a search for nothing.
    await press('dialog[open] .btn-primary', 'Try it on your photos');
    await press('.judge-step', 'A trip');
    await page.click('.judge-event');
    await page.until("!!document.querySelector('.judge-sides, .judge .dialog-body > p')");
    await page.shot('60-judging-blind');
    if (await page.js("!!document.querySelector('.judge-sides')")) {
      await check("!/app|suggest/i.test(document.querySelector('.judge .dialog-body').textContent)");
      await press('.judge .btn-primary', 'I prefer the second');
    } else await press('.judge .btn', 'Other questions');
    await press('.judge-step', 'Something you don’t have');
    await page.js("(() => { document.querySelector('.judge input').value = 'a penguin'; document.querySelector('.judge form').requestSubmit(); })()");
    await page.until("document.querySelectorAll('.judge .dialog-foot .btn-primary').length === 1");
    await page.click('.judge .dialog-foot .btn-primary');
    await page.until("API.get('/api/evaluation').then((r) => r.trials.absent.searches === 1)");
    await press('.judge .btn', 'Other questions');
    await press('.judge .btn-primary', 'See the results');
    await page.until(text('dialog[open] .judge-part summary', 'Guided evaluation'));
    await press('dialog[open] .btn', 'Save report');
    await page.until("!!document.querySelector('.judge-report')");
    await check("!/penguin|jpg|Lake/i.test(document.querySelector('.judge-report').textContent)");
    await page.shot('60-judging');
    await page.js("document.querySelectorAll('dialog[open]').forEach((d) => d.close())");
  });
  await step('delete the download and what was read; everything else goes on', async () => {
    await page.click('#settingsBtn');
    await press('dialog[open] .link', 'Delete…');
    await press('dialog[open] .btn', 'That and the download');
    await page.until("(async () => { const s = await API.get('/api/discovery'); return !s.model.installed && s.described === 0; })()");
    await check(`API.search('Italy').then((r) => r.total === ${count})`);
  });
  if (print() !== before) { failures.push('photos'); console.log('FAIL  the photo files were changed'); } else console.log('ok    every photo file is exactly as it was');
  if (page.errors.length) { failures.push('page errors'); console.log(`FAIL  page errors\n      ${[...new Set(page.errors)].join('\n      ')}`); }
  page.close();
  for (const s of [server, files]) { s.closeAllConnections(); s.close(); }
  await shutdown();
  await new Promise((r) => setTimeout(r, 500));
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (_) { console.log(`Could not delete ${tmp}`); }
  console.log(`Screenshots: ${shots}`);
  process.exit(failures.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
