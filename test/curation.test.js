'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const piexif = require('piexifjs');
const { api, add, newProject, getDb } = require('../test-support/catalog');
const { scene } = require('../test-support/scenes');
const { scanDirectory } = require('../src/services/scanner');
const engine = require('../src/services/analysis/engine');
const curation = require('../src/services/analysis/curation');
const features = require('../src/services/analysis/features');

async function shoot(file, at, n, options) {
  const exif = { '0th': {}, Exif: { [piexif.ExifIFD.DateTimeOriginal]: at }, GPS: {} };
  const buf = Buffer.from(piexif.insert(piexif.dump(exif), (await scene(n, options)).toString('binary')), 'binary');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
}
const idOf = (name) => getDb().prepare('SELECT id FROM photos WHERE file_name = ?').pluck().get(name);
const hashes = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => /\.jpg$/.test(f) && !f.includes('.smartgallery')).sort()
  .map((f) => crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, f))).digest('hex') + fs.statSync(path.join(dir, f)).mtimeMs);

/** A small trip with every kind of photo the recommendations are about. */
let base;
async function trip() {
  if (base) return base;
  base = newProject('trip');
  const p = (name, at, n, o) => shoot(path.join(base, 'Trip', name), `2024:06:${at}`, n, o);
  await Promise.all([
    p('burst1.jpg', '01 10:00:00', 1, { shift: 0, blur: 3 }), p('burst2.jpg', '01 10:00:01', 1, { shift: 1 }), p('burst3.jpg', '01 10:00:02', 1, { shift: 2, blur: 2 }),
    p('view1.jpg', '01 10:20:00', 2, {}), p('view2.jpg', '01 10:20:40', 2, { shift: 1 }),
    p('alone.jpg', '01 12:00:00', 3, {}),
    p('blurry.jpg', '02 09:00:00', 4, { blur: 6 }), p('dark.jpg', '02 09:10:00', 5, { gain: 0.07 }), p('bright.jpg', '02 09:20:00', 6, { gain: 1.4, lift: 170 }),
    p('small.jpg', '02 11:00:00', 7, { width: 480, height: 320 }), p('fine.jpg', '02 12:00:00', 8, {}),
    p('large.jpg', '03 09:00:00', 9, { width: 2400, height: 1600 }), p('resaved.jpg', '03 09:00:00', 9, { width: 1200, height: 800, quality: 60 }),
  ]);
  fs.mkdirSync(path.join(base, 'Copies'));
  fs.copyFileSync(path.join(base, 'Trip', 'alone.jpg'), path.join(base, 'Copies', 'alone-copy.jpg'));
  await scanDirectory(base);
  return base;
}

test('measurements tell sharp, blurred, dark and pale pictures apart', async () => {
  const of = async (o) => features.analyse(await scene(4, o), 'jpg');
  const [good, soft, blurred, dark, pale] = await Promise.all([of({}), of({ blur: 2 }), of({ blur: 6 }), of({ gain: 0.07 }), of({ gain: 1.4, lift: 170 })]);
  assert.ok(good.sharpness > soft.sharpness && soft.sharpness > blurred.sharpness);
  assert.ok(good.sharpness > 0.5 && blurred.sharpness < 0.1);
  assert.deepStrictEqual([good, blurred, dark, pale].map((p) => curation.issuesOf({ ...p, width: 1200, height: 800 })), [[], ['blurry'], ['dark'], ['bright']]);
});

test('likeness: the same scene is close, another is not, and the numbers are stable', async () => {
  const look = async (n, o) => (await features.analyse(await scene(n, o), 'jpg')).look;
  const [a, again, moved, other] = await Promise.all([look(1), look(1), look(1, { shift: 1 }), look(2)]);
  assert.ok(a.equals(again));
  assert.ok(curation.alike(a, moved) > 2 && curation.alike(a, other) < 0.5);
});

test('off: nothing is analysed, and everything still answers', async () => {
  await trip();
  await api('POST', '/api/analysis/mode', { mode: 'off' });
  assert.strictEqual((await api('POST', '/api/analysis/start', {})).body.errorCode, 'ANALYSIS_OFF');
  const s = (await api('GET', '/api/analysis')).body;
  assert.deepStrictEqual([s.mode, s.analysed, s.running], ['off', 0, false]);
  const { groups } = (await api('GET', '/api/suggestions')).body;
  assert.deepStrictEqual(groups.map((g) => [g.kind, g.exact, g.ids.length]), [['duplicate', true, 2]], 'identical files need no analysis');
  const ids = getDb().prepare('SELECT id FROM photos ORDER BY id').pluck().all();
  const best = (await api('POST', '/api/best', { ids, count: 6 })).body;
  assert.strictEqual(best.ids.length, 6);
  assert.strictEqual(best.analysed, 0);
  await api('POST', '/api/analysis/mode', { mode: 'ask' });
});

test('analysis runs in the background, can be stopped, and continues where it was', async () => {
  await trip();
  const before = hashes(base);
  assert.strictEqual((await api('POST', '/api/analysis/start', {})).body.running, true);
  while (engine.status().running && engine.status().job.done < 3) await new Promise((r) => setTimeout(r, 20));
  const stopped = (await api('POST', '/api/analysis/stop')).body;
  assert.strictEqual(stopped.running, false);
  assert.ok(stopped.analysed >= 3 && stopped.analysed <= 14, String(stopped.analysed));
  const { job } = (await api('POST', '/api/analysis/start', {})).body;
  if (stopped.analysed < 14) assert.strictEqual(job.total, 14 - stopped.analysed, 'only what is missing');
  await engine.idle();
  const done = (await api('GET', '/api/analysis')).body;
  assert.deepStrictEqual([done.analysed, done.total, done.running], [14, 14, false]);
  assert.ok(done.bytes > 14 * 275 && done.bytes < 14 * 600);
  assert.strictEqual(engine.start().running, false, 'nothing left to do');
  assert.deepStrictEqual(hashes(base), before, 'photos untouched');
});

test('duplicates, bursts and similar shots are grouped, with the best one first', async () => {
  await trip(); await engine.start(); await engine.idle();
  const { groups, issues } = (await curation.suggestions());
  const names = (ids) => ids.map((id) => getDb().prepare('SELECT file_name FROM photos WHERE id = ?').pluck().get(id)).sort();
  const find = (name) => groups.find((g) => g.ids.includes(idOf(name)));
  assert.deepStrictEqual([find('burst1.jpg').kind, names(find('burst1.jpg').ids)], ['burst', ['burst1.jpg', 'burst2.jpg', 'burst3.jpg']]);
  assert.strictEqual(find('burst1.jpg').best, idOf('burst2.jpg'));
  assert.ok(find('burst1.jpg').why.includes('Sharpest'));
  assert.deepStrictEqual([find('view1.jpg').kind, find('view1.jpg').ids.length], ['similar', 2]);
  assert.deepStrictEqual([find('alone.jpg').kind, find('alone.jpg').exact], ['duplicate', true]);
  assert.deepStrictEqual([find('large.jpg').kind, find('large.jpg').exact, find('large.jpg').best, find('large.jpg').why], ['duplicate', false, idOf('large.jpg'), ['Largest']]);
  assert.strictEqual(groups.length, 4, 'different scenes stay apart');
  assert.deepStrictEqual([names(issues.dark.ids), names(issues.bright.ids), names(issues.small.ids)], [['dark.jpg'], ['bright.jpg'], ['small.jpg']]);
  assert.ok(names(issues.blurry.ids).includes('blurry.jpg'));
});

test('favorites and choices outrank quality, and can be taken back', async () => {
  await trip(); await engine.start(); await engine.idle();
  const group = async () => (await curation.suggestions()).groups.find((g) => g.kind === 'burst');
  const [soft, sharpOne] = ['burst1.jpg', 'burst2.jpg'].map(idOf);
  await api('POST', '/api/photos/favorite', { ids: [soft], favorite: true });
  assert.deepStrictEqual([(await group()).best, (await group()).why[0]], [soft, 'Your favorite']);
  await api('POST', '/api/suggestions/pick', { best: sharpOne, ids: (await group()).ids });
  assert.deepStrictEqual([(await group()).best, (await group()).why[0], (await group()).kept], [sharpOne, 'Your choice', [soft]]);
  await api('POST', '/api/photos/choice', { ids: (await group()).ids, choice: null });
  await api('POST', '/api/photos/favorite', { ids: [soft], favorite: false });
  assert.strictEqual((await group()).best, sharpOne);
  assert.strictEqual((await api('POST', '/api/suggestions/pick', { best: 1e6, ids: [soft] })).status, 400);
});

test('protected photos are left out of warnings, dismissed suggestions can come back', async () => {
  await trip(); await engine.start(); await engine.idle();
  const dark = idOf('dark.jpg');
  await api('POST', '/api/photos/choice', { ids: [dark], protect: true });
  assert.ok(!(await curation.suggestions()).issues.dark.ids.includes(dark));
  assert.deepStrictEqual([curation.about(dark).protected, curation.about(dark).issues], [true, ['dark']]);
  await api('POST', '/api/photos/choice', { ids: [dark], protect: false });
  await api('POST', '/api/suggestions/dismiss', { kind: 'dark', ids: [dark] });
  assert.deepStrictEqual([(await curation.suggestions()).issues.dark.ids, (await curation.suggestions()).issues.dark.dismissed], [[], [dark]]);
  await api('POST', '/api/suggestions/dismiss', { kind: 'dark', ids: [dark], restore: true });
  assert.deepStrictEqual((await curation.suggestions()).issues.dark.ids, [dark]);
  const g = (await curation.suggestions()).groups[0];
  await api('POST', '/api/suggestions/dismiss', { kind: 'group', ids: g.ids });
  assert.strictEqual((await curation.suggestions()).groups[0].dismissed, true);
  await api('POST', '/api/suggestions/dismiss', { kind: 'group', ids: g.ids, restore: true });
  assert.strictEqual((await curation.suggestions()).groups[0].dismissed, false);
});

test('the best photos: one of each group, every day, no faulty ones, favorites always', async () => {
  await trip(); await engine.start(); await engine.idle();
  const ids = getDb().prepare('SELECT id FROM photos').pluck().all();
  const best = curation.best(ids, 6);
  const names = best.ids.map((id) => getDb().prepare('SELECT file_name FROM photos WHERE id = ?').pluck().get(id));
  assert.strictEqual(best.ids.length, 6);
  assert.strictEqual(names.filter((n) => n.startsWith('burst')).length, 1);
  assert.strictEqual(names.filter((n) => n.startsWith('view')).length, 1);
  assert.ok(names.includes('fine.jpg') && names.includes('large.jpg') && !names.includes('resaved.jpg'));
  assert.ok(!names.includes('blurry.jpg') && !names.includes('dark.jpg'), names.join());
  const loved = idOf('blurry.jpg');
  curation.choose([loved], { choice: 'pick' });
  assert.ok(curation.best(ids, 4).ids.includes(loved));
  curation.choose([loved], { choice: 'skip' });
  assert.ok(!curation.best(ids, 14).ids.includes(loved));
  curation.choose([loved], { choice: null });
});

test('changed photos are analysed again, unreadable ones are reported and not retried', async () => {
  await trip(); await engine.start(); await engine.idle();
  await shoot(path.join(base, 'Trip', 'fine.jpg'), '2024:06:02 12:00:00', 4, { blur: 5 });
  fs.writeFileSync(path.join(base, 'Trip', 'broken.jpg'), 'not a photo');
  await scanDirectory(base);
  assert.ok(engine.start().job.total >= 1);
  await engine.idle();
  assert.ok(curation.about(idOf('fine.jpg')).issues.includes('blurry'));
  assert.strictEqual(engine.start().running, false);
});

test('deleting the analysis keeps photos and decisions', async () => {
  await trip(); await engine.start(); await engine.idle();
  curation.choose([idOf('alone.jpg')], { protect: true });
  const { body } = await api('DELETE', '/api/analysis');
  assert.deepStrictEqual([body.analysed, body.bytes], [0, 0]);
  assert.strictEqual(curation.about(idOf('alone.jpg')).protected, true);
  assert.ok(fs.existsSync(path.join(base, 'Trip', 'alone.jpg')));
});

test('a selection from a long trip covers every day and place without any analysis', () => {
  newProject();
  const ids = [];
  for (let d = 1; d <= 10; d++) {
    const many = d === 3 ? 400 : 20;
    for (let i = 0; i < many; i++) ids.push(add({ at: `2023-05-${String(d).padStart(2, '0')}T${String(8 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`, lat: 40 + d, lon: 10 }));
  }
  const best = curation.best(ids, 30);
  const days = new Map();
  for (const at of getDb().prepare('SELECT date_local FROM photos WHERE id IN (SELECT value FROM json_each(?))').pluck().all(JSON.stringify(best.ids))) days.set(at.slice(0, 10), (days.get(at.slice(0, 10)) || 0) + 1);
  assert.strictEqual(best.ids.length, 30);
  assert.strictEqual(days.size, 10);
  assert.ok(days.get('2023-05-03') < 14 && days.get('2023-05-03') > 3, 'the busy day gets more, but not everything');
});

test('a large library is searched in a thread of its own, with the same result', async () => {
  const base = newProject();
  await scene(3).then((b) => fs.writeFileSync(path.join(base, 'a.jpg'), b));
  fs.copyFileSync(path.join(base, 'a.jpg'), path.join(base, 'b.jpg'));
  await scanDirectory(base);
  const inline = await curation.suggestions();
  assert.strictEqual(inline.groups.length, 1);
  const threaded = await curation._inThread(getDb().name);
  assert.deepStrictEqual(threaded, inline);
  await assert.rejects(curation._inThread(path.join(base, 'none.db')));
});

test('opening another library while photos are analysed stops cleanly, and each keeps its own data', async () => {
  const first = newProject();
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(first, `s${i}.jpg`), await scene(i));
  await scanDirectory(first);
  const second = newProject();
  await api('POST', '/api/projects/open', { baseDir: first });
  await api('POST', '/api/analysis/start', {});
  assert.strictEqual((await api('POST', '/api/projects/open', { baseDir: second })).status, 200);
  assert.deepStrictEqual([engine.status().running, engine.status().analysed], [false, 0]);
  await api('POST', '/api/projects/open', { baseDir: first });
  await api('POST', '/api/analysis/start', {});
  await engine.idle();
  assert.strictEqual(engine.status().analysed, 12);
});

/* ------------------------------- corrections and preferences ------------------------------- */

const vectorOf = (angle) => Buffer.from(Int8Array.from({ length: 512 }, (_, i) => (i === 0 ? Math.round(127 * Math.cos(angle)) : i === 1 ? Math.round(127 * Math.sin(angle)) : 0)).buffer);
/** Photos with measurements made up: `list` of { at (seconds), look?, ...analysis }. */
async function measured(list) {
  newProject();
  const db = getDb();
  // What it looks like: the same scene, from further aside, or something else.
  const looks = await Promise.all([[1, {}], [1, { shift: 12 }], [5, {}]].map(async ([n, o]) => (await features.analyse(await scene(n, o), 'jpg')).look));
  return list.map(({ at, sharpness = 0.6, median = 120, vector, other = 0 }) => {
    const id = add({ at: new Date(Date.UTC(2024, 4, 1, 10, 0, at)).toISOString().slice(0, 19) });
    const hash = db.prepare('SELECT content_hash FROM photos WHERE id = ?').pluck().get(id);
    db.prepare(`INSERT INTO photo_analysis (photo_id, version, content_hash, source, sharpness, detail, mean, low, median, high, white, black, look) VALUES (?, ?, ?, 'file', ?, 2, ?, 20, ?, 235, 0, 0, ?)`).run(id, features.VERSION, hash, sharpness, median, median, looks[other]);
    if (vector !== undefined) db.prepare('INSERT INTO photo_vectors VALUES (?, ?, ?, 0)').run(hash, require('../src/services/discovery/model').KEY, vectorOf(vector));
    return id;
  });
}
const groupsOf = async () => (await api('GET', '/api/suggestions')).body.groups;

test('a group that was put together wrongly comes apart and stays apart', async () => {
  const [a, b, c] = await measured([{ at: 0 }, { at: 20, sharpness: 0.7 }, { at: 40 }]);
  let [g] = await groupsOf();
  assert.deepStrictEqual([g.ids, g.best, g.kind], [[a, b, c], b, 'similar']);
  assert.match(g.grounds, /^Taken within \d+ seconds, /);
  await api('POST', '/api/suggestions/apart', { ids: [a, b, c], out: c, kind: 'similar' });
  assert.deepStrictEqual((await groupsOf()).map((x) => x.ids), [[a, b]]);
  await api('POST', '/api/suggestions/apart', { ids: [a, b], kind: 'similar' });
  assert.deepStrictEqual(await groupsOf(), []);
  await api('POST', '/api/suggestions/apart', { ids: [a, b, c], undo: true });
  assert.strictEqual((await groupsOf())[0].ids.length, 3);
  assert.strictEqual(getDb().prepare("SELECT COUNT(*) FROM photos WHERE status = 'active' AND hidden = 0").pluck().get(), 3);
});

test('what a photo shows joins shots from another angle, but not different subjects', async () => {
  const [a, b, c] = await measured([{ at: 0, vector: 0 }, { at: 60, vector: 0.15, other: 1 }, { at: 120, vector: 1.4, other: 2 }]);
  assert.deepStrictEqual((await groupsOf()).map((x) => x.ids), [[a, b]]);
  await api('POST', '/api/suggestions/mode', { mode: 'conservative' });
  assert.deepStrictEqual(await groupsOf(), [], 'likeness alone is not enough here');
  await api('POST', '/api/suggestions/mode', { mode: 'broad' });
  assert.ok((await groupsOf()).every((x) => !x.ids.includes(c)));
  assert.strictEqual((await api('POST', '/api/suggestions/mode', { mode: 'x' })).status, 400);
});

test('meant to be dark or soft: no longer a fault', async () => {
  const [dark] = await measured([{ at: 0, median: 8, sharpness: 0.05 }]);
  getDb().prepare('UPDATE photo_analysis SET high = 30, black = 0.9, mean = 8').run();
  const issues = async () => { const { issues: i } = (await api('GET', '/api/suggestions')).body; return Object.keys(i).filter((k) => i[k].ids.includes(dark)); };
  assert.ok((await issues()).includes('dark'));
  await api('POST', '/api/photos/choice', { ids: [dark], intended: 'dark,soft' });
  assert.deepStrictEqual((await issues()).filter((k) => k !== 'small'), []);
  assert.strictEqual((await api('GET', `/api/photos/${dark}/quality`)).body.intended, 'dark,soft');
  await api('POST', '/api/photos/choice', { ids: [dark], intended: null });
  assert.ok((await issues()).includes('dark'));
});

test('preferences are learned from enough choices, change little, and can be forgotten', async () => {
  const list = [];
  for (let i = 0; i < 10; i++) list.push({ at: i * 1200, median: 90 }, { at: i * 1200 + 10, median: 150 });
  const ids = await measured(list);
  const pick = (i, undo) => api('POST', undo ? '/api/suggestions/unpick' : '/api/suggestions/pick', undo ? { id: ids[i * 2 + 1] } : { best: ids[i * 2 + 1], ids: [ids[i * 2], ids[i * 2 + 1]], suggested: ids[i * 2], kind: 'similar' });
  for (let i = 0; i < 7; i++) await pick(i);
  assert.strictEqual(curation.learned(), null, 'too few to say anything');
  await pick(7);
  const t = curation.learned();
  assert.deepStrictEqual([t.choices, t.words], [8, ['brighter photos']]);
  assert.ok(Object.values(t.weights).every((w) => Math.abs(w) <= 0.5));
  assert.deepStrictEqual((await api('GET', '/api/suggestions')).body.taste.words, ['brighter photos']);
  await pick(7, true);
  assert.strictEqual(curation.learned(), null, 'a choice taken back teaches nothing');
  await pick(7);
  await api('DELETE', '/api/suggestions/taste');
  assert.strictEqual(curation.learned(), null);
  assert.strictEqual(getDb().prepare("SELECT COUNT(*) FROM photo_choices WHERE choice = 'pick'").pluck().get(), 8, 'the choices themselves stay');
});

test('judging the recommendations: only while switched on, totals only', async () => {
  const [a, b, c, d] = await measured([{ at: 0 }, { at: 10, sharpness: 0.7 }, { at: 2000 }, { at: 2010, sharpness: 0.7 }]);
  await api('POST', '/api/suggestions/pick', { best: b, ids: [a, b], suggested: b, kind: 'similar' });
  assert.strictEqual((await api('GET', '/api/evaluation')).body.events, 0);
  await api('POST', '/api/evaluation', { on: true });
  await api('POST', '/api/suggestions/pick', { best: b, ids: [a, b], suggested: b, kind: 'similar' });
  await api('POST', '/api/suggestions/pick', { best: c, ids: [c, d], suggested: d, kind: 'similar' });
  await api('POST', '/api/suggestions/apart', { ids: [a, b], kind: 'similar' });
  const r = (await api('GET', '/api/evaluation')).body;
  assert.deepStrictEqual([r.best, r.groups], [{ accepted: 1, changed: 1 }, { wrong: 1, judged: 2 }]);
  assert.ok(!/IMG_|\.jpg|photo_id/.test(JSON.stringify(r)));
  assert.strictEqual((await api('DELETE', '/api/evaluation')).body.events, 0);
});

test('photos dated only by their file are never called a burst: the date says when they were copied', async () => {
  const looks = await Promise.all([0, 0.2, 0.4].map(async (shift) => (await features.analyse(await scene(1, { shift }), 'jpg')).look));
  const rows = (source) => [1, 2, 3].map((id) => ({ id, t: 1000 * id, date_source: source, look: looks[id - 1], content_hash: `h${id}`, width: 1200, height: 800, sharpness: 0.5, vector: null }));
  const shot = curation.group(rows('exif'))[0];
  assert.strictEqual(shot.kind, 'burst');
  const copied = curation.group(rows('file'))[0];
  assert.strictEqual(copied.kind, 'similar');
  assert.match(curation.grounds(copied), /isn’t recorded/);
});
