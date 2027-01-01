'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const sharp = require('sharp');
const { api, add, newProject, getDb, TMP } = require('../test-support/catalog');
const { scanDirectory } = require('../src/services/scanner');
const search = require('../src/services/search');
const model = require('../src/services/discovery/model');
const engine = require('../src/services/discovery/engine');
const relevance = require('../src/services/discovery/relevance');
const { createTokenizer } = require('../src/services/discovery/tokenizer');

const WORKER = path.join(__dirname, '../test-support/content-worker.js');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const wait = async (test_, ms = 15000) => { const end = Date.now() + ms; while (!(await test_())) { assert.ok(Date.now() < end, 'took too long'); await new Promise((r) => setTimeout(r, 15)); } };

/** Two small files in place of the real download, from a server that can misbehave. */
const DATA = { 'a.bin': crypto.randomBytes(300000), 'b.bin': Buffer.from('words') };
let asked = [];
let behave = null; // (req, res, data) => true when it answered
const server = http.createServer((req, res) => {
  const data = DATA[path.basename(req.url)];
  asked.push({ url: req.url, range: req.headers.range, headers: req.headers });
  if (behave && behave(req, res, data)) return;
  const from = Number((/bytes=(\d+)-/.exec(req.headers.range || '') || [])[1] || 0);
  res.writeHead(from ? 206 : 200);
  res.end(data.subarray(from));
}).unref();
const listening = new Promise((r) => server.listen(0, '127.0.0.1', r));

beforeEach(async () => {
  await listening;
  await engine.stop();
  await engine.closeSearch();
  await model.remove();
  behave = null;
  asked = [];
  model._useFiles(Object.entries(DATA).map(([name, d]) => ({ name, url: `http://127.0.0.1:${server.address().port}/${name}`, bytes: d.length, sha256: sha(d) })));
  engine._useWorker(WORKER);
});

async function install() { await api('POST', '/api/discovery/download', { agreed: true }); await model.finished(); assert.strictEqual(model.installed(), true); }

const RGB = { red: [210, 25, 25], green: [20, 200, 30], blue: [25, 25, 210] };
/** A scanned library of plain pictures; `list` holds colour names. */
async function coloured(list, name) {
  const base = newProject(name);
  await Promise.all(list.map(async (c, i) => {
    const [r, g, b] = RGB[c];
    const file = path.join(base, 'Photos', `${String(i).padStart(3, '0')}-${i}.jpg`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await sharp({ create: { width: 64 + i, height: 48, channels: 3, background: { r, g, b } } })
      .composite([{ input: Buffer.from(`<svg width="60" height="40"><text y="20" font-size="12">${i}</text></svg>`) }]).jpeg().toFile(file); // a number, so that no two have the same content
  }));
  await scanDirectory(base);
  return base;
}
const colourOf = (list, ids) => ids.map((id) => list[Number(getDb().prepare('SELECT file_name FROM photos WHERE id = ?').pluck().get(id).slice(0, 3))]);

test('nothing is downloaded without agreement, and everything else works without the download', async () => {
  newProject();
  add({ at: '2024-05-01T10:00:00', city: 'Rome', cc: 'IT', file: 'boat.jpg' });
  assert.strictEqual((await api('POST', '/api/discovery/download', {})).status, 400);
  assert.strictEqual((await api('POST', '/api/discovery/start')).body.errorCode, 'MODEL_MISSING');
  const s = (await api('GET', '/api/discovery')).body;
  assert.deepStrictEqual([s.model.installed, s.mode, s.described, s.running], [false, 'off', 0, false]);
  assert.strictEqual((await api('GET', '/api/search?q=boat')).body.total, 1);
  assert.strictEqual((await api('GET', '/api/search/visual?q=boat')).body.state, 'missing');
  engine.resume();
  assert.strictEqual(asked.length, 0);
});

test('the download is checked, says nothing about the user, and continues where it was interrupted', async () => {
  newProject();
  behave = (req, res, data) => { if (req.headers.range || !req.url.includes('a.bin')) return false; res.writeHead(200, { 'Content-Length': data.length }); res.write(data.subarray(0, 100000), () => setTimeout(() => res.destroy(), 60)); return true; };
  await api('POST', '/api/discovery/download', { agreed: true });
  await model.finished();
  let s = (await api('GET', '/api/discovery')).body.model;
  assert.deepStrictEqual([s.installed, s.last.ended], [false, 'failed']);
  behave = null;
  await install();
  assert.match(asked.find((a) => a.range).range, /^bytes=[1-9]\d*-$/);
  assert.ok(fs.readFileSync(path.join(model.dir(), 'a.bin')).equals(DATA['a.bin']));
  assert.ok(!fs.readdirSync(model.dir()).some((f) => f.endsWith('.partial')));
  for (const { headers } of asked) assert.deepStrictEqual([headers.cookie, headers.referer, headers.authorization], [undefined, undefined, undefined]);
  s = (await api('GET', '/api/discovery')).body.model;
  assert.deepStrictEqual([s.installed, s.last.ended], [true, 'complete']);
});

test('a changed file is refused, at the download and later', async () => {
  newProject();
  behave = (req, res, data) => { if (!req.url.includes('a.bin')) return false; const bad = Buffer.from(data); bad[5] ^= 1; res.end(bad); return true; };
  model.download();
  await model.finished();
  assert.match(model.status().last.message, /not the expected file/);
  assert.deepStrictEqual(fs.readdirSync(model.dir()), []);
  behave = null;
  await install();
  const file = path.join(model.dir(), 'b.bin');
  model._useFiles(Object.entries(DATA).map(([name, d]) => ({ name, url: 'http://127.0.0.1:9/', bytes: d.length, sha256: sha(d) }))); // a new run of the app
  fs.writeFileSync(file, 'wards'); // same length
  assert.strictEqual(await model.verify(), false);
  assert.strictEqual(model.installed(), false);
});

test('cancelling a download keeps what has arrived', async () => {
  newProject();
  behave = (req, res, data) => { if (req.headers.range) return false; res.writeHead(200); res.write(data.subarray(0, 50000)); return true; }; // never ends
  model.download();
  await wait(() => model.status().downloading && model.status().downloading.done >= 50000);
  await api('POST', '/api/discovery/cancel');
  assert.deepStrictEqual([model.status().last.ended, model.status().downloading], ['stopped', null]);
  assert.strictEqual(fs.statSync(path.join(model.dir(), 'a.bin.partial')).size, 50000);
});

test('photos are described once each, by content, and found in levels', async () => {
  const list = [...Array(6).fill('red'), ...Array(4).fill('blue'), ...Array(3).fill('green')];
  const base = await coloured(list, 'colours');
  fs.copyFileSync(path.join(base, 'Photos', '000-0.jpg'), path.join(base, 'Photos', '000-copy.jpg'));
  await scanDirectory(base);
  await install(); // starts describing by itself, as it was asked for in this library
  await wait(async () => (await api('GET', '/api/discovery')).body.last);
  const s = (await api('GET', '/api/discovery')).body;
  assert.deepStrictEqual([s.mode, s.described, s.total, s.last.done, s.last.failed], ['on', 14, 14, 13, 0]);
  const red = (await api('GET', '/api/search/visual?q=red')).body;
  assert.deepStrictEqual([red.level, red.strong.length, red.compared, red.words], ['strong', 7, 14, 'red']);
  assert.ok(colourOf(list, red.strong).every((c) => c === 'red'));
  const none = (await api('GET', '/api/search/visual?q=elephant')).body;
  assert.deepStrictEqual([none.level, none.strong.length, none.possible.length], ['none', 0, 0]);
  assert.ok(none.nearest.length > 0, 'the nearest are offered apart');
  // Nothing it worked out becomes a tag or reaches a file.
  assert.strictEqual(getDb().prepare("SELECT COUNT(*) FROM tags WHERE name LIKE '%red%'").pluck().get(), 0);
  // Facts limit the photos that are compared; exact matches are not repeated.
  getDb().prepare("UPDATE photos SET favorite = 1 WHERE file_name IN ('001-1.jpg', '007-7.jpg')").run();
  const loved = (await api('GET', '/api/search/visual?q=favorites red')).body;
  assert.deepStrictEqual([loved.compared, loved.strong.length, loved.filter], [2, 1, 'favorites']);
  assert.strictEqual((await api('GET', '/api/search/visual?q=favorites')).body.state, 'exact');
  // The model learned English and would answer other scripts with confident nonsense.
  assert.strictEqual((await api('GET', `/api/search/visual?q=${encodeURIComponent('אדום')}`)).body.state, 'language');
  // Gone from the library, gone from the results.
  getDb().prepare('UPDATE photos SET hidden = 1 WHERE id = ?').run(red.strong[0]);
  assert.strictEqual((await api('GET', '/api/search/visual?q=red')).body.strong.length, 6);
});

test('describing can be paused and continues; new and changed photos are added', async () => {
  const list = Array.from({ length: 24 }, (_, i) => ['red', 'green', 'blue'][i % 3]);
  const base = await coloured(list, 'paused');
  process.env.SGT_TEST_SLOW = '60';
  try {
    await install();
    await wait(() => engine.status().running && engine.status().job.done >= 4);
    const s = (await api('POST', '/api/discovery/pause')).body;
    assert.deepStrictEqual([s.running, s.mode], [false, 'paused']);
    assert.ok(s.described >= 4 && s.described < 24, `${s.described}`);
    engine.resume();
    assert.strictEqual(engine.status().running, false, 'stays paused until the user goes on');
    const was = s.described;
    const now = (await api('POST', '/api/discovery/start')).body;
    assert.strictEqual(now.job.total, 24 - was);
  } finally { delete process.env.SGT_TEST_SLOW; }
  await engine.idle();
  assert.strictEqual(engine.status().described, 24);
  await sharp({ create: { width: 90, height: 48, channels: 3, background: { r: 20, g: 20, b: 220 } } }).jpeg().toFile(path.join(base, 'Photos', '900-new.jpg'));
  await scanDirectory(base);
  assert.strictEqual(engine.status().described, 24);
  engine.resume();
  await engine.idle();
  assert.deepStrictEqual([engine.status().described, engine.status().last.done], [25, 1]);
});

test('a process that keeps crashing loses no finished work and does not stop the rest', async () => {
  await coloured(Array.from({ length: 12 }, () => 'green'), 'crash');
  process.env.SGT_TEST_CRASH = '2';
  try { await install(); await wait(() => engine.status().last); } finally { delete process.env.SGT_TEST_CRASH; }
  const s = engine.status();
  assert.deepStrictEqual([s.last.ended, s.described, s.last.done], ['complete', 12, 12]);
  assert.ok(s.last.failed > 0 && s.last.failed < 8);
  assert.strictEqual((await api('GET', '/api/search?q=2024')).status, 200);
});

test('unreadable pictures are not tried again; those of an older version are', async () => {
  await coloured(['red', 'blue'], 'stale');
  const db = getDb();
  const [a, b] = db.prepare('SELECT content_hash FROM photos ORDER BY id').pluck().all();
  db.prepare('INSERT INTO photo_vectors VALUES (?, ?, NULL, NULL)').run(a, model.KEY);
  db.prepare("INSERT INTO photo_vectors VALUES (?, 'older-model', zeroblob(512), 0)").run(b);
  await install();
  await wait(() => engine.status().last);
  assert.strictEqual(engine.status().last.done, 1);
  assert.deepStrictEqual(db.prepare('SELECT DISTINCT model FROM photo_vectors').pluck().all(), [model.KEY]);
});

test('the descriptions and the download can be deleted', async () => {
  await coloured(['red', 'blue'], 'gone');
  await install();
  await wait(() => engine.status().last);
  const kept = (await api('DELETE', '/api/discovery')).body;
  assert.deepStrictEqual([kept.described, kept.mode, kept.model.installed], [0, 'off', true]);
  const none = (await api('DELETE', '/api/discovery?model=1')).body;
  assert.strictEqual(none.model.installed, false);
  assert.ok(!fs.existsSync(model.dir()));
  assert.strictEqual((await api('GET', '/api/search/visual?q=red')).body.state, 'missing');
});

test('a search is split into facts and words for what a photo shows', () => {
  newProject();
  add({ at: '2023-06-01T10:00:00', cc: 'IT', city: 'Como', camera: 'Canon EOS R5' });
  add({ at: '2022-06-01T10:00:00', cc: 'JP', city: 'Kyoto' });
  const db = getDb();
  db.prepare("INSERT INTO tags (name, type) VALUES ('beach', 'manual')").run();
  db.prepare("INSERT INTO photo_tags (photo_id, tag_id, source) VALUES (1, (SELECT id FROM tags WHERE name = 'beach'), 'manual')").run();
  const cases = {
    'sunset over the sea': ['sunset over the sea', ''],
    'historical buildings in Italy': ['historical buildings', 'Italy'],
    'food in Japan': ['food', 'Japan'],
    'boats on a lake 2023': ['boats on a lake', '2023'],
    'dogs at the beach': ['dogs at the beach', ''],
    'dogs tag:beach': ['dogs', 'tag:beach'],
    'favorites birthday cake': ['birthday cake', 'favorites'],
    'Kyoto 2022': ['', 'Kyoto 2022'],
    'snow -Italy': ['snow', '-Italy'],
  };
  cases['a church or a tower'] = ['a church or a tower', '']; // one description, as long as no fact is part of it
  for (const [q, want] of Object.entries(cases)) { const { words, filter } = search.describe(q); assert.deepStrictEqual([words, filter], want, q); }
});

test('words that mean the same as an everyday one are not held back by it', () => {
  const unit = (at) => Float32Array.from({ length: 512 }, (_, i) => (i === at ? 1 : 0));
  assert.deepStrictEqual(relevance.synonyms(unit(3)).length, 0);
  // The rest of the bank fits this photo as well as the synonym does: without it, half the resistance.
  const common = 10;
  const half = (10 - Math.log(2)) / relevance.SCALE;
  assert.ok(Math.abs(relevance.score(-1, common, [half]) - (-1 + Math.log(2))) < 1e-6);
  assert.strictEqual(relevance.score(-1, common, []), -1);
  assert.ok(Number.isFinite(relevance.score(0, common, [common / relevance.SCALE])), 'nothing else fits at all');
});

test('the limits separate levels, and the words are cut up the way the model expects', () => {
  assert.deepStrictEqual([relevance.level(0.5), relevance.level(-1), relevance.level(-3)], ['strong', 'possible', null]);
  assert.strictEqual(require('../src/services/discovery/concepts').length * 512, fs.statSync(path.join(__dirname, `../src/services/discovery/concepts-${model.KEY}.bin`)).size, 'run scripts/make-concepts.js after changing the list');
  const merges = path.join(TMP, 'merges.txt');
  fs.writeFileSync(merges, '#version: 0.2\nc a\nca t</w>\n');
  const ids = createTokenizer(merges)('Cat');
  assert.deepStrictEqual(ids, [514, 513, 515], 'start, "cat" as one piece, end'); // 512 letters and two merges come before the start here
});
