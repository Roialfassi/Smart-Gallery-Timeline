'use strict';

const path = require('path');
const { getDb } = require('../db/database');
const config = require('../config');
const runtimePaths = require('../runtime-paths');
const { writeTagsToJpeg } = require('../services/exifwriter');
const { parseTagInput } = require('../services/keywords');

/**
 * Tag edits. The catalog is the source of truth: a tag change is saved there
 * first, and copying it into the photo file is a separate, opt-in step whose
 * failure is reported without undoing the saved tag.
 */

function fail(errorCode, message, status) {
  return Object.assign(new Error(message), { errorCode, status });
}

function findPhoto(id) {
  const photo = getDb().prepare('SELECT * FROM photos WHERE id = ?').get(id);
  if (!photo) throw fail('PATH_NOT_FOUND', 'Photo not found', 404);
  return photo;
}

/** Copy the user's own tags into the file. Folder-derived tags stay in the app. */
function syncToFile(photo, removeTags) {
  const db = getDb();
  if (!config.formats.WRITEBACK.includes(`.${String(photo.format || '').toLowerCase()}`)) {
    return { wroteBack: false, writeError: { errorCode: 'INVALID_IMAGE_FORMAT', message: 'Only JPEG files can store tags inside the file.' } };
  }
  const names = db.prepare(
    "SELECT t.name FROM tags t JOIN photo_tags pt ON pt.tag_id = t.id WHERE pt.photo_id = ? AND pt.source = 'manual' ORDER BY t.name"
  ).all(photo.id).map((r) => r.name);
  try {
    const r = writeTagsToJpeg(photo.file_path, names, {
      expectedHash: photo.content_hash || undefined,
      removeTags,
      // The untouched original, kept once, before the first change to a file.
      backupDir: path.join(runtimePaths.paths().cacheDir, 'originals'),
      backupKey: photo.id,
    });
    // Keep the catalog in step so the next scan does not see an outside edit.
    db.prepare('UPDATE photos SET file_size = ?, mtime = ? WHERE id = ?').run(r.file_size, r.mtime, photo.id);
    return { wroteBack: true, writeError: null };
  } catch (e) {
    return { wroteBack: false, writeError: { errorCode: e.errorCode || 'INTERNAL_ERROR', message: e.message } };
  }
}

/**
 * @param {number} photoId
 * @param {string} input one tag, or several separated by commas
 * @param {{writeback?:boolean, source?:string}} [options] `source: 'automatic'`
 *        is only for undoing the removal of a folder tag
 */
function addTags(photoId, input, { writeback = false, source = 'manual' } = {}) {
  const db = getDb();
  const names = parseTagInput(input);
  if (!names.length) throw fail('VALIDATION_ERROR', 'Type a tag name first.', 400);
  const photo = findPhoto(photoId);
  const origin = source === 'automatic' ? 'automatic' : 'manual';
  db.transaction(() => {
    for (const name of names) {
      db.prepare('INSERT INTO tags (name, type) VALUES (?, ?) ON CONFLICT(name) DO NOTHING').run(name, origin);
      const { id } = db.prepare('SELECT id FROM tags WHERE name = ?').get(name);
      // A user's tag wins over a folder tag, never the other way round.
      db.prepare(
        'INSERT INTO photo_tags (photo_id, tag_id, source) VALUES (?, ?, ?) ' +
        "ON CONFLICT(photo_id, tag_id) DO UPDATE SET source = CASE WHEN excluded.source = 'manual' THEN 'manual' ELSE source END"
      ).run(photoId, id, origin);
      db.prepare('DELETE FROM photo_tag_suppressions WHERE photo_id = ? AND tag_id = ?').run(photoId, id);
    }
  })();
  return { names, ...(writeback ? syncToFile(photo, []) : { wroteBack: false, writeError: null }) };
}

function removeTag(photoId, tagId, { writeback = false } = {}) {
  const db = getDb();
  const photo = findPhoto(photoId);
  const link = db.prepare(
    'SELECT t.name, pt.source FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.photo_id = ? AND pt.tag_id = ?'
  ).get(photoId, tagId);
  if (!link) return { wroteBack: false, writeError: null };
  db.transaction(() => {
    db.prepare('DELETE FROM photo_tags WHERE photo_id = ? AND tag_id = ?').run(photoId, tagId);
    // Remember the choice even for the user's own tag: the folder may produce
    // the same word, and the next scan would otherwise bring it back.
    db.prepare('INSERT OR IGNORE INTO photo_tag_suppressions (photo_id, tag_id) VALUES (?, ?)').run(photoId, tagId);
  })();
  return writeback ? syncToFile(photo, [link.name]) : { wroteBack: false, writeError: null };
}

/**
 * Add and remove tags on many photos at once. Only the catalog changes; writing tags
 * into files stays a choice made photo by photo.
 */
function bulkEdit(photoIds, { add = [], remove = [] } = {}) {
  const db = getDb();
  const names = (list) => [...new Set((Array.isArray(list) ? list : [list]).flatMap((t) => parseTagInput(String(t))))];
  const adding = names(add);
  const removing = names(remove).filter((n) => !adding.includes(n));
  if (!adding.length && !removing.length) throw fail('VALIDATION_ERROR', 'Type a tag name first.', 400);
  const ids = JSON.stringify(photoIds);
  db.transaction(() => {
    for (const name of adding) {
      db.prepare("INSERT INTO tags (name, type) VALUES (?, 'manual') ON CONFLICT(name) DO NOTHING").run(name);
      const { id } = db.prepare('SELECT id FROM tags WHERE name = ?').get(name);
      db.prepare(`INSERT INTO photo_tags (photo_id, tag_id, source)
        SELECT id, ?, 'manual' FROM photos WHERE id IN (SELECT value FROM json_each(?))
        ON CONFLICT(photo_id, tag_id) DO UPDATE SET source = 'manual'`).run(id, ids);
      db.prepare('DELETE FROM photo_tag_suppressions WHERE tag_id = ? AND photo_id IN (SELECT value FROM json_each(?))').run(id, ids);
    }
    for (const name of removing) {
      const tag = db.prepare('SELECT id FROM tags WHERE name = ?').get(name);
      if (!tag) continue;
      db.prepare(`INSERT OR IGNORE INTO photo_tag_suppressions (photo_id, tag_id)
        SELECT photo_id, tag_id FROM photo_tags WHERE tag_id = ? AND photo_id IN (SELECT value FROM json_each(?))`).run(tag.id, ids);
      db.prepare('DELETE FROM photo_tags WHERE tag_id = ? AND photo_id IN (SELECT value FROM json_each(?))').run(tag.id, ids);
    }
  })();
  return { added: adding, removed: removing };
}

/** Tags used on these photos with how many carry each, most common first. */
function tagsOf(photoIds) {
  return getDb().prepare(`SELECT t.name, COUNT(*) count FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id
    WHERE pt.photo_id IN (SELECT value FROM json_each(?)) GROUP BY t.id ORDER BY count DESC, t.name LIMIT 60`).all(JSON.stringify(photoIds));
}

module.exports = { addTags, removeTag, bulkEdit, tagsOf };
