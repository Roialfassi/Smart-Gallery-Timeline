'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const Rows = require('../public/js/rows');

const box = { width: 1200, target: 210, gap: 4 };
const rowsOf = (shapes, options = box) => {
  const rows = [];
  Rows.divide(shapes, 0, shapes.length, options, (first, height) => rows.push({ first, height }));
  return rows.map((r, i) => {
    const end = i + 1 < rows.length ? rows[i + 1].first : shapes.length;
    const list = shapes.slice(r.first, end);
    return { n: list.length, height: r.height, width: list.reduce((s, x) => s + (x / 100) * r.height, 0) + options.gap * (list.length - 1) };
  });
};
/** The same shapes every time, in the proportions phones and cameras produce. */
function mixed(n, seed) {
  let x = seed;
  return Array.from({ length: n }, () => { x = (x * 1103515245 + 12345) % 2147483648; return [133, 75, 150, 178, 100, 67][Math.floor((x / 2147483648) * 6)]; });
}

test('rows: every photo is placed once, and rows fill the width', () => {
  for (let n = 1; n < 80; n++) {
    const rows = rowsOf(mixed(n, n));
    assert.strictEqual(rows.reduce((s, r) => s + r.n, 0), n);
    rows.forEach((r, i) => {
      if (i < rows.length - 1) assert.ok(Math.abs(r.width - 1200) < 0.5, `row ${i} of ${n}`);
      assert.ok(r.width <= 1200.5);
      assert.ok(r.height >= 210 * 0.6 && r.height <= 210 * 1.51, `height ${r.height}`);
    });
  }
});

test('rows: a photo is hardly ever left alone below full rows', () => {
  let alone = 0;
  let total = 0;
  for (let n = 6; n < 60; n++) {
    for (let seed = 1; seed <= 20; seed++) {
      const last = rowsOf(mixed(n, seed * 97 + n)).pop();
      total++;
      if (last.n === 1 && last.width < 800) alone++;
    }
  }
  assert.ok(alone / total < 0.01, `${alone} of ${total}`);
});

test('rows: a panorama gets a row of its own size, and one photo keeps the normal height', () => {
  assert.deepStrictEqual(rowsOf([150]).map((r) => r.height), [210]);
  assert.strictEqual(rowsOf([300, 300, 300]).reduce((s, r) => s + r.n, 0), 3);
});

test('rows: a hundred thousand photos are divided quickly', () => {
  const shapes = mixed(100000, 5);
  const t = performance.now();
  let rows = 0;
  Rows.divide(shapes, 0, shapes.length, box, () => { rows++; });
  assert.ok(rows > 10000);
  assert.ok(performance.now() - t < 1000);
});

test('rows: only groups that leave much of a row empty can share one', () => {
  assert.ok(Rows.shortWidth([150, 75], 0, 2, box) > 0);
  assert.strictEqual(Rows.shortWidth([150, 150, 150, 150], 0, 4, box), 0);
});
