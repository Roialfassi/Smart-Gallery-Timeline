'use strict';

// Shared set-up for the library-*.test.js files: a private temp folder and app
// cache per process, sharp-generated photos, and small shortcuts.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { after } = require('node:test');

const TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-library-')));
process.env.SGT_CACHE_DIR = path.join(TMP, 'cache');

const sharp = require('sharp');
const piexif = require('piexifjs');
const project = require('../src/services/project');
const { getDb } = require('../src/db/database');

after(() => {
  project.closeProject();
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5 });
});

let shade = 0;

/** Write a JPEG whose pixels differ from every other one, unless `seed` is given. */
async function photo(file, { seed = ++shade, width = 60, height = 40, exif } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let buf = await sharp({
    create: { width, height, channels: 3, background: { r: seed % 256, g: (seed * 7) % 256, b: (seed * 31) % 256 } },
  }).composite([{
    input: Buffer.from(`<svg width="${width}" height="${height}"><text y="20" font-size="14">${seed}</text></svg>`),
  }]).jpeg({ quality: 90 }).toBuffer();
  if (exif) buf = Buffer.from(piexif.insert(piexif.dump(exif), buf.toString('binary')), 'binary');
  fs.writeFileSync(file, buf);
  return file;
}

const orientation = (n) => ({ '0th': { [piexif.ImageIFD.Orientation]: n }, Exif: {}, GPS: {} });

let projects = 0;
function newProject(name = 'P' + ++projects) {
  const base = path.join(TMP, name);
  project.createProject({ baseDir: base, name });
  return base;
}

function tag(photoId, name, source = 'manual') {
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO tags (name, type) VALUES (?, 'manual')").run(name);
  db.prepare(`INSERT INTO photo_tags (photo_id, tag_id, source) VALUES (?, (SELECT id FROM tags WHERE name = ?), ?)`)
    .run(photoId, name, source);
}
const manualTags = (id) => getDb().prepare(
  "SELECT t.name FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.photo_id = ? AND pt.source = 'manual' ORDER BY 1"
).pluck().all(id);
const rows = (where = '1') => getDb().prepare(`SELECT * FROM photos WHERE ${where} ORDER BY id`).all();
const byName = (name) => getDb().prepare("SELECT * FROM photos WHERE file_name = ? ORDER BY status, id").get(name);

module.exports = { TMP, photo, orientation, newProject, tag, manualTags, rows, byName };
