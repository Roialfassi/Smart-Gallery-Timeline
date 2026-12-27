'use strict';

/**
 * Build a compact, simplified country-boundary dataset for offline geocoding.
 * Input:  data/_tmp_countries.geojson  (full-resolution country polygons)
 * Output: data/countries.json          (simplified)
 *
 * Simplification strategy (deterministic, dependency-free):
 *  - Keep only the outer ring of each polygon part.
 *  - Drop polygon parts whose bbox area is below a threshold (tiny islands).
 *  - Simplify each ring with Ramer-Douglas-Peucker (preserves coastline shape
 *    far better than grid snapping at the same vertex count).
 *  - Store a bbox per country for fast prefiltering.
 *  - Append HAND_MADE shapes: microstates and small islands the source lacks or
 *    the size threshold drops. They are approximate, drawn by hand from known
 *    coordinates, and carry `approximate: true` in the output.
 *
 * `node scripts/build-countries.js --supplement` skips the GeoJSON and only
 * refreshes the hand-made shapes (and ISO fixes) in the existing countries.json.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const IN = path.join(ROOT, 'data', '_tmp_countries.geojson');
const OUT = path.join(ROOT, 'data', 'countries.json');

const EPSILON = 0.01; // RDP tolerance in degrees (~1.1km) — good coastal fidelity
const MIN_PART_AREA = 0.02; // min bbox area (deg^2) for a polygon part to be kept

// Datasets derived from Natural Earth tag a few sovereign states as '-99'.
// Map them back to the correct ISO 3166-1 alpha-2 by name.
const NAME_TO_ISO = {
  Taiwan: 'TW', // source tags it 'CN-TW', which is not an ISO alpha-2 code
  France: 'FR',
  Norway: 'NO',
  Kosovo: 'XK',
  'Northern Cyprus': 'CY',
  Somaliland: 'SO',
};

// Bump when HAND_MADE or the simplification changes, so catalogs re-geocode.
const DATASET_VERSION = 2;

// Approximate shapes, NOT survey data. `ring` is [lon,lat] vertices; `at` is
// [lat, lon, radiusKm], turned into a 16-sided circle.
const HAND_MADE = [
  // Microstates
  { iso: 'VA', name: 'Vatican City', ring: [[12.4457, 41.9015], [12.448, 41.904], [12.4506, 41.9066], [12.4545, 41.9074], [12.456, 41.9066], [12.456, 41.904], [12.4575, 41.9037], [12.4584, 41.9022], [12.4572, 41.9008], [12.453, 41.9008], [12.451, 41.9002], [12.448, 41.9002]] },
  { iso: 'SM', name: 'San Marino', ring: [[12.404, 43.903], [12.405, 43.942], [12.415, 43.958], [12.44, 43.978], [12.46, 43.987], [12.49, 43.9915], [12.509, 43.989], [12.513, 43.96], [12.515, 43.94], [12.493, 43.918], [12.483, 43.897], [12.455, 43.894]] },
  { iso: 'MC', name: 'Monaco', ring: [[7.409, 43.728], [7.412, 43.7325], [7.4155, 43.7375], [7.4195, 43.741], [7.426, 43.744], [7.43, 43.748], [7.4375, 43.751], [7.4398, 43.7495], [7.433, 43.742], [7.43, 43.737], [7.429, 43.731], [7.422, 43.727], [7.417, 43.7245]] },
  { iso: 'MO', name: 'Macau', ring: [[113.53, 22.212], [113.548, 22.216], [113.559, 22.2145], [113.59, 22.18], [113.6, 22.16], [113.6, 22.135], [113.595, 22.108], [113.558, 22.108], [113.55, 22.125], [113.549, 22.155], [113.53, 22.188]] },
  { iso: 'GI', name: 'Gibraltar', ring: [[-5.3665, 36.1545], [-5.3385, 36.1525], [-5.339, 36.12], [-5.344, 36.1085], [-5.352, 36.109], [-5.364, 36.13]] },
  { iso: 'MV', name: 'Maldives', ring: [[72.8, 7.15], [73.3, 7.0], [73.8, 5.0], [73.75, 2.5], [73.6, 0.2], [73.5, -0.75], [73.0, -0.75], [72.8, 0.5], [72.75, 3.0], [72.6, 5.5]] },
  // Small territories absent from the source
  { iso: 'SX', name: 'Sint Maarten', ring: [[-63.14, 18.045], [-63.137, 18.053], [-63.105, 18.06], [-63.08, 18.064], [-63.05, 18.063], [-63.012, 18.056], [-63.02, 18.02], [-63.06, 18.005], [-63.115, 18.03]] },
  { iso: 'MF', name: 'Saint Martin', ring: [[-63.16, 18.065], [-63.137, 18.053], [-63.105, 18.06], [-63.08, 18.064], [-63.05, 18.063], [-63.012, 18.056], [-62.995, 18.09], [-63.015, 18.13], [-63.06, 18.13], [-63.1, 18.09]] },
  { iso: 'VG', name: 'British Virgin Islands', ring: [[-64.8, 18.43], [-64.8, 18.47], [-64.5, 18.53], [-64.3, 18.52], [-64.34, 18.42], [-64.56, 18.32], [-64.66, 18.355], [-64.72, 18.385], [-64.77, 18.4]] },
  { iso: 'VG', name: 'British Virgin Islands', at: [18.73, -64.33, 9] },
  { iso: 'BL', name: 'Saint Barthélemy', at: [17.9, -62.83, 6] },
  { iso: 'MS', name: 'Montserrat', at: [16.74, -62.19, 9] },
  { iso: 'GG', name: 'Guernsey', at: [49.45, -2.58, 8] },
  { iso: 'GG', name: 'Guernsey', at: [49.43, -2.36, 4] },   // Sark
  { iso: 'GG', name: 'Guernsey', at: [49.715, -2.2, 4] },   // Alderney
  { iso: 'CK', name: 'Cook Islands', at: [-21.236, -159.777, 7] },
  { iso: 'CK', name: 'Cook Islands', at: [-18.86, -159.79, 9] },
  { iso: 'SH', name: 'Saint Helena', at: [-15.96, -5.7, 9] },
  { iso: 'SH', name: 'Saint Helena', at: [-7.94, -14.36, 8] },
  { iso: 'NR', name: 'Nauru', at: [-0.527, 166.932, 4] },
  { iso: 'TV', name: 'Tuvalu', at: [-8.52, 179.13, 14] },
  { iso: 'WF', name: 'Wallis and Futuna', at: [-13.29, -176.2, 10] },
  { iso: 'PN', name: 'Pitcairn Islands', at: [-25.07, -130.1, 4] },
  { iso: 'NF', name: 'Norfolk Island', at: [-29.04, 167.95, 7] },
  { iso: 'CX', name: 'Christmas Island', at: [-10.49, 105.63, 12] },
  { iso: 'CC', name: 'Cocos (Keeling) Islands', at: [-12.17, 96.84, 11] },
  // Islands dropped by MIN_PART_AREA that sit nearer a foreign shore, or too far
  // from their own mainland for the nearest-border fallback
  { iso: 'GR', name: 'Greece', at: [36.41, 25.43, 10] },    // Santorini
  { iso: 'GR', name: 'Greece', at: [36.73, 25.3, 9] },      // Ios
  { iso: 'GR', name: 'Greece', at: [36.6, 27.83, 7] },      // Symi
  { iso: 'GR', name: 'Greece', at: [36.135, 29.575, 3] },   // Kastellorizo
  { iso: 'GR', name: 'Greece', at: [36.43, 27.36, 8] },     // Tilos
  { iso: 'GR', name: 'Greece', at: [36.59, 27.17, 5] },     // Nisyros
  { iso: 'GR', name: 'Greece', at: [36.23, 27.57, 6] },     // Halki
  { iso: 'GR', name: 'Greece', at: [37.32, 26.55, 7] },     // Patmos
  { iso: 'GR', name: 'Greece', at: [37.14, 26.85, 7] },     // Leros
  { iso: 'GR', name: 'Greece', at: [37.46, 26.97, 4] },     // Agathonisi
  { iso: 'IT', name: 'Italy', at: [35.51, 12.58, 7] },      // Lampedusa
  { iso: 'IT', name: 'Italy', at: [36.79, 11.99, 9] },      // Pantelleria
  { iso: 'IT', name: 'Italy', at: [38.71, 13.18, 4] },      // Ustica
  { iso: 'IT', name: 'Italy', at: [38.5, 14.93, 10] },      // Lipari, Vulcano, Salina
  { iso: 'IT', name: 'Italy', at: [38.79, 15.21, 4] },      // Stromboli
  { iso: 'IT', name: 'Italy', at: [40.9, 12.96, 6] },       // Ponza
  { iso: 'GB', name: 'United Kingdom', at: [49.93, -6.31, 9] }, // Isles of Scilly
  { iso: 'DE', name: 'Germany', at: [54.18, 7.89, 3] },     // Heligoland
  { iso: 'PT', name: 'Portugal', at: [33.07, -16.34, 7] },  // Porto Santo
  { iso: 'TW', name: 'Taiwan', at: [24.45, 118.38, 10] },   // Kinmen
  { iso: 'TW', name: 'Taiwan', at: [26.16, 119.94, 5] },    // Matsu (Nangan)
  { iso: 'TH', name: 'Thailand', at: [10.09, 99.83, 5] },   // Ko Tao
  { iso: 'TH', name: 'Thailand', at: [7.74, 98.77, 7] },    // Ko Phi Phi
  { iso: 'TH', name: 'Thailand', at: [6.49, 99.3, 5] },     // Ko Lipe
  { iso: 'TH', name: 'Thailand', at: [8.65, 97.64, 10] },   // Similan
  { iso: 'MY', name: 'Malaysia', at: [2.79, 104.17, 12] },  // Tioman
  { iso: 'CL', name: 'Chile', at: [-27.12, -109.35, 14] },  // Easter Island
  { iso: 'BR', name: 'Brazil', at: [-3.85, -32.42, 8] },    // Fernando de Noronha
  { iso: 'CO', name: 'Colombia', at: [12.55, -81.71, 8] },  // San Andres
  { iso: 'AU', name: 'Australia', at: [-31.55, 159.08, 8] }, // Lord Howe
  { iso: 'US', name: 'United States of America', ring: [[-82.0, 24.5], [-82.0, 24.65], [-81.3, 24.8], [-80.7, 25.0], [-80.4, 25.2], [-80.25, 25.2], [-80.6, 24.8], [-81.1, 24.6], [-81.7, 24.48]] }, // Florida Keys
];

function handMadeCountries() {
  return HAND_MADE.map(({ iso, name, ring, at }) => {
    let r = ring;
    if (at) {
      const [lat, lon, km] = at;
      const dLat = km / 111.2, dLon = dLat / Math.cos((lat * Math.PI) / 180);
      r = Array.from({ length: 16 }, (_, i) => {
        const a = (i / 16) * 2 * Math.PI;
        return [Number((lon + dLon * Math.cos(a)).toFixed(4)), Number((lat + dLat * Math.sin(a)).toFixed(4))];
      });
    }
    r = [...r, r[0]];
    const b = ringBbox(r);
    return { iso, name, approximate: true, bbox: [b.minX, b.minY, b.maxX, b.maxY], polys: [r] };
  });
}

function write(out) {
  fs.writeFileSync(OUT, JSON.stringify(out));
  const kb = (fs.statSync(OUT).size / 1024).toFixed(0);
  console.log(`Wrote ${out.countries.length} entries -> ${OUT} (${kb} KB)`);
}

/** Refresh only the hand-made shapes and ISO fixes in the existing file. */
function supplement() {
  const ds = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  const countries = ds.countries
    .filter((c) => !c.approximate)
    .map((c) => (NAME_TO_ISO[c.name] ? { ...c, iso: NAME_TO_ISO[c.name] } : c));
  write({ ...ds, version: DATASET_VERSION, countries: [...countries, ...handMadeCountries()] });
}

function perpDist(p, a, b) {
  const [px, py] = p, [ax, ay] = a, [bx, by] = b;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx, cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

// Iterative Ramer-Douglas-Peucker to avoid deep recursion on huge rings.
function rdp(points, eps) {
  if (points.length < 3) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [start, end] = stack.pop();
    let maxDist = -1, idx = -1;
    for (let i = start + 1; i < end; i++) {
      const d = perpDist(points[i], points[start], points[end]);
      if (d > maxDist) { maxDist = d; idx = i; }
    }
    if (maxDist > eps && idx !== -1) {
      keep[idx] = 1;
      stack.push([start, idx], [idx, end]);
    }
  }
  const out = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) out.push([Number(points[i][0].toFixed(4)), Number(points[i][1].toFixed(4))]);
  }
  return out;
}

function ringBbox(ring) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [lon, lat] of ring) {
    if (lon < minX) minX = lon;
    if (lon > maxX) maxX = lon;
    if (lat < minY) minY = lat;
    if (lat > maxY) maxY = lat;
  }
  return { area: (maxX - minX) * (maxY - minY), minX, minY, maxX, maxY };
}

function main() {
  if (process.argv.includes('--supplement')) return supplement();
  if (!fs.existsSync(IN)) {
    console.error('Missing input:', IN);
    process.exit(1);
  }

  const gj = JSON.parse(fs.readFileSync(IN, 'utf8'));
  const countries = [];

  for (const feat of gj.features) {
    const props = feat.properties || {};
    const name = props.name || props.ADMIN || props.NAME || 'Unknown';
    let rawIso = props['ISO3166-1-Alpha-2'] || props.ISO_A2_EH || props.ISO_A2 || null;
    if (!/^[A-Za-z]{2}$/.test(rawIso || '')) rawIso = NAME_TO_ISO[name] || null;
    const iso = rawIso ? String(rawIso).toUpperCase() : null;
    if (!iso) continue;

    const geom = feat.geometry;
    if (!geom) continue;
    const partsRaw = geom.type === 'Polygon' ? [geom.coordinates] :
                     geom.type === 'MultiPolygon' ? geom.coordinates : [];

    const polys = [];
    let cMinX = Infinity, cMinY = Infinity, cMaxX = -Infinity, cMaxY = -Infinity;

    for (const part of partsRaw) {
      const outer = part[0];
      if (!outer || outer.length < 4) continue;
      const bb = ringBbox(outer);
      if (bb.area < MIN_PART_AREA) continue;
      const ring = rdp(outer, EPSILON);
      if (ring.length < 4) continue;
      polys.push(ring);
      const rb = ringBbox(ring);
      if (rb.minX < cMinX) cMinX = rb.minX;
      if (rb.minY < cMinY) cMinY = rb.minY;
      if (rb.maxX > cMaxX) cMaxX = rb.maxX;
      if (rb.maxY > cMaxY) cMaxY = rb.maxY;
    }

    if (polys.length === 0) continue;
    countries.push({
      iso, name,
      bbox: [
        Number(cMinX.toFixed(4)), Number(cMinY.toFixed(4)),
        Number(cMaxX.toFixed(4)), Number(cMaxY.toFixed(4)),
      ],
      polys,
    });
  }

  write({
    generated: new Date().toISOString(),
    version: DATASET_VERSION,
    source: 'Open country polygons, RDP-simplified for offline geocoding, plus hand-made approximate shapes',
    epsilon: EPSILON,
    countries: [...countries, ...handMadeCountries()],
  });
}

main();
