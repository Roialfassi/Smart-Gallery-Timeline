'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { api, add, newProject } = require('../test-support/catalog');

const home = async (today = '2024-07-10') => (await api('GET', `/api/home?today=${today}`)).body;

test('an empty library has an empty Home, not an error', async () => {
  newProject();
  assert.deepStrictEqual(await home(), { today: '2024-07-10', total: 0, sections: {}, hidden: [] });
});

test('Home finds this day in other years, trips, places and a year in review', async () => {
  newProject();
  const july = [2020, 2022].map((y) => add({ at: `${y}-07-10T10:00:00` }));
  add({ at: '2024-07-10T10:00:00' });
  const rome = [1, 2, 3].flatMap((d) => [9, 12, 15].map((h) => add({
    at: `2023-05-0${d}T${String(h).padStart(2, '0')}:00:00`, folder: 'Rome Holiday', cc: 'IT', city: 'Rome', lat: 41.9, lon: 12.5, favorite: h === 9 ? 1 : 0, added: `2023-05-1${d}T00:00:00Z`,
  })));
  const { sections: s } = await home();
  assert.deepStrictEqual(s.onThisDay.years.map((y) => [y.year, y.yearsAgo, y.ids]), [['2022', 2, [july[1]]], ['2020', 4, [july[0]]]]);
  assert.strictEqual(s.onThisDay.exact, true);
  assert.deepStrictEqual(s.trips.map((t) => t.title), ['Rome, Italy']);
  assert.strictEqual(s.places[0].name, 'Italy');
  assert.strictEqual(s.favorites.count, 3);
  assert.strictEqual(s.yearInReview.year, '2023');
  assert.ok(s.yearInReview.ids.every((id) => rome.includes(id)));
  assert.strictEqual(s.recent.ids[0], rome[8]);
  assert.ok(s.collections.some((c) => c.query === 'Rome'));
  assert.deepStrictEqual(await home(), await home(), 'stable within a day');
  assert.strictEqual((await home('2024-07-12')).sections.onThisDay.exact, false, 'nearby days fill in');
});

test('what is hidden from memories stays out of every section but in the library', async () => {
  newProject();
  const day = [10, 11, 12].map((h) => add({ at: `2022-07-10T${h}:00:00`, favorite: 1, cc: 'IT', city: 'Rome', lat: 41.9, lon: 12.5 }));
  for (let i = 0; i < 9; i++) add({ at: `2021-03-0${i + 1}T10:00:00` });
  assert.strictEqual((await api('POST', '/api/memories/hide', { kind: 'photo', key: day[0] })).status, 200);
  let { sections } = await home();
  assert.ok(!JSON.stringify(sections).includes(`[${day[0]}`) && !sections.favorites.ids.includes(day[0]) && !sections.onThisDay.years[0].ids.includes(day[0]));

  await api('POST', '/api/memories/hide', { kind: 'range', key: '2022-07-10/2022-07-10' });
  ({ sections } = await home());
  assert.ok(!sections.favorites && !sections.onThisDay && !sections.places);
  assert.strictEqual((await api('GET', '/api/layout')).body.total, 12, 'still in the timeline');

  await api('POST', '/api/memories/unhide', { kind: 'range', key: '2022-07-10/2022-07-10' });
  await api('POST', '/api/memories/hide', { kind: 'section', key: 'favorites' });
  ({ sections } = await home());
  assert.ok(sections.onThisDay && !sections.favorites);
  for (const bad of [{ kind: 'range', key: 'x' }, { kind: 'photo', key: "1' OR 1" }, { kind: 'nope', key: '1' }]) {
    assert.strictEqual((await api('POST', '/api/memories/hide', bad)).status, 400);
  }
});
