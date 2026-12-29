'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { api, add, newProject, getDb } = require('../test-support/catalog');
const { scene } = require('../test-support/scenes');
const { photo, TMP } = require('../test-support/library');
const { scanDirectory } = require('../src/services/scanner');
const stories = require('../src/services/stories');
const curation = require('../src/services/analysis/curation');
const { exportStory, renderStoryStill, estimateExport, _internals } = require('../src/services/exportvideo');

const two = (n) => String(n).padStart(2, '0');
const PLACES = [['Lisbon', 'PT', 38.72, -9.14], ['Porto', 'PT', 41.15, -8.61], ['Madrid', 'ES', 40.42, -3.7]];
/** `perDay` photos on each of nine days, three days in each place. */
function journey(perDay = 40) {
  newProject();
  const ids = [];
  for (let d = 0; d < 9; d++) {
    const [city, cc, lat, lon] = PLACES[Math.floor(d / 3)];
    for (let i = 0; i < perDay; i++) ids.push(add({ at: `2024-05-${two(3 + d)}T${two(8 + Math.floor((i * 12) / perDay))}:${two((i * 7) % 60)}:00`, city, cc, lat: lat + (i % 9) * 0.004, lon: lon + (i % 7) * 0.004 }));
  }
  return ids;
}
const seconds = (doc) => doc.scenes.reduce((n, s) => n + s.seconds, 0);
const photosOf = (doc) => doc.scenes.filter((s) => s.type === 'photo').map((s) => s.photo);

test('a story has a title, the route, a chapter for each place, and photos in time order', () => {
  const { doc, title, titles } = stories.draft(journey(), { length: 60 });
  assert.strictEqual(title, '9 days in Portugal & Spain');
  assert.ok(titles.includes('Lisbon, Porto & Madrid'));
  assert.deepStrictEqual(doc.scenes.filter((s) => s.type !== 'photo').map((s) => [s.type, s.heading]),
    [['title', title], ['map', undefined], ['chapter', 'Lisbon'], ['chapter', 'Porto'], ['chapter', 'Madrid'], ['closing', title]]);
  assert.strictEqual(doc.scenes[0].sub, '3 – 11 May 2024');
  const ids = photosOf(doc);
  assert.deepStrictEqual(ids, [...ids].sort((a, b) => a - b));
  assert.strictEqual(new Set(ids).size, ids.length, 'no photo twice');
  const days = new Set(getDb().prepare('SELECT substr(date_local, 1, 10) FROM photos WHERE id IN (SELECT value FROM json_each(?))').pluck().all(JSON.stringify(ids)));
  assert.ok(days.size >= 8, `${days.size} of 9 days`);
});

test('every length comes out about as long as asked; few photos make a short story', () => {
  const ids = journey();
  for (const length of [30, 60, 90, 180]) {
    const { doc } = stories.draft(ids, { length });
    assert.ok(Math.abs(seconds(doc) - length) <= length * 0.08, `${seconds(doc)} for ${length}`);
  }
  const small = stories.draft(ids.slice(0, 3), { length: 180 }).doc;
  assert.strictEqual(photosOf(small).length, 3);
  assert.ok(seconds(small) < 30);
  assert.strictEqual(photosOf(stories.draft([ids[0]], { length: 30 }).doc).length, 1);
});

test('two thousand photos become a useful draft at once', () => {
  const ids = journey(223);
  const t = performance.now();
  const { doc } = stories.draft(ids, { length: 60 });
  assert.ok(performance.now() - t < 2000);
  assert.ok(photosOf(doc).length >= 12 && photosOf(doc).length <= 25);
});

test('favorites are in, whatever else is chosen; without places days make the chapters', () => {
  const ids = journey();
  getDb().prepare('UPDATE photos SET favorite = 1 WHERE id = ?').run(ids[205]);
  assert.ok(photosOf(stories.draft(ids, { length: 30 }).doc).includes(ids[205]));
  getDb().prepare('UPDATE photos SET city = NULL, country_code = NULL, latitude = NULL, longitude = NULL').run();
  const { doc, title } = stories.draft(ids, { length: 60 });
  assert.strictEqual(title, 'May 2024');
  assert.ok(!doc.scenes.some((s) => s.type === 'map'));
  assert.match(doc.scenes.find((s) => s.type === 'chapter').heading, /May 2024$/);
});

test('titles fit the trip', () => {
  const rows = (days, city = 'Rome') => days.map((d) => ({ date_local: `2024-06-${two(d)}T10:00:00`, city, country_code: 'IT' }));
  assert.strictEqual(stories.titles(rows([5]))[0], 'A day in Rome');
  assert.strictEqual(stories.titles(rows([7, 8, 9]))[0], 'A weekend in Rome');
  assert.strictEqual(stories.titles(rows([3, 9]))[0], 'A week in Rome');
  assert.strictEqual(stories.titles(rows([3, 4]), 'Honeymoon')[0], 'Honeymoon');
});

test('stories are saved, edited, rebuilt and deleted through the API', async () => {
  const ids = journey();
  assert.strictEqual((await api('POST', '/api/stories', { ids: [] })).status, 400);
  const made = (await api('POST', '/api/stories', { ids, length: 60, title: 'Spring' })).body;
  assert.deepStrictEqual([made.title, made.of, made.hasRoute, made.doc.edited], ['Spring', 360, true, false]);
  const { doc } = made;
  const kept = doc.scenes.filter((s) => s.type !== 'chapter');
  kept[3].note = 'By the river';
  const saved = (await api('PUT', `/api/stories/${made.id}`, { title: 'Summer', doc: { ...doc, scenes: kept, edited: true, options: { ...doc.options, aspect: '9:16', transition: 'dip' } } })).body;
  assert.deepStrictEqual([saved.title, saved.doc.scenes.length, saved.doc.scenes[3].note, saved.doc.options.aspect, saved.doc.options.transition, saved.of], ['Summer', kept.length, 'By the river', '9:16', 'dip', 360]);
  const again = (await api('POST', `/api/stories/${made.id}/rebuild`, { length: 30 })).body;
  assert.deepStrictEqual([again.title, again.doc.options.length, again.doc.options.aspect, again.doc.edited], ['Summer', 30, '9:16', false]);
  assert.strictEqual((await api('GET', '/api/stories')).body.stories.length, 1);
  const photo0 = photosOf(again.doc)[0];
  const others = (await api('GET', `/api/stories/${made.id}/alternatives?photo=${photo0}`)).body.ids;
  assert.ok(others.length > 5 && !others.some((id) => photosOf(again.doc).includes(id)));
  for (const bad of [{ scenes: [] }, { scenes: [{ type: 'x' }] }, { scenes: [{ type: 'photo' }] }, { scenes: [{ type: 'title' }], options: { aspect: '3:1' } }]) {
    assert.strictEqual((await api('PUT', `/api/stories/${made.id}`, { doc: bad })).status, 400);
  }
  assert.strictEqual((await api('GET', `/api/stories/${made.id}/music`)).status, 404);
  assert.strictEqual((await api('DELETE', `/api/stories/${made.id}`)).status, 200);
  assert.strictEqual((await api('GET', `/api/stories/${made.id}`)).status, 404);
  assert.strictEqual(getDb().prepare('SELECT COUNT(*) FROM photos').pluck().get(), 360, 'photos stay');
});

test('music for the preview: sound files only', async () => {
  const ids = journey(4);
  const { id, doc } = stories.create(ids, { length: 30 });
  const secret = path.join(TMP, 'secret.txt');
  fs.writeFileSync(secret, 'x');
  stories.update(id, { doc: { ...doc, options: { ...doc.options, musicPath: secret } } });
  assert.strictEqual((await api('GET', `/api/stories/${id}/music`)).status, 404);
});

/** A small library of real files, for making videos. */
async function filmed() {
  const base = newProject();
  for (let i = 0; i < 6; i++) await photo(path.join(base, 'Trip', `p${i}.jpg`), { width: i % 2 ? 300 : 200, height: i % 2 ? 200 : 300 });
  await scanDirectory(base);
  const ids = getDb().prepare('SELECT id FROM photos ORDER BY id').pluck().all();
  ids.forEach((id, i) => { const [city, cc, lat, lon] = PLACES[Math.floor(i / 2)]; getDb().prepare('UPDATE photos SET city = ?, country_code = ?, latitude = ?, longitude = ?, date_taken = ?, date_local = ? WHERE id = ?').run(city, cc, lat, lon, `2024-05-0${i + 1}T10:00:00.000Z`, `2024-05-0${i + 1}T10:00:00`, id); });
  return { base, ids };
}
const short = (doc) => ({ ...doc, options: { ...doc.options, quality: '720p' }, scenes: doc.scenes.map((s) => ({ ...s, seconds: 0.6 })) });

test('the video has exactly the planned length; lost and unreadable photos are left out and reported', async () => {
  const { base, ids } = await filmed();
  const made = stories.create(ids, { length: 60 });
  const doc = short(made.doc);
  stories.update(made.id, { doc });
  const events = [];
  const whole = await exportStory({ storyId: made.id, onProgress: (e) => events.push(e) });
  assert.strictEqual(whole.frames, doc.scenes.length * 18);
  assert.deepStrictEqual([whole.photos, whole.skipped.length, whole.width, whole.height], [6, 0, 1280, 720]);
  assert.ok(fs.statSync(whole.path).size > 10000);
  assert.ok(events.every((e, i) => !i || e.percent >= events[i - 1].percent) && events.at(-1).processed === 6);
  fs.writeFileSync(path.join(base, 'Trip', 'p1.jpg'), 'broken');
  getDb().prepare("UPDATE photos SET status = 'missing' WHERE id = ?").run(ids[3]);
  const part = await exportStory({ storyId: made.id });
  assert.deepStrictEqual([part.photos, part.skipped.map((s) => s.reason).sort()], [4, ['missing', 'undecodable']]);
  assert.strictEqual(part.frames, (doc.scenes.length - 2) * 18);
});

test('cancelling leaves nothing behind, and a new attempt works', async () => {
  const { ids } = await filmed();
  const { id, doc } = stories.create(ids, { length: 60 });
  stories.update(id, { doc: short(doc) });
  const c = new AbortController();
  await assert.rejects(exportStory({ storyId: id, signal: c.signal, onProgress: () => c.abort() }), { errorCode: 'CANCELLED' });
  assert.strictEqual(_internals.active.size, 0);
  const dir = path.join(require('../src/runtime-paths').paths().cacheDir, 'exports');
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.ok((await exportStory({ storyId: id })).frames > 0);
});

test('stills are drawn for every kind of scene and every shape', async () => {
  const { ids } = await filmed();
  const { id, doc } = stories.create(ids, { length: 60 });
  for (const aspect of ['16:9', '1:1', '9:16']) {
    stories.update(id, { doc: { ...doc, options: { ...doc.options, aspect } } });
    for (const type of ['title', 'map', 'photo', 'closing']) {
      const jpeg = await renderStoryStill({ storyId: id, sceneId: doc.scenes.find((s) => s.type === type).id });
      assert.strictEqual(jpeg.readUInt16BE(0), 0xffd8);
    }
  }
  await assert.rejects(renderStoryStill({ storyId: id, sceneId: 'nope' }), { errorCode: 'PATH_NOT_FOUND' });
  assert.ok(estimateExport({ photoIds: ids }).photos === 6, 'plain videos are unaffected');
  assert.ok(await scene(1));
  assert.ok(curation.usual(2000) > 40);
});

test('a portrait video in full HD with music: sound as long as the picture', async () => {
  const { ids } = await filmed();
  const { id, doc } = stories.create(ids.slice(0, 2), { length: 30 });
  const rate = 8000;
  const wav = Buffer.alloc(44 + rate * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + rate * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(rate * 2, 40);
  for (let i = 0; i < rate; i++) wav.writeInt16LE(Math.round(8000 * Math.sin(i / 3)), 44 + i * 2);
  const music = path.join(TMP, 'tune.wav'); // one second, so it has to repeat
  fs.writeFileSync(music, wav);
  const cut = short(doc);
  stories.update(id, { doc: { ...cut, options: { ...cut.options, aspect: '9:16', quality: '1080p', musicPath: music } } });
  assert.strictEqual((await api('GET', `/api/stories/${id}/music`)).status, 200);
  const made = await exportStory({ storyId: id });
  assert.deepStrictEqual([made.width, made.height], [1080, 1920]);
  const info = spawnSync(require('ffmpeg-static'), ['-i', made.path, '-map', '0:a', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  assert.match(info, /Audio: aac/);
  const [, , , s] = /Duration: (\d+):(\d+):([\d.]+)/.exec(info).map(Number);
  assert.ok(Math.abs(s - made.frames / 30) < 0.15, `${s} s`);
  assert.ok(Number(/.*time=\d+:\d+:([\d.]+)/s.exec(info)[1]) > s - 0.2, 'the music repeats to the end');
});

test('Home offers a first story from the latest trip, until there is one or it is turned down', async () => {
  journey(12);
  for (let m = 1; m <= 12; m++) for (let i = 0; i < 15; i++) add({ at: `2023-${two(m)}-${two(i + 5)}T18:00:00`, city: 'Berlin', cc: 'DE', lat: 52.5, lon: 13.4 }); // home
  const offer = async () => (await api('GET', '/api/home?today=2025-02-01')).body.storyOffer;
  assert.strictEqual((await offer()).photoCount, 108);
  await api('POST', '/api/memories/hide', { kind: 'section', key: 'storyOffer' });
  assert.strictEqual(await offer(), undefined);
  await api('POST', '/api/memories/unhide', { kind: 'section', key: 'storyOffer' });
  stories.create(getDb().prepare('SELECT id FROM photos').pluck().all(), { length: 30 });
  assert.strictEqual(await offer(), undefined);
});
