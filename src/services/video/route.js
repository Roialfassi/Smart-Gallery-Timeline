'use strict';

const { yuvColor, line } = require('./pixels');

/** The journey map: projection, offline outlines, and the route drawing itself. */

const SEA = '#0f1a27', LAND = '#24344a', BORDER = '#4a6180', GRID = '#ffffff';
const ROUTE = yuvColor('#5aa9ff'), DOT = yuvColor('#a9d3ff'), MARK = yuvColor('#ffb454'), WHITE = yuvColor('#ffffff'), IDLE = yuvColor('#93a1b5');

const mod = (a, n) => ((a % n) + n) % n;

/**
 * Longitudes made continuous by cutting the globe at the widest empty gap, so
 * Fiji to Samoa is a short hop rather than a trip around the world.
 */
function unwrapLongitudes(lons) {
  if (!lons.length) return [];
  const sorted = [...new Set(lons.map((l) => mod(l, 360)))].sort((a, b) => a - b);
  let start = sorted[0];
  let widest = sorted[0] + 360 - sorted[sorted.length - 1];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - sorted[i - 1] > widest) { widest = sorted[i] - sorted[i - 1]; start = sorted[i]; }
  }
  const out = lons.map((l) => start + mod(mod(l, 360) - start, 360));
  let lo = Infinity, hi = -Infinity;
  for (const l of out) { lo = Math.min(lo, l); hi = Math.max(hi, l); }
  const shift = Math.round((lo + hi) / 2 / 360) * 360;
  return out.map((l) => l - shift);
}

const MIN_SPAN_DEG = 0.04; // about 4 km, so one spot does not zoom in forever

/** Fit points into w x h with padding, keeping shapes true at the middle latitude. */
function projection(points, w, h, pad) {
  const lons = unwrapLongitudes(points.map((p) => p.lon));
  let s = 90, n = -90, west = Infinity, east = -Infinity;
  points.forEach((p, i) => {
    s = Math.min(s, p.lat); n = Math.max(n, p.lat);
    west = Math.min(west, lons[i]); east = Math.max(east, lons[i]);
  });
  const midLat = (s + n) / 2, midLon = (west + east) / 2;
  const cos = Math.max(0.15, Math.cos((midLat * Math.PI) / 180));
  const scale = Math.min(
    (h - 2 * pad) / Math.max(n - s, MIN_SPAN_DEG),
    (w - 2 * pad) / Math.max((east - west) * cos, MIN_SPAN_DEG),
  );
  const toXY = (lat, lon) => ({ x: w / 2 + (lon - midLon) * cos * scale, y: h / 2 - (lat - midLat) * scale });
  return {
    w, h, toXY, scale, spanLat: h / scale,
    view: { west: midLon - w / 2 / scale / cos, east: midLon + w / 2 / scale / cos, south: midLat - h / 2 / scale, north: midLat + h / 2 / scale },
    points: points.map((p, i) => toXY(p.lat, lons[i])),
  };
}

function ringPath(ring, toXY, shift) {
  let d = '', px = Infinity, py = Infinity, n = 0;
  for (const [lon, lat] of ring) {
    const { x, y } = toXY(lat, lon + shift);
    if (Math.abs(x - px) + Math.abs(y - py) < 0.8) continue; // finer than a pixel
    d += `${n++ ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
    px = x; py = y;
  }
  return n > 2 ? d + 'Z' : '';
}

function outlines(countries, proj) {
  const v = proj.view;
  let d = '';
  for (const c of countries) {
    for (const shift of [-360, 0, 360]) {
      const [w, s, e, n] = c.bbox;
      if (w + shift > v.east || e + shift < v.west || s > v.north || n < v.south) continue;
      for (const ring of c.polys) d += ringPath(ring, proj.toXY, shift);
    }
  }
  return d;
}

function inRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Small "where in the country" picture for trips too local to show a border. */
function locator(countries, point, proj, k) {
  for (const c of countries) {
    const [w, s, e, n] = c.bbox;
    if (point.lon < w || point.lon > e || point.lat < s || point.lat > n) continue;
    const ring = c.polys.find((r) => inRing(point.lon, point.lat, r));
    if (!ring) continue;
    const size = Math.min(proj.w, proj.h) * 0.36;
    const p = projection(ring.map(([lon, lat]) => ({ lon, lat })), size, size, size * 0.12);
    // Whichever corner hides the least of the route.
    const m = 24 * k;
    const [ox, oy] = [[m, m], [proj.w - m - size, m], [m, proj.h - m - size], [proj.w - m - size, proj.h - m - size]]
      .map(([x, y]) => ({ at: [x, y], hidden: proj.points.filter((q) => q.x > x - m && q.x < x + size + m && q.y > y - m && q.y < y + size + m).length }))
      .sort((a, b) => a.hidden - b.hidden)[0].at;
    const at = p.toXY(point.lat, p.view.west + mod(point.lon - p.view.west, 360));
    return `<g transform="translate(${ox} ${oy})"><rect width="${size}" height="${size}" rx="${12 * k}" fill="${SEA}" stroke="${BORDER}" stroke-width="${1.5 * k}"/>` +
      `<path d="${ringPath(ring, (la, lo) => p.toXY(la, p.view.west + mod(lo - p.view.west, 360)), 0)}" fill="${LAND}" stroke="${BORDER}" stroke-width="${1.2 * k}"/>` +
      `<circle cx="${at.x}" cy="${at.y}" r="${7 * k}" fill="#ffb454" stroke="#fff" stroke-width="${2 * k}"/></g>`;
  }
  return '';
}

function gridStep(span) {
  return [30, 10, 5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01].find((s) => span / s >= 3) || 0.01;
}

/**
 * The layer that never changes: sea, land, borders, grid and the whole route
 * faintly. Rendered once per export.
 */
function staticMapSvg({ proj, links, countries, geo, k, colours = {} }) {
  const { land = LAND, sea = SEA, border = BORDER, line: route = '#5aa9ff' } = colours;
  const { w, h, view } = proj;
  // The bundled outlines are accurate to about a kilometre. Zoomed in further
  // than this they would put beach photos in the sea, so show plain land.
  const detailed = proj.spanLat < 0.4;
  let grid = '';
  const step = gridStep(proj.spanLat);
  for (let la = Math.ceil(view.south / step) * step; la <= view.north; la += step) {
    const y = proj.toXY(la, 0).y.toFixed(1);
    grid += `M0 ${y}H${w}`;
  }
  for (let lo = Math.ceil(view.west / step) * step; lo <= view.east; lo += step) {
    grid += `M${proj.toXY(0, lo).x.toFixed(1)} 0V${h}`;
  }
  let solid = '', hops = '';
  let last = null;
  proj.points.forEach((p, i) => {
    if (!i || !last) { last = p; return; }
    if (links[i] && Math.hypot(p.x - last.x, p.y - last.y) < 1) return;
    const d = `M${last.x.toFixed(1)} ${last.y.toFixed(1)}L${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
    if (links[i]) solid += d; else hops += d;
    last = p;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<rect width="${w}" height="${h}" fill="${detailed ? land : sea}"/>` +
    (detailed ? '' : `<path d="${outlines(countries, proj)}" fill="${land}" stroke="${border}" stroke-width="${1.4 * k}" stroke-linejoin="round"/>`) +
    `<path d="${grid}" stroke="${GRID}" stroke-opacity="0.05" stroke-width="${Math.max(1, k)}" fill="none"/>` +
    `<path d="${solid}" stroke="${route}" stroke-opacity="0.45" stroke-width="${3 * k}" stroke-linecap="round" fill="none"/>` +
    `<path d="${hops}" stroke="${route}" stroke-opacity="0.55" stroke-width="${2 * k}" stroke-dasharray="${2 * k} ${9 * k}" stroke-linecap="round" fill="none"/>` +
    (proj.spanLat < 2 && geo.length ? locator(countries, geo[0], proj, k) : '') + '</svg>';
}

/** Draw from point a towards b, `t` in 0..1. Unknown paths (long jumps) are dotted. */
function drawLink(frame, a, b, connected, t, k) {
  const x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
  if (connected) { line(frame, a.x, a.y, x, y, 2.6 * k, ROUTE); return; }
  const full = Math.hypot(b.x - a.x, b.y - a.y);
  for (let s = 0; s <= full * t; s += 11 * k) {
    const q = full ? s / full : 0;
    line(frame, a.x + (b.x - a.x) * q, a.y + (b.y - a.y) * q, a.x + (b.x - a.x) * q, a.y + (b.y - a.y) * q, 2 * k, ROUTE);
  }
}

const drawStop = (frame, p, k) => line(frame, p.x, p.y, p.x, p.y, 4 * k, DOT);

/** Current position. `idle` is used while showing a photo that has no location. */
function drawMarker(frame, x, y, k, idle) {
  if (!idle) line(frame, x, y, x, y, 22 * k, MARK, 0.28);
  line(frame, x, y, x, y, (idle ? 7 : 12) * k, WHITE, idle ? 0.5 : 1);
  line(frame, x, y, x, y, (idle ? 5 : 8.5) * k, idle ? IDLE : MARK);
}

module.exports = { unwrapLongitudes, projection, staticMapSvg, drawLink, drawStop, drawMarker };
