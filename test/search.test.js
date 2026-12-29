'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert');
const { api, add, newProject, getDb } = require('../test-support/catalog');
const search = require('../src/services/search');

const NOW = new Date(2024, 5, 15);
const p = {};
const found = async (q) => {
  const { body } = await api('GET', `/api/layout?order=oldest&q=${encodeURIComponent(q)}`);
  const names = Object.fromEntries(Object.entries(p).map(([k, id]) => [id, k]));
  return body.ids.map((id) => names[id]);
};
const read = (q) => search.parse(q, { now: NOW }).map((t) => `${t.not ? '-' : ''}${t.or ? 'or ' : ''}${t.type}:${t.label}`);

before(async () => {
  newProject();
  p.rome = add({ at: '2022-05-01T10:00:00', cc: 'IT', city: 'Rome', lat: 41.9, lon: 12.5, camera: 'iPhone 13 Pro', make: 'Apple', favorite: 1 });
  p.florence = add({ at: '2023-09-02T10:00:00', cc: 'IT', city: 'Florence', lat: 43.7, lon: 11.2, camera: 'Canon EOS R5', make: 'Canon' });
  p.scan = add({ at: '2022-08-01T10:00:00', folder: 'Italy 2022 scans' });
  p.tokyo = add({ at: '2024-04-10T10:00:00', cc: 'JP', city: 'Tokyo', lat: 35.6, lon: 139.7, camera: 'iPhone 15 Pro', make: 'Apple' });
  p.tokyoMay = add({ at: '2024-05-10T10:00:00', cc: 'JP', city: 'Tokyo', lat: 35.6, lon: 139.7 });
  p.paris = add({ at: '2021-06-01T10:00:00', cc: 'FR', city: 'Paris', lat: 48.8, lon: 2.3, favorite: 1 });
  p.parisDull = add({ at: '2021-06-02T10:00:00', cc: 'FR', city: 'Paris', lat: 48.8, lon: 2.3 });
  p.xmas = add({ at: '2020-12-25T10:00:00' });
  p.tree = add({ at: '2020-12-10T10:00:00', file: 'christmas_tree.jpg' });
  p.newyear = add({ at: '2021-01-01T00:10:00' });
  p.sydney = add({ at: '2023-01-05T10:00:00', cc: 'AU', city: 'Sydney', lat: -33.8, lon: 151.2 });
  p.odd = add({ at: '2019-03-03T10:00:00', file: '100%_done.jpg', folder: 'New York 2019' });
  const tag = (id, names) => api('POST', '/api/photos/tags', { ids: [id], add: names });
  await tag(p.rome, ['beach', 'family']);
  await tag(p.florence, ['beach']);
  await tag(p.paris, ['summer camp']);
});

test('queries are read the way people mean them', () => {
  assert.deepStrictEqual(read('Italy 2022'), ['country:Italy', 'date:2022']);
  assert.deepStrictEqual(read('tokyo April 2024'), ['city:Tokyo', 'date:April 2024']);
  assert.deepStrictEqual(read('Paris favorites'), ['city:Paris', 'favorite:Favorites']);
  assert.deepStrictEqual(read('photos from my trip in Italy').slice(-1), ['country:Italy']);
  assert.deepStrictEqual(read('from May 2020 to June 2021'), ['date:May 2020 – June 2021']);
  assert.deepStrictEqual(read('2019-2021'), ['date:2019 – 2021']);
  assert.deepStrictEqual(read('2024-04-10'), ['date:April 10, 2024']);
  assert.deepStrictEqual(read('10 april 2024'), ['date:April 10, 2024']);
  assert.deepStrictEqual(read('last month'), ['date:Last month']);
  assert.deepStrictEqual(read('since 2022 -iphone'), ['date:Since 2022', '-camera:Iphone']);
  assert.deepStrictEqual(read('beach or family'), ['tag:beach', 'or tag:family']);
  assert.deepStrictEqual(read('summer camp'), ['tag:summer camp'], 'a longer tag beats the season');
  assert.deepStrictEqual(read('"april 2024"'), ['text:april 2024'], 'quotes are literal');
  assert.deepStrictEqual(read('new york'), ['text:new', 'text:york'], 'not split into a holiday');
});

test('every kind of search finds the right photos', async () => {
  assert.deepStrictEqual(await found('Italy 2022'), ['rome', 'scan'], 'a folder name counts when there is no location');
  assert.deepStrictEqual(await found('Tokyo April 2024'), ['tokyo']);
  assert.deepStrictEqual(await found('Paris favorites'), ['paris']);
  assert.deepStrictEqual(await found('christmas'), ['tree', 'xmas']);
  assert.deepStrictEqual(await found("new year's"), ['newyear']);
  assert.deepStrictEqual(await found('beach family'), ['rome'], 'tags combine');
  assert.deepStrictEqual(await found('beach or summer camp'), ['paris', 'rome', 'florence']);
  assert.deepStrictEqual(await found('italy france'), ['paris', 'parisDull', 'rome', 'scan', 'florence'], 'two countries are alternatives');
  assert.deepStrictEqual(await found('italy -beach'), ['scan']);
  assert.deepStrictEqual(await found('iphone 15 pro'), ['tokyo']);
  assert.deepStrictEqual(await found('canon'), ['florence']);
  assert.deepStrictEqual(await found('since 2024'), ['tokyo', 'tokyoMay']);
  assert.deepStrictEqual(await found('before 2020'), ['odd']);
  assert.deepStrictEqual(await found('summer 2023'), ['sydney'], 'January is summer south of the equator');
  assert.deepStrictEqual(await found('December'), ['tree', 'xmas']);
  assert.deepStrictEqual(await found('york'), ['odd']);
});

test('wildcards and quotes in a search are ordinary characters', async () => {
  assert.deepStrictEqual(await found('100%'), ['odd']);
  assert.deepStrictEqual(await found('%'), ['odd']);
  assert.deepStrictEqual(await found("'; DROP TABLE photos; --"), []);
  assert.strictEqual(getDb().prepare('SELECT COUNT(*) FROM photos').pluck().get(), Object.keys(p).length);
});

test('parts can be removed one at a time', () => {
  const [a, b] = search.parse('Italy 2022');
  assert.deepStrictEqual([a.without, b.without], ['2022', 'Italy']);
  assert.strictEqual(search.parse('beach or family or 2020')[1].without, 'beach or 2020');
  assert.strictEqual(search.parse('beach or family')[0].without, 'family');
});

test('suggestions complete the last words and keep the first ones', async () => {
  const { body } = await api('GET', '/api/search?q=2022%20ita');
  assert.deepStrictEqual(body.suggestions[0], { type: 'country', label: 'Italy', count: 2, query: '2022 Italy', code: 'IT' });
  const labels = async (q) => (await api('GET', `/api/search?q=${encodeURIComponent(q)}`)).body.suggestions.map((s) => s.label);
  assert.ok((await labels('tok')).includes('Tokyo'));
  assert.ok((await labels('apr')).includes('April 2024'));
  assert.ok((await labels('fav')).includes('Favorites'));
  assert.ok((await labels('bea')).includes('beach'));
  assert.deepStrictEqual(await labels('Italy '), [], 'nothing is suggested between words');
  assert.strictEqual(body.total, 2);
});

test('events and albums can be found by name', async () => {
  const { body: { album } } = await api('POST', '/api/albums', { name: 'Best of 2021', ids: [p.paris, p.newyear] });
  await api('POST', '/api/events/update', { photoId: p.tokyo, title: 'Cherry blossoms', mode: 'time', step: 8 });
  assert.deepStrictEqual(await found('best of 2021'), ['newyear', 'paris']);
  assert.deepStrictEqual(await found('cherry blossoms'), ['tokyo']);
  assert.deepStrictEqual(await found('blossoms'), ['tokyo']);
  await api('DELETE', `/api/albums/${album.id}`);
  assert.deepStrictEqual(read('best of 2021').slice(-1), ['date:2021'], 'a deleted album is forgotten');
});

test('search also narrows the map, the slideshow and video export', async () => {
  const q = encodeURIComponent('Paris favorites');
  assert.deepStrictEqual((await api('GET', `/api/geo/index?q=${q}`)).body.ids, [p.paris]);
  assert.deepStrictEqual((await api('GET', `/api/sequence?q=${q}`)).body.photos.map((x) => x.id), [p.paris]);
  assert.strictEqual((await api('POST', '/api/export/estimate', { filters: { q: 'Paris favorites' } })).body.photos, 1);
});
