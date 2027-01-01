'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');

/** Coarse outlines of the countries, from the bundled data, for maps that work without internet. */

const STEP = 0.12; // degrees, about 13 km: enough for views of a few hundred kilometres and more
let json = null;

function thin(ring) {
  const out = [];
  let last = null;
  for (const [lon, lat] of ring) {
    if (last && Math.abs(lon - last[0]) + Math.abs(lat - last[1]) < STEP) continue;
    last = [lon, lat];
    out.push([Math.round(lat * 100) / 100, Math.round(lon * 100) / 100]);
  }
  return out;
}

/** JSON text: one list of rings, [[lat, lon], …], for each country. */
function outlines() {
  if (json === null) {
    let countries = [];
    try { ({ countries } = JSON.parse(fs.readFileSync(path.join(config.paths.dataDir, 'countries.json'), 'utf8'))); } catch (_) { /* a plain ground, then */ }
    json = JSON.stringify(countries.map((c) => c.polys.map(thin).filter((r) => r.length > 3)));
  }
  return json;
}

module.exports = { outlines };
