'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { openStore } = require('../prototypes/faces/store');

const FACES = path.join(__dirname, '../prototypes/faces/faces.js');
const at = (deg) => [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
const add = (s, hash, deg, side = 100) => s.add(hash.padEnd(64, '0'), `${hash}.jpg`, [{ side, v: at(deg) }]);
const id = (hash) => `${hash.padEnd(12, '0')}-1`;
const together = (s, a, b) => s.groups().some((g) => g.includes(id(a)) && g.includes(id(b)));

function make(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-faces-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = openStore(dir);
  add(s, 'a1', 0); add(s, 'a2', 10); add(s, 'b1', 100); add(s, 'b2', 110); add(s, 'tiny', 5, 20);
  s.save();
  return { dir, s };
}

test('faces: alike ones share a group, tiny ones are left out', (t) => {
  const { s } = make(t);
  assert.ok(together(s, 'a1', 'a2') && together(s, 'b1', 'b2') && !together(s, 'a1', 'b1'));
  assert.ok(!s.groups().flat().includes(id('tiny')));
});

test('faces: merges and splits hold when photos are added and after reopening; the last word counts', (t) => {
  const { dir, s } = make(t);
  s.split(id('a1'), id('a2'));
  s.merge(id('a1'), id('b1'));
  let again = openStore(dir);
  add(again, 'a3', 4);
  assert.ok(!together(again, 'a1', 'a2') && together(again, 'a1', 'b1'));
  again.merge(id('a1'), id('a2'));
  again = openStore(dir);
  assert.ok(together(again, 'a1', 'a2'));
  again.split(id('a1'), id('b1'));
  assert.ok(!together(again, 'a1', 'b1'));
});

test('faces: forgetting a person deletes the measurements and they stay away', (t) => {
  const { dir, s } = make(t);
  assert.equal(s.forget(id('a1')), 2);
  const again = openStore(dir);
  add(again, 'a1', 0);
  assert.ok(!again.data.faces.some((f) => f.id === id('a1') || f.id === id('a2')));
  assert.equal(together(again, 'b1', 'b2'), true);
  again.remove();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('faces: nothing is downloaded or measured without agreement, and the app doesn’t use any of it', (t) => {
  const { dir } = make(t);
  for (const args of [['download', path.join(dir, 'm')], ['index', dir, path.join(dir, 's'), path.join(dir, 'm')]]) {
    const r = spawnSync(process.execPath, [FACES, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--agree/);
  }
  assert.deepEqual(fs.readdirSync(dir), ['faces.json']);
  const root = path.join(__dirname, '..');
  for (const folder of ['src', 'electron', 'public/js']) for (const f of fs.readdirSync(path.join(root, folder), { recursive: true }).filter((x) => x.endsWith('.js'))) assert.ok(!/prototypes/.test(fs.readFileSync(path.join(root, folder, f), 'utf8')), f);
  assert.ok(!require('../package.json').build.files.some((f) => /prototypes/.test(f)));
});
