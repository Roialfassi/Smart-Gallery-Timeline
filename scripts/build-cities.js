'use strict';

/**
 * Build the offline city list used for place names and search.
 *
 *   node scripts/build-cities.js <cities15000.txt>
 *
 * Input:  GeoNames "cities15000" (https://download.geonames.org/export/dump/, CC BY 4.0)
 * Output: data/cities.json - [name, country, latitude, longitude, population in thousands]
 */

const fs = require('fs');
const path = require('path');

const OUT = path.resolve(__dirname, '..', 'data', 'cities.json');
const input = process.argv[2];
if (!input) { console.error('Usage: node scripts/build-cities.js <cities15000.txt>'); process.exit(1); }

// Everyday English names where GeoNames uses a longer or official one.
const RENAME = { 'New York City': 'New York', 'Washington': 'Washington, D.C.', 'City of London': null };
// Districts, abandoned and historical places are not what people call a city.
const SKIP = new Set(['PPLX', 'PPLH', 'PPLQ', 'PPLW']);

const cities = [];
for (const line of fs.readFileSync(input, 'utf8').split('\n')) {
  const f = line.split('\t');
  if (f.length < 15 || SKIP.has(f[7])) continue;
  const name = Object.hasOwn(RENAME, f[1]) && (f[1] !== 'Washington' || f[7] === 'PPLC') ? RENAME[f[1]] : f[1];
  if (!name) continue;
  cities.push([name, f[8], +(+f[4]).toFixed(3), +(+f[5]).toFixed(3), Math.round(Number(f[14]) / 1000)]);
}
cities.sort((a, b) => b[4] - a[4] || (a[0] < b[0] ? -1 : 1));
fs.writeFileSync(OUT, `{"version":1,"source":"GeoNames cities15000, CC BY 4.0, https://www.geonames.org","cities":[\n${cities.map((c) => JSON.stringify(c)).join(',\n')}\n]}\n`);
console.log(`${cities.length} cities, ${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB`);
