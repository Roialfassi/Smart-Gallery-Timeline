'use strict';

/*
 * Builds a reproducible benchmark library: `node scripts/bench-library.js <count> <folder>`.
 *
 * The catalog describes <count> photos over twelve years: everyday life at home, about
 * two trips a year, some favourites, tags, several cameras and photos without a location.
 * The same count always gives the same library.
 *
 * Pictures are drawn once (240 different ones, with real grid thumbnails) and shared,
 * because the browser fetches and decodes every tile separately anyway. The original
 * files are not created: opening a photo full-size falls back to its thumbnail.
 */

const fs = require('fs');
const path = require('path');

const PICTURES = 240;
const TRIPS = [
  ['Rome', 'IT', 41.9, 12.49], ['Florence', 'IT', 43.77, 11.25], ['Tokyo', 'JP', 35.68, 139.7], ['Kyoto', 'JP', 35.01, 135.77],
  ['Paris', 'FR', 48.86, 2.34], ['London', 'GB', 51.5, -0.12], ['New York', 'US', 40.75, -73.98], ['Barcelona', 'ES', 41.39, 2.17],
  ['Reykjavik', 'IS', 64.14, -21.94], ['Bangkok', 'TH', 13.75, 100.5], ['Sydney', 'AU', -33.87, 151.21], ['Lisbon', 'PT', 38.72, -9.14],
];
const CAMERAS = [['Apple', 'iPhone 12'], ['Apple', 'iPhone 15 Pro'], ['Canon', 'Canon EOS R5'], ['Google', 'Pixel 8']];
const SHAPES = [[4032, 3024], [3024, 4032], [6000, 4000], [4000, 2250], [3000, 3000]];
const TAGS = ['beach', 'family', 'food', 'birthday', 'sunset', 'dog', 'garden', 'school'];

/** mulberry32: small, fast and the same everywhere. */
function rng(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function drawPictures(dir) {
  const sharp = require('sharp');
  const { thumbFile } = require('../src/services/thumbnails');
  const jobs = Array.from({ length: PICTURES }, (_, i) => i);
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (jobs.length) {
      const i = jobs.pop();
      const [w, h] = SHAPES[i % SHAPES.length];
      const k = 400 / Math.max(w, h);
      const [tw, th] = [Math.round(w * k), Math.round(h * k)];
      const hue = (i * 47) % 360;
      // Fine noise makes the files as heavy to decode as real photographs.
      const noise = await sharp({ create: { width: tw, height: th, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 22 } } }).png().toBuffer();
      const scene = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${tw}" height="${th}">
        <defs><linearGradient id="s" x2="0" y2="1"><stop stop-color="hsl(${hue},55%,72%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360},50%,45%)"/></linearGradient></defs>
        <rect width="100%" height="100%" fill="url(#s)"/><circle cx="${tw * 0.7}" cy="${th * 0.28}" r="${th * 0.08}" fill="#fff8"/>
        <path d="M0 ${th * 0.75} Q${tw * 0.3} ${th * (0.4 + (i % 5) / 20)} ${tw * 0.55} ${th * 0.7} T${tw} ${th * 0.6} V${th} H0Z" fill="hsl(${(hue + 120) % 360},30%,28%)"/></svg>`);
      const jpg = await sharp(scene).composite([{ input: noise, blend: 'soft-light' }]).jpeg({ quality: 75 }).toBuffer();
      fs.writeFileSync(thumbFile(hashOf(i), 'GRID', 1), jpg);
    }
  }));
  return dir;
}
const hashOf = (i) => i.toString(16).padStart(64, 'b');

async function build(count, base) {
  const project = require('../src/services/project');
  const { getDb } = require('../src/db/database');
  if (project.isProject(base)) {
    project.openProject(base);
    const have = getDb().prepare('SELECT COUNT(*) FROM photos').pluck().get();
    if (have === count) return;
    throw new Error(`${base} already holds a different library`);
  }
  project.createProject({ baseDir: base, name: `Benchmark ${count.toLocaleString('en')}` });
  const db = getDb();
  await drawPictures(base);
  const random = rng(20260101);
  const start = Date.UTC(2014, 0, 1);
  const days = 12 * 365;
  const perDay = count / days;
  const insert = db.prepare(`INSERT INTO photos (directory_id, file_path, file_name, folder_name, file_size, mtime, content_hash, format,
      date_taken, tz_offset, date_source, date_local, country_code, city, latitude, longitude, camera_make, camera_model, orientation, width, height, favorite, added_at)
    VALUES (1, ?, ?, ?, 3000000, 1, ?, 'jpg', ?, '+00:00', 'exif', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`);
  const thumb = db.prepare("INSERT INTO thumbnail_cache (photo_id, size_type, file_path, created_at, last_accessed_at, bytes) VALUES (?, 'GRID', ?, ?, ?, 20000)");
  const tagLink = db.prepare("INSERT OR IGNORE INTO photo_tags (photo_id, tag_id, source) VALUES (?, ?, 'manual')");
  db.transaction(() => {
    db.prepare("INSERT INTO directories (id, path, status) VALUES (1, ?, 'idle')").run(path.resolve(base));
    TAGS.forEach((t, i) => db.prepare("INSERT INTO tags (id, name, type) VALUES (?, ?, 'manual')").run(i + 1, t));
    let id = 0;
    for (let day = 0; day < days && id < count; day++) {
      const half = Math.floor(day / 182);
      const trip = day % 182 >= 100 && day % 182 < 108 ? TRIPS[half % TRIPS.length] : null;
      const due = Math.round((day + 1) * perDay) - Math.round(day * perDay);
      const at = new Date(start + day * 86400000);
      const year = at.getUTCFullYear();
      for (let k = 0; k < due && id < count; k++) {
        id++;
        const t = new Date(at.getTime() + (8 + (14 * (k + random())) / due) * 3600000).toISOString();
        const located = random() < 0.85;
        const [city, cc, lat, lon] = trip || ['Tel Aviv', 'IL', 32.08, 34.78];
        const [make, model] = CAMERAS[Math.min(3, Math.floor((year - 2014) / 3))];
        const picture = Math.floor(random() * PICTURES);
        const [w, h] = SHAPES[picture % SHAPES.length];
        const folder = trip ? `${city} ${year}` : `${year}-${t.slice(5, 7)}`;
        const name = `IMG_${String(id).padStart(6, '0')}.jpg`;
        insert.run(path.join(base, folder, name), name, folder, hashOf(picture), t, t.slice(0, 19), located ? cc : null, located ? city : null,
          located ? lat + (random() - 0.5) / 20 : null, located ? lon + (random() - 0.5) / 20 : null, make, model, w, h,
          random() < 0.03 ? 1 : 0, t);
        thumb.run(id, `${hashOf(picture)}_o1_GRID.jpg`, t, t);
        if (random() < 0.2) tagLink.run(id, 1 + Math.floor(random() * TAGS.length));
      }
    }
  })();
  require('../src/services/rollups').rebuildAll();
  db.pragma('wal_checkpoint(TRUNCATE)');
}

module.exports = { build };

if (require.main === module) {
  const [count, base] = process.argv.slice(2);
  if (!Number(count) || !base) { console.error('Usage: node scripts/bench-library.js <count> <folder>'); process.exit(1); }
  const t0 = Date.now();
  build(Number(count), path.resolve(base)).then(() => {
    require('../src/services/project').closeProject();
    console.log(`${count} photos in ${base} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }).catch((e) => { console.error(e); process.exit(1); });
}
