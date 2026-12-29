'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { api, add, newProject, getDb } = require('../test-support/catalog');

const TRIP = { mode: 'time', step: 8 };
const layout = async (extra = '', step = 8) => (await api('GET', `/api/layout?order=oldest&mode=time&step=${step}${extra}`)).body;
const shape = (l) => l.groups.map((g) => `${g.title}:${g.photoCount}`);
const edit = (what, body) => api('POST', `/api/events/${what}`, { ...TRIP, ...body });

/** Three trips a month apart, four photos each on consecutive days. */
function threeTrips() {
  newProject();
  return [1, 2, 3].map((m) => [1, 2, 3, 4].map((d) => add({ at: `2023-0${m}-0${d}T12:00:00` })));
}

test('a name and a cover stick to an event', async () => {
  const [, feb] = threeTrips();
  assert.strictEqual((await edit('update', { photoId: feb[2], title: '  Ski week ', coverPhotoId: feb[3] })).status, 200);
  let l = await layout();
  assert.deepStrictEqual(l.groups.map((g) => g.title), ['Jan 1–4, 2023', 'Ski week', 'Mar 1–4, 2023']);
  assert.strictEqual(l.groups[1].coverPhotoId, feb[3]);

  // A photo that turns up at the start, the first photo vanishing, and one hidden: still the same event.
  add({ at: '2023-01-31T20:00:00' });
  getDb().prepare("UPDATE photos SET status = 'missing' WHERE id = ?").run(feb[0]);
  await api('POST', '/api/photos/hide', { ids: [feb[1]], hidden: true });
  l = await layout();
  assert.strictEqual(l.groups[1].title, 'Ski week');
  assert.strictEqual(l.groups[1].photoCount, 3);

  assert.ok(!(await layout('', 0)).groups.some((g) => g.title === 'Ski week'), 'not on the single days inside it');
  assert.ok(!(await layout('', 16)).groups.some((g) => g.title === 'Ski week'), 'nor on the month');
  await edit('update', { photoId: feb[2], title: '' });
  assert.notStrictEqual((await layout()).groups[1].title, 'Ski week');
  assert.strictEqual((await edit('update', { photoId: feb[2], coverPhotoId: 1 })).status, 400);
});

test('splits and merges hold at the zoom levels where they make sense', async () => {
  const [jan, feb] = threeTrips();
  await edit('update', { photoId: jan[0], title: 'Winter' });
  assert.strictEqual((await edit('split', { photoId: jan[2] })).status, 200);
  assert.deepStrictEqual((await layout()).groups.map((g) => g.photoCount), [2, 2, 4, 4]);
  assert.strictEqual((await layout()).groups[0].title, 'Winter', 'the first half keeps the name');
  assert.strictEqual((await layout('', 16)).groups.length, 3, 'months are unaffected');

  await edit('merge', { photoId: feb[1], direction: 'previous' });
  assert.deepStrictEqual((await layout()).groups.map((g) => g.photoCount), [2, 6, 4]);
  assert.strictEqual((await layout('', 0)).groups.length, 12, 'single days stay apart');
  await edit('merge', { photoId: jan[0], direction: 'next' });
  assert.deepStrictEqual(shape(await layout()).slice(0, 1), ['Winter:8'], 'joining undoes the split');

  // A photo found later in the gap joins too, instead of cutting the event again.
  add({ at: '2023-01-20T12:00:00' });
  assert.deepStrictEqual((await layout()).groups.map((g) => g.photoCount), [9, 4]);

  await edit('reset', { photoId: jan[0] });
  assert.deepStrictEqual((await layout()).groups.map((g) => g.photoCount), [4, 1, 4, 4]);
  assert.strictEqual((await edit('merge', { photoId: jan[0], direction: 'previous' })).status, 400);
  assert.strictEqual((await edit('split', { photoId: jan[0] })).status, 400);
  assert.strictEqual((await api('POST', '/api/events/split', { photoId: jan[2], mode: 'time', step: 20 })).status, 400);
});

test('a filter shows part of an event without changing what it is', async () => {
  const [jan] = threeTrips();
  await edit('update', { photoId: jan[0], title: 'Winter' });
  await api('POST', '/api/photos/favorite', { ids: [jan[3]], favorite: true });
  const l = await layout('&favorite=1');
  assert.deepStrictEqual([l.groups.length, l.groups[0].title, l.groups[0].photoCount, l.groups[0].totalCount, l.ids], [1, 'Winter', 1, 4, [jan[3]]]);
  assert.strictEqual(l.groups[0].coverPhotoId, jan[3], 'never a cover that is filtered out');
  assert.strictEqual(l.groups[0].id, (await layout()).groups[0].id);
  const one = await layout(`&group=${l.groups[0].id}`);
  assert.deepStrictEqual(one.ids, jan);
});

test('everyday photos without pauses still fall into months and years', async () => {
  newProject();
  for (let m = 1; m <= 12; m++) for (let d = 1; d <= 28; d++) add({ at: `2023-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T12:00:00` });
  add({ at: '2024-01-01T12:00:00' });
  assert.strictEqual((await layout()).groups.length, 13);
  const months = await layout('', 16);
  assert.deepStrictEqual(months.groups.slice(0, 2).map((g) => g.title), ['January 2023', 'February 2023']);
  assert.deepStrictEqual((await layout('', 24)).groups.map((g) => `${g.title}:${g.photoCount}`), ['2023:336', '2024:1']);
});

test('newest first is the exact reverse, with days to match', async () => {
  const trips = threeTrips();
  const newest = (await api('GET', '/api/layout?mode=time&step=8')).body;
  assert.deepStrictEqual(newest.ids, trips.flat().reverse());
  assert.deepStrictEqual(newest.groups[0].days[0], ['2023-03-04', 1]);
  assert.strictEqual(newest.shapes.length, newest.ids.length);
});

test('albums keep the order photos were added in', async () => {
  const [jan, feb] = threeTrips();
  const { body: { album } } = await api('POST', '/api/albums', { name: 'Mix', ids: [feb[3], jan[0]] });
  assert.strictEqual((await api('POST', `/api/albums/${album.id}/photos`, { ids: [jan[0], jan[2], feb[1]] })).body.added, 2);
  const open = async () => (await api('GET', `/api/albums/${album.id}`)).body;
  assert.deepStrictEqual((await open()).ids, [feb[3], jan[0], jan[2], feb[1]]);
  await api('POST', `/api/albums/${album.id}/order`, { ids: [feb[1], jan[2]] });
  assert.deepStrictEqual((await open()).ids, [feb[1], jan[2], feb[3], jan[0]]);
  await api('PATCH', `/api/albums/${album.id}`, { name: 'Better mix', coverPhotoId: jan[2] });
  await api('POST', `/api/albums/${album.id}/remove`, { ids: [feb[1]] });
  const { album: info } = await open();
  assert.deepStrictEqual([info.name, info.count, info.coverPhotoId], ['Better mix', 3, jan[2]]);
  assert.strictEqual((await api('POST', '/api/albums', { name: ' ' })).status, 400);
  await api('DELETE', `/api/albums/${album.id}`);
  assert.strictEqual((await api('GET', `/api/albums/${album.id}`)).status, 404);
  assert.strictEqual(getDb().prepare("SELECT COUNT(*) FROM photos WHERE status = 'active'").pluck().get(), 12, 'photos stay');
});

test('selections: details come in the order asked for, and bad ones are refused', async () => {
  const [jan] = threeTrips();
  const { body } = await api('POST', '/api/photos/batch', { ids: [jan[2], 99999, jan[0]] });
  assert.deepStrictEqual(body.photos.map((x) => x.id), [jan[2], jan[0]]);
  for (const ids of [undefined, 'x', [], [1.5], [-1], ['1']]) assert.strictEqual((await api('POST', '/api/photos/favorite', { ids, favorite: true })).status, 400);

  await api('POST', '/api/photos/tags', { ids: jan, add: ['snow, fun'] });
  await api('POST', '/api/photos/tags', { ids: [jan[0]], remove: ['fun'] });
  assert.deepStrictEqual((await api('POST', '/api/photos/tags/common', { ids: jan })).body.tags, [{ name: 'snow', count: 4 }, { name: 'fun', count: 3 }]);
});
