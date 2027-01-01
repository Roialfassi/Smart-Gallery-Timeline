'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { TMP, api, add } = require('../test-support/catalog');

const titles = async () => (await api('GET', '/api/groups?mode=time&step=8')).body.groups.map((g) => g.title);
const visit = (folder, day, city, cc, lat, lon) => {
  for (let i = 0; i < 6; i++) add({ at: `${day}T1${i}:00:00`, folder, cc, city, lat: lat + i / 1000, lon });
};

test('photos lying in the library’s own folder are not all named after it', async () => {
  await api('POST', '/api/projects/new', { baseDir: path.join(TMP, 'Dana'), name: 'Dana' });
  visit('Dana', '2021-03-02', 'Rome', 'IT', 41.9, 12.5);
  visit('Dana', '2023-08-10', 'Lisbon', 'PT', 38.7, -9.1);
  visit('Wedding of Noa', '2024-05-05', 'Athens', 'GR', 37.98, 23.7);
  const names = await titles();
  assert.strictEqual(names.length, 3);
  assert.ok(!names.some((t) => t.includes('Dana')), names.join(' | '));
  assert.ok(names.some((t) => t.includes('Wedding of Noa')), 'other folders still name their event');
});

test('a library that is one trip keeps the name of its folder', async () => {
  await api('POST', '/api/projects/new', { baseDir: path.join(TMP, 'Honeymoon'), name: 'Honeymoon' });
  visit('Honeymoon', '2022-06-01', 'Rome', 'IT', 41.9, 12.5);
  visit('Honeymoon', '2022-06-02', 'Rome', 'IT', 41.9, 12.5);
  assert.ok((await titles()).every((t) => t.includes('Honeymoon')));
});
