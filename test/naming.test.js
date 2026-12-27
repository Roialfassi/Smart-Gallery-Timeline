'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { place, placeName, folderPhrase, dateRangeLabel } = require('../src/services/naming');

const photos = (n, folder_name, country_code) => Array.from({ length: n }, () => ({ folder_name, country_code }));

test('whole phrases, never fragments (TL-3)', () => {
  assert.strictEqual(placeName(photos(3, 'New York 2023', 'US')), 'New York, United States');
  assert.strictEqual(placeName(photos(3, 'Los Angeles', 'US')), 'Los Angeles, United States');
  assert.strictEqual(placeName(photos(3, 'Aix-en-Provence', 'FR')), 'Aix-en-Provence, France');
  assert.strictEqual(placeName(photos(3, 'São Paulo', 'BR')), 'São Paulo, Brazil');
  assert.strictEqual(placeName(photos(3, 'תל אביב 2023', 'IL')), 'תל אביב, Israel');
});

test('folders that are never places fall back to the country (TL-3)', () => {
  for (const f of ['Camera Roll', 'WhatsApp Images', 'Screenshots', 'Downloads', 'Telegram', 'Instagram', 'Export',
    'DCIM', '100CANON', 'Phone Dump', 'New Folder', 'Photos from 2023', '20240512', 'May 2024', 'Family Vacation 2023']) {
    assert.deepStrictEqual(place(photos(3, f, 'US')), { name: 'United States', share: 0 }, f);
  }
  assert.strictEqual(placeName(photos(3, 'Camera Roll', null)), 'Area');
});

test('one stray folder does not name a group of home photos (TL-3)', () => {
  const group = [...photos(97, 'Camera Roll', 'IL'), ...photos(1, 'Paris trip', 'FR')];
  assert.deepStrictEqual(place(group), { name: 'Israel', share: 0 });
});

test('the 60% threshold', () => {
  const mix = (n) => [...photos(n, 'Kyoto', 'JP'), ...photos(10 - n, 'Camera Roll', 'JP')];
  assert.deepStrictEqual(place(mix(6)), { name: 'Kyoto, Japan', share: 0.6 });
  assert.deepStrictEqual(place(mix(5)), { name: 'Japan', share: 0 });
});

test('a place is paired only with the country its own photos are in', () => {
  // Folder has no GPS; the only located photos are elsewhere.
  assert.strictEqual(placeName([...photos(7, 'Paris', null), ...photos(3, 'Camera Roll', 'IL')]), 'Paris');
  // Folder split evenly between two countries.
  assert.strictEqual(placeName([...photos(5, 'Alps hike', 'FR'), ...photos(5, 'Alps hike', 'CH')]), 'Alps hike');
  // The name already states a different country.
  assert.strictEqual(placeName(photos(3, 'France 2023', 'IT')), 'France');
  assert.strictEqual(placeName(photos(3, 'New Mexico', 'US')), 'New Mexico, United States');
});

test('several countries are listed', () => {
  assert.strictEqual(placeName([...photos(5, '', 'FR'), ...photos(5, '', 'IT')]), 'France & Italy');
  assert.strictEqual(placeName([...photos(5, 'Euro Trip', 'FR'), ...photos(5, 'Euro Trip', 'IT')]), 'France & Italy');
  assert.strictEqual(placeName([...photos(3, '', 'FR'), ...photos(3, '', 'IT'), ...photos(3, '', 'ES')]), 'France, Italy & Spain');
  assert.strictEqual(placeName(['FR', 'IT', 'ES', 'CH', 'AT'].flatMap((c) => photos(2, '', c))), 'France, Italy & 3 more');
});

test('a country is not repeated, but a name containing one survives', () => {
  assert.strictEqual(placeName(photos(3, 'Italy 2023', 'IT')), 'Italy');
  assert.strictEqual(placeName(photos(3, 'Mexico City 2022', 'MX')), 'Mexico City');
  assert.strictEqual(placeName(photos(3, 'London England Weekend 2022', 'GB')), 'London, United Kingdom');
  assert.strictEqual(placeName(photos(3, 'California Road Trip USA 2024', 'US')), 'California, United States');
});

test('sub-folders of one place count together', () => {
  assert.strictEqual(placeName([...photos(5, 'Paris', 'FR'), ...photos(5, 'Paris Louvre', 'FR')]), 'Paris, France');
  assert.strictEqual(placeName([...photos(5, 'Kyoto day 1', 'JP'), ...photos(5, 'Kyoto day 2', 'JP')]), 'Kyoto, Japan');
});

test('casing: the original, unless the name is all one case', () => {
  assert.strictEqual(folderPhrase('McDonald Observatory').name, 'McDonald Observatory');
  assert.strictEqual(folderPhrase('NYC 2023').name, 'NYC');
  assert.strictEqual(folderPhrase('new_york_2023').name, 'New York');
  assert.strictEqual(folderPhrase('PARIS').name, 'Paris');
});

test('month abbreviations inside names are not dates', () => {
  assert.strictEqual(folderPhrase('Viña del Mar 2023').name, 'Viña del Mar');
  assert.strictEqual(folderPhrase('12 May 2024 Haifa').name, 'Haifa');
  assert.strictEqual(folderPhrase('Route 66').name, 'Route 66');
});

test('dateRangeLabel: short spans are day ranges, never seasons (TL-3)', () => {
  assert.strictEqual(dateRangeLabel('2024-06-28', '2024-07-03'), 'Jun 28 – Jul 3, 2024');
  assert.strictEqual(dateRangeLabel('2024-03-30', '2024-04-02'), 'Mar 30 – Apr 2, 2024');
  assert.strictEqual(dateRangeLabel('2023-12-30', '2024-01-02'), 'Dec 30, 2023 – Jan 2, 2024');
});

test('dateRangeLabel: long spans, and seasons only where they are known', () => {
  const june = ['2024-06-02', '2024-08-20'];
  assert.strictEqual(dateRangeLabel(...june), 'Jun – Aug 2024');
  assert.strictEqual(dateRangeLabel(...june, { latitude: 48 }), 'Summer 2024');
  assert.strictEqual(dateRangeLabel(...june, { latitude: -34 }), 'Winter 2024');
  assert.strictEqual(dateRangeLabel(...june, { latitude: 1.3 }), 'Jun – Aug 2024');
  assert.strictEqual(dateRangeLabel('2023-12-05', '2024-02-20', { latitude: 48 }), 'Winter 2023–24');
  assert.strictEqual(dateRangeLabel('2023-11-02', '2024-03-20'), 'Nov 2023 – Mar 2024');
});

test('dateRangeLabel reads the stated day in any host zone, and survives a westward flight', () => {
  assert.strictEqual(dateRangeLabel('2024-05-12T23:30:00'), 'May 12, 2024');
  assert.strictEqual(dateRangeLabel('2024-05-12T00:10:00', '2024-05-12T23:50:00'), 'May 12, 2024');
  assert.strictEqual(dateRangeLabel('2024-05-13T08:00:00', '2024-05-12T20:00:00'), 'May 12–13, 2024');
  assert.strictEqual(dateRangeLabel(null), '');
});
