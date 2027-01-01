'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { TMP, photo, api, add, newProject, getDb } = require('../test-support/catalog');
const { runScan } = require('../src/api/server');

const get = async (url) => (await api('GET', url)).body;
const post = async (url, body) => { const r = await api('POST', url, body); assert.strictEqual(r.status, 200, JSON.stringify(r.body)); return r.body; };
const party = (folder, day, n = 14) => Array.from({ length: n }, (_, i) => add({ at: `${day}T10:${10 + i}:00`, folder }));

test('without places, folders name events and Home still has something to show', async () => {
  newProject();
  party('Noa Birthday', '2021-05-04');
  party('Camera Roll', '2022-05-10');
  party('Camera Roll', '2023-05-12');
  const titles = (await get('/api/groups?mode=time&step=8')).groups.map((g) => g.title);
  assert.deepStrictEqual(titles, ['May 12, 2023', 'May 10, 2022', 'Noa Birthday']);
  const home = await get('/api/home?today=2024-01-20');
  assert.strictEqual(home.sections.highlights.length, 3);
  assert.deepStrictEqual([home.sections.everyYear.month, home.sections.everyYear.years.length], ['05', 3]);
  assert.strictEqual(home.sections.ideas.located, false);
  assert.ok(home.storyOffer && !home.sections.trips);
  assert.strictEqual((await get('/api/stories/ideas')).events.length, 3);
});

test('a place can be given, leaves a recorded one alone unless asked, and can be taken back', async () => {
  newProject();
  const ids = party('Paris France 2019', '2019-04-04');
  const known = add({ at: '2019-04-04T10:40:00', folder: 'Paris France 2019', cc: 'IT', city: 'Rome', lat: 41.9, lon: 12.5 });
  const all = [...ids, known];
  const [paris] = (await get('/api/places/find?q=paris')).places;
  assert.strictEqual(paris.label, 'Paris, France');
  const r = await post('/api/places/set', { ids: all, place: paris });
  assert.deepStrictEqual([r.ids.length, r.kept], [14, 1]);
  assert.strictEqual((await get('/api/search?q=Rome')).total, 1);
  assert.strictEqual((await get('/api/search?q=city:Paris')).total, 14);

  // A wrong recorded one can be corrected, brought back, and removed.
  await post('/api/places/set', { ids: [known], place: paris, replace: true });
  assert.strictEqual((await get('/api/photos/' + known)).city, 'Paris');
  await post('/api/places/recorded', { ids: [known] });
  assert.strictEqual((await get('/api/photos/' + known)).latitude, 41.9);
  const gone = await post('/api/places/remove', { ids: [known] });
  assert.strictEqual((await get('/api/photos/' + known)).latitude, null);
  await post('/api/corrections/undo', { token: gone.undo });
  assert.strictEqual((await get('/api/photos/' + known)).city, 'Rome');
  assert.strictEqual((await api('POST', '/api/corrections/undo', { token: gone.undo })).status, 400);

  await post('/api/places/recorded', { ids: all });
  assert.strictEqual((await get('/api/stats')).geotagged, 1);
  assert.strictEqual(getDb().prepare('SELECT COUNT(*) FROM photo_recorded').pluck().get(), 0);
  for (const place of [null, { latitude: 91, longitude: 2 }, { latitude: '1', longitude: 2 }, { whole: true, code: 'XX' }]) assert.strictEqual((await api('POST', '/api/places/set', { ids, place })).status, 400);
});

test('undoing a second answer brings back the first', async () => {
  newProject();
  const ids = party('Camera Roll', '2019-04-04', 3);
  const place = async (q) => (await get('/api/places/find?q=' + q)).places[0];
  await post('/api/places/set', { ids, place: await place('lisbon') });
  const second = await post('/api/places/set', { ids, place: await place('madrid'), replace: true });
  await post('/api/corrections/undo', { token: second.undo });
  assert.strictEqual((await get('/api/photos/' + ids[0])).city, 'Lisbon');
  await post('/api/places/recorded', { ids });
  assert.strictEqual((await get('/api/photos/' + ids[0])).latitude, null);
});

test('a place can be a country, or any spot on the map', async () => {
  newProject();
  const [id] = party('Camera Roll', '2019-04-04', 1);
  const [thailand, next] = (await get('/api/places/find?q=thailand')).places;
  assert.deepStrictEqual([thailand.label, thailand.whole, next.code], ['Thailand', true, 'TH']);
  await post('/api/places/set', { ids: [id], place: thailand });
  let p = await get('/api/photos/' + id);
  assert.deepStrictEqual([p.country_code, p.city], ['TH', null]);
  const near = await get('/api/places/near?lat=18.75&lon=99.02');
  assert.deepStrictEqual([near.here.code, near.cities[0].name, near.country.label], ['TH', 'Chiang Mai', 'Thailand']);
  await post('/api/places/set', { ids: [id], place: { latitude: 18.75, longitude: 99.02 }, replace: true });
  p = await get('/api/photos/' + id);
  assert.deepStrictEqual([p.latitude, p.city], [18.75, 'Chiang Mai']);
});

test('places are suggested from photos around the same time, and from the folder', async () => {
  newProject();
  const here = { cc: 'TH', city: 'Bangkok', lat: 13.75, lon: 100.5 };
  for (let i = 0; i < 5; i++) add({ at: `2016-03-08T1${i}:00:00`, ...here });
  const open = party('Camera Roll', '2016-03-08');
  const s = await post('/api/places/suggest', { ids: open });
  assert.strictEqual(s.places[0].label, 'Bangkok, Thailand');
  assert.match(s.places[0].why, /5 other photos/);
  const other = party('Paris France 2019-04', '2019-04-04');
  const t = await post('/api/places/suggest', { ids: other });
  assert.deepStrictEqual([t.places[0].label, t.when.value], ['Paris, France', '2019-04']);
  // Only offered: nothing has a place that the user didn't give.
  assert.strictEqual((await get('/api/stats')).geotagged, 5);
});

test('a date can be given to the day, month or year, and a wrong clock put right', async () => {
  newProject();
  const scans = party('Camera Roll', '2024-02-02', 5);
  getDb().prepare("UPDATE photos SET date_source = 'file'").run();
  const real = party('Camera', '2010-01-01', 4);
  const when = async (id) => { const p = await get('/api/photos/' + id); return [p.date_local, p.date_source]; };

  await post('/api/dates/set', { ids: scans, precision: 'year', value: '1994' });
  assert.deepStrictEqual(await when(scans[1]), ['1994-01-01T00:00:01', 'user-year']);
  const order = (await get('/api/layout?order=oldest')).ids;
  assert.deepStrictEqual(order.slice(0, 5), scans);
  const groups = (await post('/api/map/groups', { by: 'month' })).groups;
  assert.strictEqual(groups[0].title, '1994');
  assert.strictEqual((await get('/api/groups?mode=time&step=8')).groups.at(-1).title, '1994');
  await post('/api/dates/set', { ids: scans, precision: 'month', value: '1994-07' });
  assert.strictEqual((await post('/api/map/groups', { by: 'trip' })).groups[0].title, 'July 1994');

  // A clock that was never set: the first photo says by how much.
  await post('/api/dates/set', { ids: real, shift: Date.parse('2018-06-12T15:10:00Z') - Date.parse('2010-01-01T10:10:00Z') });
  assert.deepStrictEqual(await when(real[3]), ['2018-06-12T15:13:00', 'user']);
  await post('/api/dates/set', { ids: real, precision: 'day', value: '2018-06-13' });
  assert.deepStrictEqual(await when(real[3]), ['2018-06-13T15:13:00', 'user'], 'the time of day was right');
  await post('/api/dates/recorded', { ids: [...real, ...scans] });
  assert.deepStrictEqual([await when(real[0]), await when(scans[0])], [['2010-01-01T10:10:00', null], ['2024-02-02T10:10:00', 'file']]);

  await post('/api/dates/remove', { ids: real });
  assert.strictEqual((await post('/api/map/groups', { need: 'date' })).total, 9);
  assert.strictEqual((await post('/api/map/groups', { need: 'date' })).groups.reduce((n, g) => n + g.count, 0), 9);
  for (const body of [{ precision: 'day', value: '2018-02-30' }, { precision: 'month', value: '2018-13' }, { precision: 'year', value: '1492' }, { precision: 'day', value: '2018' }, { shift: 0 }, { shift: 9e15 }, {}]) {
    assert.strictEqual((await api('POST', '/api/dates/set', { ids: real, ...body })).status, 400, JSON.stringify(body));
  }
});

test('names go along with photos that get another date, and come back with undo', async () => {
  newProject();
  const ids = party('Camera', '2010-01-01');
  const other = party('Camera', '2010-02-01');
  const titles = async () => (await get('/api/groups?mode=time&step=8')).groups.map((g) => g.title);
  await post('/api/events/update', { photoId: ids[0], title: 'Dana’s wedding', mode: 'time', step: 8 });
  await post('/api/events/merge', { photoId: other[0], direction: 'previous', mode: 'time', step: 8 });
  const r = await post('/api/dates/set', { ids, shift: 3000 * 86400000 });
  assert.deepStrictEqual(await titles(), ['Dana’s wedding', 'Feb 1, 2010'], 'a join doesn’t reach over eight years');
  await post('/api/corrections/undo', { token: r.undo });
  assert.deepStrictEqual(await titles(), ['Dana’s wedding']);
  const both = await post('/api/dates/set', { ids: [...ids, ...other], shift: 3000 * 86400000 });
  assert.deepStrictEqual(await titles(), ['Dana’s wedding']);
  await post('/api/corrections/undo', { token: both.undo });
});

const TH = { cc: 'TH', city: 'Bangkok', lat: 13.75, lon: 100.5 };
test('the map’s groups: a country and its months, and the photos without a place beside them', async () => {
  newProject();
  const run = (day, n, where = {}) => Array.from({ length: n }, (_, i) => add({ at: `${day}T10:${10 + i}:00`, ...where }));
  run('2016-03-28', 4, TH);
  run('2016-04-02', 4, { cc: 'TH', city: 'Chiang Mai', lat: 18.8, lon: 99 });
  const open = run('2016-04-01', 5);
  run('2016-06-10', 3, { cc: 'IT', city: 'Rome', lat: 41.9, lon: 12.5 });
  run('2017-01-05', 2);
  const at = async (by, apart = true) => (await post('/api/map/groups', { by, apart })).groups.map((g) => [g.title, g.count, !!g.open]);
  assert.deepStrictEqual(await at('trip'), [['Thailand, March – April 2016', 8, false], ['Thailand, March – April 2016', 5, true], ['Rome, June 2016', 3, false], ['Jan 5, 2017', 2, true]]);
  assert.deepStrictEqual(await at('month'), [['March 2016', 4, false], ['April 2016', 4, false], ['April 2016', 5, true], ['June 2016', 3, false], ['January 2017', 2, true]]);
  assert.deepStrictEqual(await at('year'), [['2016', 11, false], ['2016', 5, true], ['2017', 2, true]]);
  assert.deepStrictEqual(await at('all'), [['All photos', 11, false], ['All photos', 7, true]]);
  assert.strictEqual((await at('day')).length, 5);
  const whole = (await post('/api/map/groups', { by: 'trip' })).groups;
  assert.deepStrictEqual(whole.map((g) => [g.count, g.noPlace.length]), [[13, 5], [3, 0], [2, 2]]);
  assert.deepStrictEqual(whole[0].noPlace, open);
  // Inside one of them, and with a name of the user's own.
  await post('/api/events/update', { photoId: whole[0].at, title: 'Honeymoon', mode: 'trip', step: 8 });
  assert.strictEqual((await post('/api/map/groups', { by: 'trip', ids: whole[0].ids })).groups[0].title, 'Honeymoon');
  await post('/api/events/split', { photoId: open[0], mode: 'trip', step: 8 });
  assert.strictEqual((await at('trip', false)).length, 4);
});

test('a few hours across a border don’t end a stay, and life at home goes by month', () => {
  const { segmentTrips } = require('../src/services/grouping');
  const row = (at, country_code) => ({ t: Date.parse(at + 'Z'), date_local: at, country_code, latitude: country_code ? 1 : null });
  const cuts = (rows, options) => [...segmentTrips(rows, options)].flatMap((b, i) => (b ? [i] : []));
  assert.deepStrictEqual(cuts([row('2016-03-01T10:00:00', 'CH'), row('2016-03-02T10:00:00', 'FR'), row('2016-03-02T15:00:00', 'FR'), row('2016-03-03T10:00:00', 'CH')]), [0]);
  assert.deepStrictEqual(cuts([row('2016-03-01T10:00:00', 'CH'), row('2016-03-02T10:00:00', 'FR'), row('2016-03-05T15:00:00', 'FR'), row('2016-03-06T10:00:00', 'CH')]), [0, 1, 3]);
  const home = [row('2016-03-30T10:00:00', 'IL'), row('2016-04-01T10:00:00', 'IL'), row('2016-04-20T10:00:00', 'IL')];
  assert.deepStrictEqual(cuts(home, { away: [0, 0, 0] }), [0, 1]);
  assert.deepStrictEqual(cuts([]), []);
  // Everyday photos without a location: one group a month, unless there are many at once.
  const days = (...list) => list.map((d) => row(`2016-${d}T10:00:00`, null));
  assert.deepStrictEqual(cuts(days('05-01', '05-08', '05-20', '06-02', '06-20')), [0, 3]);
  assert.deepStrictEqual(cuts(days('05-01', '05-08', '05-20', '05-20', '05-20', '05-20', '05-20', '05-28')), [0, 2, 7]);
});

test('what the user said survives when the file is read again, and so does what the file says', async () => {
  const dir = path.join(TMP, 'Placed');
  const file = path.join(dir, 'a.jpg');
  await photo(file);
  await api('POST', '/api/projects/link', { baseDir: dir, name: 'Placed' });
  await runScan(dir);
  const { ids } = await get('/api/layout');
  const before = await get('/api/photos/' + ids[0]);
  await post('/api/places/set', { ids, place: (await get('/api/places/find?q=lisbon')).places[0] });
  await post('/api/dates/set', { ids, precision: 'month', value: '2001-09' });
  const later = new Date(Date.now() + 60000);
  require('fs').utimesSync(file, later, later);
  await runScan(dir);
  const now = await get('/api/photos/' + ids[0]);
  assert.deepStrictEqual([now.city, now.date_local.slice(0, 7), now.date_source], ['Lisbon', '2001-09', 'user-month']);
  await post('/api/dates/recorded', { ids });
  await post('/api/places/recorded', { ids });
  const back = await get('/api/photos/' + ids[0]);
  assert.deepStrictEqual([back.latitude, back.date_source], [null, before.date_source]);
});

test('a place given in 0.2.0-rc.5 can be taken back too', () => {
  const Database = require('better-sqlite3');
  const { MIGRATIONS } = require('../src/db/migrations');
  const db = new Database(':memory:');
  for (const m of MIGRATIONS.filter((x) => x.version <= 7)) m.up(db);
  db.exec("INSERT INTO directories (id, path, status) VALUES (1, 'x', 'idle'); INSERT INTO photos (id, directory_id, file_path, file_name, folder_name, file_size, mtime, date_taken, latitude, longitude, city, placed) VALUES (1, 1, 'a', 'a', 'f', 1, 1, '2020-01-01T00:00:00.000Z', 1, 2, 'Here', 1)");
  MIGRATIONS.find((x) => x.version === 8).up(db);
  const r = db.prepare('SELECT latitude, date_taken FROM photo_recorded WHERE photo_id = 1').get();
  assert.deepStrictEqual(r, { latitude: null, date_taken: '2020-01-01T00:00:00.000Z' });
});

test('two rows for one photo become one that keeps the user\'s place and date, and what the file says', async () => {
  newProject();
  const { mergePhotos } = require('../src/db/relocate');
  const [a, b] = [1, 2].map(() => add({ at: '2019-04-04T10:40:00', folder: 'Camera Roll', cc: 'IT', city: 'Rome', lat: 41.9, lon: 12.5 }));
  const [paris] = (await get('/api/places/find?q=paris')).places;
  await post('/api/places/set', { ids: [a], place: paris, replace: true });
  await post('/api/dates/set', { ids: [b], precision: 'year', value: '1974' });
  const db = getDb();
  const kept = db.transaction(() => mergePhotos(db, a, b, b))();
  assert.strictEqual(kept, Math.min(a, b));
  const now = () => db.prepare('SELECT city, latitude, substr(date_local, 1, 4) AS year, placed, dated FROM photos WHERE id = ?').get(kept);
  const said = now();
  assert.deepStrictEqual([said.city, said.year, said.placed, said.dated], ['Paris', '1974', 1, 1]);
  await post('/api/places/recorded', { ids: [kept] });
  await post('/api/dates/recorded', { ids: [kept] });
  assert.deepStrictEqual(now(), { city: 'Rome', latitude: 41.9, year: '2019', placed: 0, dated: 0 });
  assert.strictEqual(db.prepare('SELECT COUNT(*) FROM photo_recorded').pluck().get(), 0);
});
