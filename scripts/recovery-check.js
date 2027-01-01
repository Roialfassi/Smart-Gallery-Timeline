'use strict';

/*
 * What a person sees when a library can't simply be opened: a drive pulled out while it is read,
 * one that comes back under another letter, another drive under the old letter, a lost catalog
 * with and without backups. Uses the app in a real browser on throwaway folders, which `subst`
 * shows as drives. That takes a drive letter away from the app as unplugging does, but it isn't
 * a real USB drive: Windows closes no files that were open.
 *
 *   node scripts/recovery-check.js [folder for screenshots]
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const sharp = require('sharp');
const { openPage } = require('./browser');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-recovery-'));
const shots = path.resolve(process.argv[2] || path.join(tmp, 'shots'));
const COUNT = 160;
const letters = 'ZYXWVUTSRQP'.split('').filter((l) => !fs.existsSync(`${l}:\\`)).slice(0, 2);
const mounted = new Set();
const subst = (...args) => { const r = spawnSync('subst', args, { encoding: 'utf8' }); if (r.status) throw new Error(`subst ${args.join(' ')}: ${r.stdout}`); };
const mount = (l, dir) => { subst(`${l}:`, dir); mounted.add(l); };
const unplug = (l) => { subst(`${l}:`, '/D'); mounted.delete(l); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function makePhotos(dir, from, n) {
  fs.mkdirSync(dir, { recursive: true });
  await Promise.all(Array.from({ length: n }, async (_, i) => {
    const k = from + i;
    const svg = `<svg width="1200" height="800"><rect width="1200" height="800" fill="hsl(${(k * 47) % 360},60%,45%)"/><circle cx="${100 + ((k * 91) % 1000)}" cy="${100 + ((k * 53) % 600)}" r="90" fill="white"/></svg>`;
    fs.writeFileSync(path.join(dir, `IMG_202405${String(1 + (k % 28)).padStart(2, '0')}_12${String(k % 60).padStart(2, '0')}${String(k % 59).padStart(2, '0')}_${k}.jpg`), await sharp(Buffer.from(svg)).jpeg().toBuffer());
  }));
}
const print = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).sort().map((f) => `${f}${fs.statSync(path.join(dir, f)).mtimeMs}${crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, f))).digest('hex')}`).join();

async function main() {
  if (process.platform !== 'win32' || letters.length < 2) throw new Error('Needs Windows and two free drive letters');
  fs.mkdirSync(shots, { recursive: true });
  const [one, two] = letters;
  const usb = path.join(tmp, 'usb');
  const other = path.join(tmp, 'other usb');
  const photos = path.join(usb, 'Photos');
  await Promise.all([makePhotos(photos, 0, COUNT), makePhotos(path.join(other, 'Photos'), 1000, 30)]);
  const before = [print(photos), print(path.join(other, 'Photos'))];
  const cache = path.join(tmp, 'cache');
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => r(p)); }); });
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], { env: { ...process.env, PORT: String(port), SGT_CACHE_DIR: cache }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch (_) { await sleep(50); } }
  const page = await openPage(`${base}/`, { tmp, shots });
  const api = async (method, url, body) => { const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: r.status, ...await r.json() }; };
  const idle = async () => { for (let i = 0; i < 400; i++) { const s = await api('GET', '/api/scan/status'); if (!s.running) return s; await sleep(50); } throw new Error('The scan never ended'); };
  const total = async () => (await api('GET', '/api/stats')).total;
  const must = (ok, what) => { if (!ok) throw new Error(what); };
  const choose = (dir) => page.js(`FolderBrowser.choose = async () => ({ baseDir: ${JSON.stringify(dir)}, name: 'My trip' })`);
  const press = async (words) => {
    const find = `[...document.querySelectorAll('dialog[open] .btn, dialog[open] button')].find((n) => n.textContent.includes(${JSON.stringify(words)}) && !n.disabled)`;
    await page.until(`!!${find}`);
    await page.js(`${find}.click()`);
  };
  const says = (words) => page.until(`[...document.querySelectorAll('dialog[open], #notice, .toast')].some((n) => n.textContent.includes(${JSON.stringify(words)}))`);
  /** Open another library, so that this one is closed. Refused while a scan that the page began is running. */
  const leave = async () => {
    for (let i = 0; i < 100; i++) { const r = await api('POST', '/api/projects/demo'); if (r.status === 200) return; must(r.errorCode === 'WRITE_LOCK_FAILED', r.message); await sleep(100); }
    throw new Error('Could not open another library');
  };
  const failures = [];
  const step = async (name, fn) => {
    try { await fn(); console.log(`ok    ${name}`); } catch (e) { failures.push(name); console.log(`FAIL  ${name}\n      ${e.message}`); await page.shot(`failed-recovery-${failures.length}`).catch(() => {}); await page.js("document.querySelectorAll('dialog[open]').forEach((d) => d.close())").catch(() => {}); }
  };
  const launcher = () => page.js('Projects.showLauncher(true)');
  const catalog = () => path.join(cache, 'libraries', fs.readdirSync(path.join(cache, 'libraries')).find((n) => n.startsWith('My-trip')));

  await page.until("document.readyState === 'complete' && typeof App !== 'undefined' && !document.querySelector('#launcher').hidden");
  mount(one, usb);
  await step('a drive pulled out while it is read: what was read stays, nothing is called deleted', async () => {
    await choose(`${one}:\\Photos`);
    await page.click('#lcLink');
    for (let i = 0; i < 400; i++) { const s = await api('GET', '/api/scan/status'); if (s.lastEvent && s.lastEvent.phase === 'ingest' && s.lastEvent.processed > 5) break; await sleep(5); }
    unplug(one);
    await idle();
    const { missing } = await api('GET', '/api/stats');
    must(missing === 0, `${missing} photos are called missing`);
    await page.js('App.checkConnection()');
    await says('can’t be reached');
    await page.shot('70-unplugged');
    console.log(`        ${await total()} of ${COUNT} had been read`);
    mount(one, usb);
    await page.js('App.checkConnection()');
    await sleep(500);
    await idle();
    if (await total() !== COUNT) { await api('POST', '/api/scan', {}); await idle(); }
    must(await total() === COUNT, `${await total()} photos after connecting it again`);
    const { ids } = await api('GET', '/api/layout');
    must((await api('POST', '/api/albums', { name: 'Kept', ids: ids.slice(0, 5) })).status === 200, 'album');
  });
  await step('another drive under the same letter: its photos don’t push the library’s out', async () => {
    unplug(one);
    mount(one, other);
    await api('POST', '/api/scan', {});
    const s = await idle();
    const { albums } = await api('GET', '/api/albums');
    must(albums[0].count === 5, 'The album lost photos');
    must((await total()) >= COUNT, `Only ${await total()} photos are shown: ${JSON.stringify(s.terminal).slice(0, 300)}`);
    unplug(one);
    mount(one, usb);
    await api('POST', '/api/scan', {});
    await idle();
    must((await total()) === COUNT, `${await total()} photos once the right drive is back`);
  });
  await step('the drive comes back under another letter: Browse a folder offers the library it has', async () => {
    await launcher();
    unplug(one);
    mount(two, usb);
    await choose(`${two}:\\Photos`);
    await page.click('#lcLink');
    await says('These look like the photos of your library “My trip”');
    await says('Make a separate one');
    await page.shot('71-new-letter');
    await press('Open that library');
    await page.until(`App.project && App.project.baseDir.startsWith('${two}:') && !App.busy()`);
    await idle();
    must((await total()) === COUNT && (await api('GET', '/api/albums')).albums[0].count === 5, 'Not the same library');
  });
  await step('the catalog is lost without any backup: said so, nothing starts from empty by itself', async () => {
    await launcher();
    await leave();
    await idle();
    const dir = catalog();
    fs.cpSync(dir, path.join(tmp, 'copy elsewhere'), { recursive: true });
    for (const n of fs.readdirSync(dir)) if (n.startsWith('gallery.db') || n === 'backups') fs.rmSync(path.join(dir, n), { recursive: true });
    await launcher();
    await page.until("[...document.querySelectorAll('.recent-open')].some((n) => n.textContent.includes('My trip'))");
    await page.js("[...document.querySelectorAll('.recent-open')].find((n) => n.textContent.includes('My trip')).click()");
    await says('is missing. Your photos are not affected');
    await says('no backup of its own');
    await page.shot('72-lost-catalog');
    must(!fs.existsSync(path.join(dir, 'gallery.db')), 'A new catalog was made');
  });
  await step('a copy kept somewhere else is found and put back', async () => {
    await choose(path.join(tmp, 'copy elsewhere'));
    await press('Look for a backup');
    await page.until("document.querySelectorAll('dialog[open] .backup-list .setting').length >= 1");
    await page.shot('73-backup-elsewhere');
    await press('Put back');
    await press('Put it back');
    await page.until("App.project && App.project.name === 'My trip' && !App.busy() && !document.querySelector('dialog[open]')");
    await idle();
    must((await total()) === COUNT && (await api('GET', '/api/albums')).albums[0].count === 5, 'Not everything is back');
  });
  await step('starting again reads the photos anew, and only after asking', async () => {
    await leave();
    await idle();
    fs.rmSync(catalog(), { recursive: true }); // everything of it
    await page.js(`Projects.openAt('${two}:\\\\Photos')`);
    await says('are missing from the app’s folder');
    await press('Start again from the photos');
    await says('are not there any more');
    await page.shot('74-start-again');
    await page.js("[...document.querySelectorAll('dialog[open] .btn')].filter((b) => b.textContent.trim() === 'Start again').pop().click()");
    await page.until("App.project && App.project.name === 'My trip' && !document.querySelector('dialog[open]')");
    await sleep(300);
    await idle();
    must((await total()) === COUNT && (await api('GET', '/api/albums')).albums.length === 0, 'Not read again');
  });
  await step('no photo file was changed', async () => { must([print(photos), print(path.join(other, 'Photos'))].join() === before.join(), 'They differ'); });

  const unexpected = [...new Set(page.errors)].filter((e) => !/status of 4\d\d/.test(e)); // refusals are the point here
  if (unexpected.length) { failures.push('page errors'); console.log(`FAIL  page errors\n      ${unexpected.join('\n      ')}`); }
  page.close();
  server.kill();
  await sleep(800);
  console.log(shots.startsWith(tmp) ? '' : `Screenshots: ${shots}`);
  return failures.length ? 1 : 0;
}
main().catch((e) => { console.error(e); return 1; }).then((code) => {
  for (const l of mounted) spawnSync('subst', [`${l}:`, '/D']);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); } catch (_) { console.log(`Could not delete ${tmp}`); }
  process.exit(code);
});
