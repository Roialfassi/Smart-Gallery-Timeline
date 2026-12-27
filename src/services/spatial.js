'use strict';

/**
 * Spatial indexing & clustering primitives (plan/architecture.md Section 8).
 *
 * SpatialIndex fills the role of the in-memory R-Tree: a grid-bucketed index
 * supporting O(1)-ish radius/neighbourhood queries used by both DBSCAN and the
 * Phase-3 tag recommendation engine. Exact distances use the Haversine formula.
 */

const EARTH_R = 6371000; // metres
const toRad = (d) => (d * Math.PI) / 180;

function haversine(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

class SpatialIndex {
  constructor(cellDeg = 0.25) {
    this.cell = cellDeg;
    this.buckets = new Map(); // "ci:cj" -> [point]
    this.points = [];
  }

  _key(ci, cj) { return ci + ':' + cj; }

  insert(p) {
    this.points.push(p);
    const ci = Math.floor(p.lat / this.cell);
    const cj = Math.floor(p.lon / this.cell);
    const k = this._key(ci, cj);
    let b = this.buckets.get(k);
    if (!b) { b = []; this.buckets.set(k, b); }
    b.push(p);
  }

  /** Visit the buckets that can hold points within `radM` of (lat, lon). */
  _near(lat, lon, radM, visit) {
    const { cell } = this;
    const dLat = radM / 111000;
    const ciMin = Math.floor((lat - dLat) / cell);
    const ciMax = Math.floor((lat + dLat) / cell);
    // A parallel is shortest at the box edge nearest a pole.
    const cosLat = Math.cos(toRad(Math.min(90, Math.abs(lat) + dLat)));
    const dLon = cosLat > 1e-9 ? dLat / cosLat : 180;
    // Longitude wraps: a search beside 180 continues at -180.
    const spans = dLon >= 180 ? [[-180, 180]] : [[lon - dLon, lon + dLon]];
    if (dLon < 180 && lon - dLon < -180) spans.push([lon - dLon + 360, 180]);
    if (dLon < 180 && lon + dLon > 180) spans.push([-180, lon + dLon - 360]);

    const cols = spans.map(([w, e]) => [Math.floor(w / cell), Math.floor(e / cell)]);
    const wanted = (ciMax - ciMin + 1) * cols.reduce((a, [w, e]) => a + e - w + 1, 0);
    if (wanted > this.buckets.size) { // near a pole, or a huge radius: fewer buckets than cells
      for (const b of this.buckets.values()) if (visit(b) === false) return;
      return;
    }
    const seen = cols.length > 1 ? new Set() : null;
    for (let ci = ciMin; ci <= ciMax; ci++) {
      for (const [w, e] of cols) {
        for (let cj = w; cj <= e; cj++) {
          const k = this._key(ci, cj);
          if (seen) { if (seen.has(k)) continue; seen.add(k); }
          const b = this.buckets.get(k);
          if (b && visit(b) === false) return;
        }
      }
    }
  }

  /** All indexed points within `radM` metres of (lat, lon), inclusive. */
  within(lat, lon, radM) {
    const out = [];
    this._near(lat, lon, radM, (b) => {
      for (const p of b) if (haversine(lat, lon, p.lat, p.lon) <= radM) out.push(p);
    });
    return out;
  }

  /** Whether at least `n` indexed points lie within `radM`; stops at the nth. */
  hasAtLeast(n, lat, lon, radM) {
    let c = 0;
    this._near(lat, lon, radM, (b) => {
      for (const p of b) if (haversine(lat, lon, p.lat, p.lon) <= radM && ++c >= n) return false;
      return true;
    });
    return c >= n;
  }

  /** Remove and return every point within `radM`. */
  takeWithin(lat, lon, radM) {
    const out = [];
    this._near(lat, lon, radM, (b) => {
      let kept = 0;
      for (const p of b) {
        if (haversine(lat, lon, p.lat, p.lon) <= radM) out.push(p);
        else b[kept++] = p;
      }
      b.length = kept;
    });
    return out;
  }

  get size() { return this.points.length; }
}

/**
 * DBSCAN over geographic points.
 *
 * Points leave the `free` index as soon as they join a cluster, so each is claimed
 * once and a dense spot (thousands of photos at home) costs one pass, not one
 * neighbourhood list per photo.
 * @param {Array<{id,lat,lon}>} points
 * @param {number} epsMeters neighbourhood radius
 * @param {number} minPts minimum neighbourhood size (incl. the point itself)
 * @returns {Array<Array<point>>} clusters (noise points omitted)
 */
function dbscan(points, epsMeters, minPts = 2) {
  const cell = Math.max(1e-4, epsMeters / 111320);
  const all = new SpatialIndex(cell);
  const free = new SpatialIndex(cell);
  for (const p of points) { all.insert(p); free.insert(p); }
  const isCore = (p) => all.hasAtLeast(minPts, p.lat, p.lon, epsMeters);

  const claimed = new Set(); // point objects
  const clusters = [];
  for (const p of points) {
    if (claimed.has(p) || !isCore(p)) continue;
    const cluster = [p]; // doubles as the queue: every member is expanded once
    claimed.add(p);
    for (let k = 0; k < cluster.length; k++) {
      const q = cluster[k];
      if (k && !isCore(q)) continue; // border point: belongs here, but doesn't spread
      for (const x of free.takeWithin(q.lat, q.lon, epsMeters)) {
        if (claimed.has(x)) continue;
        claimed.add(x);
        cluster.push(x);
      }
    }
    clusters.push(cluster);
  }
  return clusters;
}

/** Bring `lon` within 180 degrees of `ref`, so nearby points stay numerically near. */
function unwrapLon(lon, ref) {
  return lon - 360 * Math.round((lon - ref) / 360);
}

function centroid(points) {
  let la = 0, lo = 0;
  for (const p of points) { la += p.lat; lo += unwrapLon(p.lon, points[0].lon); }
  return { lat: la / points.length, lon: unwrapLon(lo / points.length, 0) };
}

module.exports = { SpatialIndex, dbscan, haversine, centroid, unwrapLon };
