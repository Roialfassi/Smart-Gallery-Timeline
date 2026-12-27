'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { haversine, dbscan, centroid, SpatialIndex } = require('../src/services/spatial');

test('haversine: Paris -> London is ~344 km', () => {
  const km = haversine(48.8566, 2.3522, 51.5074, -0.1278) / 1000;
  assert.ok(Math.abs(km - 344) < 15, `expected ~344 km, got ${km.toFixed(1)}`);
});

test('haversine: identical points are 0', () => {
  assert.strictEqual(haversine(10, 10, 10, 10), 0);
});

test('dbscan: two tight groups become two clusters', () => {
  const pts = [
    { id: 1, lat: 48.8584, lon: 2.2945 }, { id: 2, lat: 48.8585, lon: 2.2946 }, { id: 3, lat: 48.8586, lon: 2.2944 },
    { id: 4, lat: 41.8902, lon: 12.4922 }, { id: 5, lat: 41.8903, lon: 12.4923 }, { id: 6, lat: 41.8901, lon: 12.4921 },
  ];
  const clusters = dbscan(pts, 300, 2);
  assert.strictEqual(clusters.length, 2);
  assert.deepStrictEqual(clusters.map((c) => c.length).sort(), [3, 3]);
});

test('dbscan: an isolated point is noise (omitted)', () => {
  const pts = [
    { id: 1, lat: 0, lon: 0 }, { id: 2, lat: 0.0001, lon: 0.0001 },
    { id: 3, lat: 50, lon: 50 },
  ];
  const clusters = dbscan(pts, 100, 2);
  assert.strictEqual(clusters.length, 1);
  assert.strictEqual(clusters[0].length, 2);
});

test('centroid: mean of points', () => {
  const c = centroid([{ lat: 0, lon: 0 }, { lat: 2, lon: 4 }]);
  assert.deepStrictEqual(c, { lat: 1, lon: 2 });
});

test('dbscan: 5,000 photos in one spot finish quickly (MP-9)', () => {
  const pts = Array.from({ length: 5000 }, (_, i) => ({ id: i, lat: 32 + (i % 71) * 1e-5, lon: 34 + (i % 97) * 1e-5 }));
  const t = performance.now();
  const clusters = dbscan(pts, 300, 2);
  const ms = performance.now() - t;
  assert.deepStrictEqual(clusters.map((c) => c.length), [5000]);
  assert.ok(ms < 3000, `took ${ms.toFixed(0)} ms`);
});

// The textbook algorithm, quadratic: the reference for the indexed one.
function naive(points, eps, minPts) {
  const near = (p) => points.filter((q) => haversine(p.lat, p.lon, q.lat, q.lon) <= eps);
  const label = new Map();
  let n = 0;
  for (const p of points) {
    if (label.has(p) || near(p).length < minPts) continue;
    const queue = [p];
    label.set(p, n);
    for (const q of queue) {
      const qn = near(q);
      if (qn.length >= minPts) for (const x of qn) if (!label.has(x)) { label.set(x, n); queue.push(x); }
    }
    n++;
  }
  return Array.from({ length: n }, (_, i) => points.filter((p) => label.get(p) === i).map((p) => p.id));
}

test('dbscan: same clusters as the textbook algorithm', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (const [minPts, lon0] of [[2, 10], [4, 10], [6, 179.99]]) {
    const pts = Array.from({ length: 300 }, (_, id) => {
      const lon = lon0 + rnd() * 0.03;
      return { id, lat: 45 + rnd() * 0.03, lon: lon > 180 ? lon - 360 : lon };
    });
    const got = dbscan(pts, 150, minPts).map((c) => c.map((p) => p.id).sort((a, b) => a - b));
    assert.deepStrictEqual(got, naive(pts, 150, minPts));
  }
});

test('the index and centroid work across the antimeridian and at a pole', () => {
  const index = new SpatialIndex(0.01);
  index.insert({ id: 1, lat: -17, lon: 179.9995 });
  index.insert({ id: 2, lat: -17, lon: -179.9995 });
  index.insert({ id: 3, lat: 89.9999, lon: 0 });
  assert.deepStrictEqual(index.within(-17, 179.9999, 500).map((p) => p.id).sort(), [1, 2]);
  assert.deepStrictEqual(index.within(89.9999, 180, 500).map((p) => p.id), [3]);
  const c = centroid([{ lat: 0, lon: 179 }, { lat: 0, lon: -179 }]);
  assert.strictEqual(Math.abs(c.lon), 180);
});
