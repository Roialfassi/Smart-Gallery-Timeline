'use strict';

/*
 * How well similar shots are put together, on photos sorted by people: INRIA Holidays.
 *   node scripts/evaluate-groups.js <folder with the photos> <model folder> <cache.json>
 * Photo names begin with the number of their scene. Scenes with odd numbers are used; the even
 * ones served to choose the limits. Only photos taken within ten minutes of each other count.
 */
const fs = require('fs');
const path = require('path');
const exifr = require('exifr');
const sharp = require('sharp');
const features = require('../src/services/analysis/features');
const curation = require('../src/services/analysis/curation');
const { createEncoder, pack } = require('../src/services/discovery/encoder');

const [, , dir, model, cache] = process.argv;
(async () => {
  const rows = cache && fs.existsSync(cache) ? JSON.parse(fs.readFileSync(cache)) : [];
  if (!rows.length) {
    const encoder = await createEncoder(model);
    for (const name of fs.readdirSync(dir).filter((n) => /\.jpg$/i.test(n) && Number(n.slice(0, 4)) % 2 === 1)) {
      const file = path.join(dir, name);
      const e = await exifr.parse(file, ['DateTimeOriginal', 'Model', 'ExifImageWidth', 'ExifImageHeight']).catch(() => null) || {};
      const f = await features.analyse(file, 'jpg');
      const small = await sharp(file, { failOn: 'none' }).rotate().resize(400, 400, { fit: 'inside' }).jpeg({ quality: 75 }).toBuffer();
      rows.push({ ...f, look: f.look.toString('base64'), vector: pack(await encoder.image(small)).toString('base64'), scene: Number(name.slice(0, 4)), content_hash: name, t: e.DateTimeOriginal ? +e.DateTimeOriginal : null, camera: e.Model, width: e.ExifImageWidth || 1600, height: e.ExifImageHeight || 1200 });
    }
    if (cache) fs.writeFileSync(cache, JSON.stringify(rows));
  }
  const photos = rows.filter((p) => p.t !== null).sort((a, b) => a.t - b.t).map((p, i) => ({ ...p, id: i + 1, look: Buffer.from(p.look, 'base64'), vector: new Int8Array(Buffer.from(p.vector, 'base64')), favorite: 0, choice: null, intended: null, latitude: null }));
  const cameras = [...new Set(photos.map((p) => p.camera))].map((c) => photos.filter((p) => p.camera === c));
  const close = (a, b) => Math.abs(a.t - b.t) < 600000;
  let pairs = 0;
  for (const l of cameras) l.forEach((a, i) => { for (const b of l.slice(i + 1)) if (a.scene === b.scene && close(a, b)) pairs++; });
  for (const [name, mode] of Object.entries(curation.MODES_OF_MATCHING)) {
    for (const content of [false, true]) {
      let right = 0; let wrong = 0; let groups = 0; let mixed = 0;
      for (const l of cameras) {
        for (const g of curation.group(content ? l : l.map((p) => ({ ...p, vector: null })), { mode })) {
          if (g.kind === 'views') continue;
          groups++;
          const before = wrong;
          g.photos.forEach((a, i) => { for (const b of g.photos.slice(i + 1)) if (close(a, b)) { if (a.scene === b.scene) right++; else wrong++; } });
          if (wrong > before) mixed++;
        }
      }
      console.log(`${name.padEnd(13)}${content ? 'with content   ' : 'outer likeness '} precision ${(100 * right / (right + wrong)).toFixed(1)}%  recall ${(100 * right / pairs).toFixed(1)}%  ${groups} groups, ${mixed} with a photo of something else`);
    }
  }
  process.exit();
})();
