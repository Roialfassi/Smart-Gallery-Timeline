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
  // A short holiday inside years of photos that don't know their place.
  const years = Array.from({ length: 100 }, (_, i) => ({ date_local: `${2005 + (i % 18)}-03-04T10:00:00`, city: null, country_code: null }));
  assert.ok(stories.titles([...years, ...rows([3, 4, 5, 6, 7])]).every((t) => !/Rome|Italy/.test(t)));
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

/* ------------------------- whole libraries, locked scenes, drafts, looks ------------------------- */

/** Twelve years of everyday photos at home with a trip each year: far more than one story can show. */
function years(n = 24000) {
  newProject();
  const db = getDb();
  add({ at: '2010-01-01T10:00:00' });
  const put = db.prepare(`INSERT INTO photos (directory_id, file_path, file_name, folder_name, file_size, mtime, content_hash, format, date_taken, date_local, country_code, city, latitude, longitude, favorite, status, width, height)
    VALUES (1, @f, @f, 'x', 1, 1, @f, 'jpg', @t || '.000Z', @t, @cc, @city, @lat, @lon, 0, 'active', 300, 200)`);
  const away = [['Rome', 'IT', 41.9, 12.5], ['Oslo', 'NO', 59.9, 10.7], ['Kyoto', 'JP', 35, 135.8], ['Lima', 'PE', -12, -77], ['Cairo', 'EG', 30, 31.2], ['Sydney', 'AU', -33.9, 151.2]];
  db.transaction(() => {
    db.prepare('DELETE FROM photos').run();
    for (let i = 0; i < n; i++) {
      const year = 2012 + Math.floor((i * 12) / n);
      // The last year has as many photos on its trip as others have altogether.
      const day = (i * 7) % 365;
      const trip = day > 200 && day < 212;
      const [city, cc, lat, lon] = trip ? away[(year - 2012) % 6] : ['Berlin', 'DE', 52.5, 13.4];
      put.run({ f: `y${i}`, t: new Date(Date.UTC(year, 0, 1 + day, 8 + (i % 12), i % 60, 0)).toISOString().slice(0, 19), cc, city, lat, lon });
    }
  })();
  return db.prepare('SELECT id FROM photos ORDER BY date_taken, id').pluck().all();
}

test('a story from a whole library: every year and many places, and nothing is cut off', async () => {
  const ids = years();
  const loved = [ids[40], ids[12000], ids[23990]];
  getDb().prepare('UPDATE photos SET favorite = 1 WHERE id IN (?, ?, ?)').run(...loved);
  getDb().prepare("INSERT INTO photo_choices (photo_id, choice, protected) VALUES (?, 'pick', 0)").run(ids[7000]);
  let longest = 0;
  let last = performance.now();
  const beat = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 5);
  const made = (await api('POST', '/api/stories', { ids, length: 180 })).body;
  clearInterval(beat);
  assert.ok(longest < 700, `the server was held up for ${Math.round(longest)} ms`);
  assert.strictEqual(made.of, 24000);
  const chosen = photosOf(made.doc);
  const rows = getDb().prepare(`SELECT substr(date_local, 1, 4) AS year, city FROM photos WHERE id IN (${chosen.join(',')})`).all();
  assert.strictEqual(new Set(rows.map((r) => r.year)).size, 12, 'every year');
  assert.ok(new Set(rows.map((r) => r.city)).size >= 5, `${new Set(rows.map((r) => r.city)).size} places`);
  for (const id of [...loved, ids[7000]]) assert.ok(chosen.includes(id));
  assert.ok(Math.abs(seconds(made.doc) - 180) < 12, `${seconds(made.doc)} s`);
  assert.ok(made.doc.scenes.filter((s) => s.type === 'chapter').length >= 6);
  // Working on it doesn't go through all of them again.
  const t = performance.now();
  await api('PUT', `/api/stories/${made.id}`, { doc: { ...made.doc, edited: true } });
  assert.ok(performance.now() - t < 500, `${Math.round(performance.now() - t)} ms to save`);
  assert.strictEqual(stories.sourceOf(made.id).length, 24000);
  assert.ok((await api('GET', `/api/stories/${made.id}/alternatives?photo=${chosen[3]}`)).body.ids.length === 24);
});

test('locked scenes stay exactly as they are when the rest is chosen again', async () => {
  const ids = journey();
  const made = (await api('POST', '/api/stories', { ids, length: 60 })).body;
  const scenes = made.doc.scenes;
  const at = scenes.findIndex((s) => s.type === 'photo');
  Object.assign(scenes[at], { locked: true, note: 'Mine', seconds: 4.4, photo: ids[3], enter: 'cut' });
  Object.assign(scenes[0], { locked: true, heading: 'My words' });
  await api('PUT', `/api/stories/${made.id}`, { doc: { ...made.doc, scenes, edited: true } });
  for (const length of [30, 90, 60]) {
    const now = (await api('POST', `/api/stories/${made.id}/rebuild`, { length })).body;
    const mine = now.doc.scenes.filter((s) => s.locked);
    assert.deepStrictEqual(mine.map((s) => [s.type, s.heading || s.note, s.seconds, s.photo, s.enter]), [['title', 'My words', 2.5, scenes[0].photo, undefined], ['photo', 'Mine', 4.4, ids[3], 'cut']]);
    assert.ok(Math.abs(seconds(now.doc) - length) <= length * 0.1, `${seconds(now.doc)} for ${length}`);
    assert.strictEqual(new Set(photosOf(now.doc)).size, photosOf(now.doc).length);
  }
});

test('other drafts can be made, compared, used and restored', async () => {
  const ids = journey();
  getDb().prepare('UPDATE photos SET favorite = 1 WHERE id = ?').run(ids[100]);
  const made = (await api('POST', '/api/stories', { ids, length: 60 })).body;
  const url = `/api/stories/${made.id}/drafts`;
  for (const kind of ['other', 'calm', 'lively']) assert.strictEqual((await api('POST', url, { kind })).status, 200);
  assert.strictEqual((await api('POST', url, { kind: 'x' })).status, 400);
  const { drafts } = (await api('GET', url)).body;
  const by = Object.fromEntries(drafts.map((d) => [d.kind, d]));
  assert.ok(by.other.same <= photosOf(made.doc).length / 3, 'mostly other photos');
  assert.ok(by.other.photos.includes(ids[100]), 'but not without the favorite');
  assert.ok(by.calm.photos.length < photosOf(made.doc).length && by.lively.photos.length > photosOf(made.doc).length);
  const used = (await api('POST', `${url}/${by.other.id}/use`)).body;
  assert.deepStrictEqual(photosOf(used.doc), by.other.photos);
  const kept = (await api('GET', url)).body.drafts.find((d) => d.kind === 'kept');
  assert.deepStrictEqual(kept.photos, photosOf(made.doc));
  assert.deepStrictEqual(photosOf((await api('POST', `${url}/${kept.id}/use`)).body.doc), photosOf(made.doc), 'and back');
  await api('DELETE', `${url}/${by.calm.id}`);
  assert.ok(!(await api('GET', url)).body.drafts.some((d) => d.id === by.calm.id));
  assert.strictEqual((await api('POST', `${url}/${by.calm.id}/use`)).status, 404);
});

test('a story from before version 5 opens and keeps its photos', async () => {
  const ids = journey();
  const { doc, title } = stories.draft(ids, { length: 60 });
  delete doc.options.theme;
  const now = new Date().toISOString();
  const id = Number(getDb().prepare('INSERT INTO stories (title, created_at, updated_at, doc) VALUES (?, ?, ?, ?)').run(title, now, now, JSON.stringify({ ...doc, source: ids })).lastInsertRowid);
  const s = (await api('GET', `/api/stories/${id}`)).body;
  assert.deepStrictEqual([s.of, s.hasRoute, s.doc.options.theme, s.doc.source], [360, true, 'classic', undefined]);
  await api('PUT', `/api/stories/${id}`, { doc: s.doc });
  assert.strictEqual(stories.sourceOf(id).length, 360);
  assert.strictEqual((await api('POST', `/api/stories/${id}/rebuild`, {})).body.of, 360);
});

test('every look draws every kind of scene in every shape; scenes can come in their own way', async () => {
  const { ids } = await filmed();
  const made = stories.create(ids, { length: 60 });
  for (const theme of Object.keys(stories.THEMES)) {
    const aspect = { classic: '16:9', cinematic: '16:9', journal: '9:16', minimal: '1:1', documentary: '9:16', family: '16:9' }[theme];
    stories.update(made.id, { doc: { ...made.doc, options: { ...made.doc.options, theme, aspect, transition: undefined } } });
    for (const type of ['title', 'map', 'photo', 'closing']) assert.strictEqual((await renderStoryStill({ storyId: made.id, sceneId: made.doc.scenes.find((s) => s.type === type).id })).readUInt16BE(0), 0xffd8, `${theme} ${type}`);
  }
  assert.strictEqual(stories.get(made.id).doc.options.transition, 'crossfade');
  const doc = short(made.doc);
  ['slide', 'cut', 'dip', 'crossfade'].forEach((enter, i) => { doc.scenes[i + 2].enter = enter; });
  stories.update(made.id, { doc: { ...doc, options: { ...doc.options, theme: 'journal', preset: 'small' } } });
  const film = await exportStory({ storyId: made.id });
  assert.strictEqual(film.frames, doc.scenes.length * 18);
  assert.ok(stories.estimate(made.id).makingSeconds > 0);
});

test('music: volume and fades are heard', () => {
  const { musicArgs } = require('../src/services/video/ffmpeg');
  const af = (o) => { const a = musicArgs({ video: 'v', music: 'm', duration: 20, loop: false, out: 'o', ...o }); return a[a.indexOf('-af') + 1]; };
  assert.strictEqual(af({}), 'apad,atrim=0:20.000,afade=t=out:st=18.000:d=2.000', 'as before unless something is chosen');
  assert.strictEqual(af({ volume: 50, fadeIn: 3, fadeOut: 0 }), 'apad,atrim=0:20.000,volume=0.50,afade=t=in:st=0:d=3.000');
  assert.match(af({ volume: 150 }), /volume=1\.50,alimiter/);
});

test('a story opens with a lively photo that fills the frame, unless the user marked another', () => {
  const p = (id, o) => ({ id, width: 1200, height: 800, sharpness: 0.6, white: 0, black: 0, low: 20, median: 120, high: 230, look: Buffer.alloc(1), favorite: 0, choice: null, ...o });
  const [good, dull, tall] = [p(1), p(2, { sharpness: 0.9, low: 20, median: 40, high: 90 }), p(3, { width: 800, height: 1200, sharpness: 0.7 })];
  assert.strictEqual(stories.opener([dull, tall, good]).id, 1);
  assert.strictEqual(stories.opener([dull, tall, good], '9:16').id, 3);
  assert.strictEqual(stories.opener([{ ...dull, favorite: 1 }, tall, good]).id, 2);
});
