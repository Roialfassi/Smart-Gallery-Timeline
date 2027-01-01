'use strict';

const fs = require('fs');
const path = require('path');
const { getMeta, setMeta } = require('./database');
const { below, samePath } = require('./paths');

/**
 * Keeps a catalog attached to its photos when the project folder is moved,
 * copied, renamed or appears under another drive letter. Stored paths are
 * absolute, so they are rewritten on open, before anything else reads them.
 */

const CHUNK = 2000;
const SAMPLE = 50;

/** Columns describing the file itself, as opposed to what the user added to it. */
const FILE_COLUMNS = [
  'directory_id', 'file_path', 'file_name', 'folder_name', 'file_size', 'mtime', 'content_hash',
  'format', 'writable', 'date_taken', 'tz_offset', 'date_source', 'date_local', 'tz_source',
  'country_code', 'city', 'latitude', 'longitude', 'altitude', 'camera_make', 'camera_model',
  'orientation', 'width', 'height',
];

/** What the user can correct (services/corrections.js), by the column that says they did. */
const SAID = {
  placed: ['latitude', 'longitude', 'country_code', 'city'],
  dated: ['date_taken', 'date_local', 'tz_offset', 'tz_source', 'date_source'],
};
const RECORDED = [...SAID.placed, ...SAID.dated].join(', ');

/**
 * Fold two rows for the same photo into one. The older row (lower id) survives
 * with everything the user added to either; `fileFrom` names the row whose file
 * details are current. A new table holding user work per photo must be added here.
 */
function mergePhotos(db, a, b, fileFrom) {
  const keep = Math.min(a, b);
  const drop = Math.max(a, b);
  const ids = { keep, drop };
  const file = db.prepare('SELECT * FROM photos WHERE id = ?').get(fileFrom);
  const recorded = db.prepare('SELECT * FROM photo_recorded WHERE photo_id = ?').get(fileFrom);
  const both = [keep, drop].map((id) => db.prepare('SELECT * FROM photos WHERE id = ?').get(id));
  const run = (sql) => db.prepare(sql).run(ids);

  run(`INSERT INTO photo_tags (photo_id, tag_id, source)
       SELECT @keep, tag_id, source FROM photo_tags WHERE photo_id = @drop
       ON CONFLICT(photo_id, tag_id) DO UPDATE SET source = 'manual' WHERE excluded.source = 'manual'`);
  run(`INSERT OR IGNORE INTO photo_tag_suppressions (photo_id, tag_id)
       SELECT @keep, tag_id FROM photo_tag_suppressions WHERE photo_id = @drop`);
  run(`DELETE FROM photo_tag_suppressions WHERE photo_id = @keep AND tag_id IN
       (SELECT tag_id FROM photo_tags WHERE photo_id = @keep AND source = 'manual')`);
  run(`INSERT OR IGNORE INTO album_photos (album_id, photo_id, position)
       SELECT album_id, @keep, position FROM album_photos WHERE photo_id = @drop`);
  run(`INSERT OR IGNORE INTO photo_clusters (photo_id, cluster_id)
       SELECT @keep, cluster_id FROM photo_clusters WHERE photo_id = @drop`);
  run(`INSERT OR IGNORE INTO event_edits (photo_id, kind, step, from_at)
       SELECT @keep, kind, step, from_at FROM event_edits WHERE photo_id = @drop`);
  run(`INSERT INTO event_meta (photo_id, step, title, cover_photo_id, start_at, end_at)
       SELECT @keep, step, title, cover_photo_id, start_at, end_at FROM event_meta WHERE photo_id = @drop
       ON CONFLICT(photo_id, step) DO UPDATE SET title = COALESCE(title, excluded.title),
         cover_photo_id = COALESCE(cover_photo_id, excluded.cover_photo_id)`);
  run('UPDATE event_meta SET cover_photo_id = @keep WHERE cover_photo_id = @drop');
  run('UPDATE albums SET cover_photo_id = @keep WHERE cover_photo_id = @drop');
  run(`UPDATE photos SET
         favorite = (SELECT MAX(favorite) FROM photos WHERE id IN (@keep, @drop)),
         hidden   = (SELECT MAX(hidden)   FROM photos WHERE id IN (@keep, @drop)),
         added_at = (SELECT MIN(added_at) FROM photos WHERE id IN (@keep, @drop)),
         status   = (SELECT MIN(status)   FROM photos WHERE id IN (@keep, @drop))
       WHERE id = @keep`); // 'active' sorts before 'missing'
  run('DELETE FROM photos WHERE id = @drop');
  db.prepare(`UPDATE photos SET ${FILE_COLUMNS.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @keep`)
    .run({ ...file, ...recorded, keep });
  // Where and when the user said it was taken, on top of what the file says.
  db.prepare('DELETE FROM photo_recorded WHERE photo_id = ?').run(keep);
  db.prepare('UPDATE photos SET placed = 0, dated = 0 WHERE id = ?').run(keep);
  const said = Object.keys(SAID).map((flag) => [flag, both.find((p) => p[flag])]).filter(([, p]) => p);
  if (said.length) db.prepare(`INSERT INTO photo_recorded (photo_id, ${RECORDED}) SELECT id, ${RECORDED} FROM photos WHERE id = ?`).run(keep);
  for (const [flag, p] of said) db.prepare(`UPDATE photos SET ${flag} = 1, ${SAID[flag].map((c) => `${c} = @${c}`).join(', ')} WHERE id = @keep`).run({ ...p, keep });
  return keep;
}

/** Point a directory row at `newPath`, folding it into an existing row for that path. */
function moveDirectory(db, id, newPath) {
  const existing = db.prepare('SELECT id FROM directories WHERE path = ? AND id <> ?').get(newPath, id);
  if (!existing) {
    db.prepare('UPDATE directories SET path = ? WHERE id = ?').run(newPath, id);
    return;
  }
  // Photos must be handed over first: deleting a directory deletes its photos.
  db.prepare('UPDATE photos SET directory_id = ? WHERE directory_id = ?').run(existing.id, id);
  db.prepare('DELETE FROM directories WHERE id = ?').run(id);
}

/**
 * Rewrite every photo path below `oldBase` to sit below `newBase`. When the new
 * path already has a row (an older build indexed the moved folder a second time)
 * the two are merged if their content matches. Otherwise the old row is kept,
 * marked missing, so that its tags can still be claimed by content later.
 */
function rebasePhotos(db, oldBase, newBase, directoryId, stats) {
  const relative = below(oldBase);
  const nested = below(oldBase)(newBase) !== null && !samePath(oldBase, newBase);

  db.exec(`DROP TABLE IF EXISTS temp.relocating;
           CREATE TEMP TABLE relocating (id INTEGER PRIMARY KEY, new_path TEXT NOT NULL, top INTEGER NOT NULL)`);
  const plan = db.prepare('INSERT INTO relocating (id, new_path, top) VALUES (?, ?, ?)');
  const page = db.prepare(
    `SELECT id, file_path FROM photos WHERE id > @after ${directoryId ? 'AND directory_id = @directoryId' : ''}
     ORDER BY id LIMIT ${CHUNK}`);
  for (let after = 0; ;) {
    const rows = page.all(directoryId ? { after, directoryId } : { after });
    if (!rows.length) break;
    after = rows[rows.length - 1].id;
    for (const row of rows) {
      const rel = relative(row.file_path);
      if (!rel || !rel.length) continue;
      const target = path.join(newBase, ...rel);
      if (target !== row.file_path) plan.run(row.id, target, rel.length === 1 ? 1 : 0);
    }
  }
  // When the new folder lies inside the old one, a new path can equal another
  // row's old path. Move everything out of the way first.
  if (nested) db.exec("UPDATE photos SET file_path = char(1) || id WHERE id IN (SELECT id FROM relocating)");

  const occupant = db.prepare('SELECT id, content_hash FROM photos WHERE file_path = ?');
  const contentOf = db.prepare('SELECT content_hash FROM photos WHERE id = ?');
  const setPath = db.prepare('UPDATE photos SET file_path = ? WHERE id = ?');
  const setMissing = db.prepare("UPDATE photos SET status = 'missing' WHERE id = ?");
  const nextPlanned = db.prepare(`SELECT id, new_path FROM relocating WHERE id > ? ORDER BY id LIMIT ${CHUNK}`);
  for (let after = 0; ;) {
    const rows = nextPlanned.all(after);
    if (!rows.length) break;
    after = rows[rows.length - 1].id;
    for (const { id, new_path: target } of rows) {
      const twin = occupant.get(target);
      if (!twin) {
        setPath.run(target, id);
        stats.rebased++;
        continue;
      }
      const { content_hash: hash } = contentOf.get(id);
      if (hash && hash === twin.content_hash) {
        mergePhotos(db, id, twin.id, twin.id);
        stats.merged++;
      } else {
        if (nested) setPath.run(`${target} (replaced ${id})`, id);
        setMissing.run(id);
        stats.unmatched++;
      }
    }
  }

  // Photos directly in the base folder are named after it.
  const renamed = db.prepare(
    `UPDATE photos SET folder_name = @name
     WHERE id IN (SELECT id FROM relocating WHERE top = 1) AND folder_name IS NOT @name`
  ).run({ name: path.basename(newBase) }).changes;
  if (renamed) setMeta(db, 'folder_tags_dirty', '1');
  db.exec('DROP TABLE temp.relocating');
}

/**
 * Is `oldBase` an earlier location of the project now at `newBase`? Catalogs from
 * before base_dir was recorded only say which folders were scanned. It counts if
 * a sampled photo is found, same relative path and size, in the new location, or
 * if the old folder can no longer be reached at all.
 */
function isEarlierLocation(db, dir, newBase) {
  const relative = below(dir.path);
  const rows = db.prepare(
    `SELECT file_path, file_size FROM photos WHERE directory_id = ? ORDER BY status, id LIMIT ${SAMPLE}`
  ).all(dir.id);
  for (const row of rows) {
    const rel = relative(row.file_path);
    if (!rel || !rel.length) continue;
    try {
      if (fs.statSync(path.join(newBase, ...rel)).size === row.file_size) return true;
    } catch (_) { /* not there */ }
  }
  return !fs.existsSync(dir.path);
}

/**
 * Attach the catalog to `baseDir`. Runs in one transaction and returns
 * { rebased, merged, unmatched }, all zero when nothing had moved.
 */
function relocate(db, baseDir) {
  const stats = { rebased: 0, merged: 0, unmatched: 0 };
  const recorded = getMeta(db, 'base_dir');
  if (recorded === baseDir) return stats;

  db.transaction(() => {
    const dirs = db.prepare('SELECT id, path FROM directories ORDER BY id').all();
    if (recorded) {
      rebasePhotos(db, recorded, baseDir, null, stats);
      const relative = below(recorded);
      for (const dir of dirs) {
        const rel = relative(dir.path);
        if (rel) moveDirectory(db, dir.id, rel.length ? path.join(baseDir, ...rel) : baseDir);
      }
    } else {
      const current = below(baseDir);
      for (const dir of dirs) {
        if (dir.path === baseDir) continue;
        const inside = current(dir.path);
        if (inside && inside.length) continue; // a subfolder that was scanned on its own
        if (!inside && !isEarlierLocation(db, dir, baseDir)) continue;
        rebasePhotos(db, dir.path, baseDir, dir.id, stats);
        moveDirectory(db, dir.id, baseDir);
      }
    }
    if (stats.merged || stats.unmatched) setMeta(db, 'rollups_dirty', '1');
    setMeta(db, 'base_dir', baseDir);
  }).immediate();
  return stats;
}

module.exports = { relocate, mergePhotos };
