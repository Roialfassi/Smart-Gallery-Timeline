'use strict';

/*
 * Searching by content with the real download, from beginning to end: the tests use a stand-in
 * for the model, this doesn't. Fetches some 40 MB from the public addresses in model.js, into a
 * temporary folder, and works on the demo photos. Needs an internet connection.
 *
 *   node scripts/model-check.js
 *
 * Checked: cancelling and continuing a download, a connection that breaks off, describing photos,
 * pausing, searches with known answers, words for nothing, other languages, a damaged file,
 * removal and starting over. Times are printed; they belong to this computer.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-model-'));
process.env.SGT_CACHE_DIR = path.join(tmp, 'cache');
const { createApp, shutdown } = require('../src/api/server');
const project = require('../src/services/project');
const { getDb } = require('../src/db/database');
const { scanDirectory } = require('../src/services/scanner');
const model = require('../src/services/discovery/model');
const engine = require('../src/services/discovery/engine');

const KNOWN = [
  // [what to ask, photos that show it: one of them must come first, and be shown]
  ['a waterfall', /california-0[7-8]/], ['a ferris wheel', /london-0[1-4]|california-11/], ['a bridge over a river', /london-0[5-9]|italy-06/],
  ['a tower at night', /tokyo-0[3-7]|paris-/], ['a road along the coast', /california-0[1-4]/], ['a desert canyon', /california-1[23]/],
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (what, ok, note = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}${note ? `: ${note}` : ''}`); };

async function main() {
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const api = async (method, url, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); return r.json(); };
  const dir = path.join(tmp, 'Photos');
  fs.cpSync(path.join(__dirname, '..', 'assets', 'demo'), dir, { recursive: true, filter: (f) => !f.endsWith('.json') });
  project.linkProject({ baseDir: dir });
  await scanDirectory(dir);
  const total = getDb().prepare('SELECT COUNT(*) FROM photos').pluck().get();
  check('before the download nothing is searched', (await api('GET', '/api/search/visual?q=a%20waterfall')).state === 'missing');

  // --- the download
  let t = performance.now();
  model.download();
  while (model.status().downloading && model.status().downloading.done < 5e6) await sleep(5);
  await model.cancel();
  const partial = () => fs.readdirSync(model.dir()).filter((f) => f.endsWith('.partial')).map((f) => fs.statSync(path.join(model.dir(), f)).size).reduce((a, b) => a + b, 0);
  check('a cancelled download stops and keeps its part', model.status().last.ended === 'stopped' && !model.installed() && partial() > 0, `${(partial() / 1e6).toFixed(1)} MB kept`);
  const real = globalThis.fetch;
  let ranged = false;
  globalThis.fetch = async (url, options) => { // the connection breaks off after a while
    if (!/^https:/.test(url)) return real(url, options);
    if (options.headers.Range) ranged = true;
    const r = await real(url, options);
    let left = 3e6;
    return { ok: r.ok, status: r.status, body: (async function* cut() { for await (const c of r.body) { left -= c.length; if (left < 0) throw new TypeError('terminated'); yield c; } })() };
  };
  model.download();
  await model.finished();
  check('a broken connection is explained, and it continues where it stopped', model.status().last.ended === 'failed' && /continues where it stopped/.test(model.status().last.message) && ranged, model.status().last.message);
  globalThis.fetch = real;
  await api('POST', '/api/discovery/download', { agreed: true });
  await model.finished();
  check('the rest is fetched and every file is what was published', model.installed() && await model.verify(), `${((performance.now() - t) / 1000).toFixed(1)} s with both interruptions`);

  // --- describing
  await sleep(300);
  await engine.pause();
  const some = engine.status().described;
  check('describing can be paused', engine.status().mode === 'paused' && !engine.status().running, `${some} of ${total}`);
  t = performance.now();
  engine.start();
  await engine.idle();
  const s = engine.status();
  check('and continues until every photo is described', s.described === total && s.last.failed === 0, `${((total - some) / ((performance.now() - t) / 1000)).toFixed(0)} photos a second, starting included`);
  await engine.closeSearch();

  // --- searching
  t = performance.now();
  await api('GET', '/api/search/visual?q=a%20flower');
  console.log(`      first search, everything cold: ${(performance.now() - t).toFixed(0)} ms`);
  const names = new Map(getDb().prepare('SELECT id, file_name FROM photos').raw().all());
  for (const [q, right] of KNOWN) {
    const r = await api('GET', `/api/search/visual?q=${encodeURIComponent(q)}`);
    const first = names.get([...r.strong, ...r.possible][0]);
    check(`“${q}”`, !!first && right.test(first), `${first || 'nothing'}, ${r.strong.length} sure and ${r.possible.length} unsure`);
  }
  const sure = [];
  for (const q of ['a penguin', 'a birthday cake', 'an octopus', 'a motorcycle race', 'a baby sleeping', 'playing the piano']) if ((await api('GET', `/api/search/visual?q=${encodeURIComponent(q)}`)).level === 'strong') sure.push(q);
  check('six things that aren’t there: not sure about any', !sure.length, sure.join(', '));
  check('Hebrew isn’t guessed at', (await api('GET', `/api/search/visual?q=${encodeURIComponent('מפל')}`)).state === 'language');
  const times = [];
  for (const w of 'river,bridge,castle,garden,statue,crowd,train,sky,forest,window,market,snow,beach,bird,street,car,boat,rock,fog,bed,mirror,road,wheel,gold,moon,tree,shop,church,cloud,door'.split(',')) { t = performance.now(); await api('GET', `/api/search/visual?q=a%20${w}`); times.push(performance.now() - t); }
  times.sort((a, b) => a - b);
  console.log(`      new words, warm, ${total} photos: median ${times[15].toFixed(0)} ms, 95% within ${times[28].toFixed(0)} ms`);
  check('nothing it worked out became a tag', getDb().prepare("SELECT COUNT(*) FROM photo_tags WHERE source NOT IN ('folder', 'manual', 'file', 'exif')").pluck().get() === 0);

  // --- damage and removal
  await engine.closeSearch();
  const file = path.join(model.dir(), 'model.onnx');
  const bytes = fs.readFileSync(file);
  bytes[bytes.length >> 1] ^= 0xff;
  fs.writeFileSync(file, bytes);
  model._useFiles(null); // as after a restart
  const hurt = await api('GET', '/api/search/visual?q=a%20river');
  check('a damaged file is noticed before it is used', hurt.errorCode === 'MODEL_MISSING' && /damaged/.test(hurt.message), hurt.message);
  await api('POST', '/api/discovery/download', { agreed: true });
  await model.finished();
  check('downloading again repairs it, and what was described is still there', (await api('GET', '/api/search/visual?q=a%20waterfall')).state === 'ok' && engine.status().described === total);
  await api('DELETE', '/api/discovery?model=1');
  check('it can be removed completely', !fs.existsSync(model.dir()) && engine.status().described === 0 && (await api('GET', '/api/search/visual?q=a%20waterfall')).state === 'missing');

  server.closeAllConnections();
  server.close();
  await shutdown();
}
main().catch((e) => { failed++; console.error(e); }).finally(async () => {
  await sleep(300);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (_) { console.log(`Could not delete ${tmp}`); }
  process.exit(failed ? 1 : 0);
});
