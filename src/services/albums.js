'use strict';

const { getDb } = require('../db/database');

/** Albums: named, ordered selections of photos. They never copy or move a file. */

const NAME_MAX = 120;
const fail = (errorCode, message, status = 400) => Object.assign(new Error(message), { errorCode, status });
const VISIBLE = "p.status = 'active' AND p.hidden = 0 AND p.date_taken IS NOT NULL";

function cleanName(name) {
  const text = String(name || '').trim().slice(0, NAME_MAX);
  if (!text) throw fail('VALIDATION_ERROR', 'Give the album a name.');
  return text;
}

function find(id) {
  const album = getDb().prepare('SELECT * FROM albums WHERE id = ?').get(Number(id));
  if (!album) throw fail('PATH_NOT_FOUND', 'That album no longer exists.', 404);
  return album;
}

const touch = (db, id) => db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), id);

function list() {
  return getDb().prepare(`
    SELECT a.id, a.name, a.created_at, a.updated_at, COUNT(p.id) count,
      MIN(p.date_local) start, MAX(p.date_local) end,
      COALESCE((SELECT id FROM photos c WHERE c.id = a.cover_photo_id AND c.status = 'active'),
        (SELECT ap2.photo_id FROM album_photos ap2 JOIN photos p ON p.id = ap2.photo_id
         WHERE ap2.album_id = a.id AND ${VISIBLE} ORDER BY ap2.position LIMIT 1)) coverPhotoId
    FROM albums a LEFT JOIN album_photos ap ON ap.album_id = a.id LEFT JOIN photos p ON p.id = ap.photo_id AND ${VISIBLE}
    GROUP BY a.id ORDER BY a.updated_at DESC, a.id DESC`).all();
}

/** The album with its photo ids and shapes in album order, ready for the photo grid. */
function layout(id) {
  const album = find(id);
  const { shape } = require('./grouping');
  const photos = getDb().prepare(`
    SELECT p.id, p.width, p.height, p.favorite FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
    WHERE ap.album_id = ? AND ${VISIBLE} ORDER BY ap.position, p.date_taken, p.id`).all(album.id);
  return {
    album: list().find((a) => a.id === album.id),
    total: photos.length,
    ids: photos.map((p) => p.id),
    shapes: photos.map(shape),
    favorites: photos.filter((p) => p.favorite).map((p) => p.id),
  };
}

/** Append photos that are not in the album yet, keeping the given order. Returns how many were new. */
function add(id, photoIds) {
  const db = getDb();
  const album = find(id);
  return db.transaction(() => {
    let position = db.prepare('SELECT COALESCE(MAX(position), 0) FROM album_photos WHERE album_id = ?').pluck().get(album.id);
    const put = db.prepare('INSERT OR IGNORE INTO album_photos (album_id, photo_id, position) SELECT ?, id, ? FROM photos WHERE id = ?');
    let added = 0;
    for (const photoId of photoIds) added += put.run(album.id, ++position, photoId).changes;
    if (added) touch(db, album.id);
    return added;
  })();
}

function create(name, photoIds = []) {
  const db = getDb();
  const now = new Date().toISOString();
  const text = cleanName(name);
  const id = Number(db.prepare('INSERT INTO albums (name, created_at, updated_at) VALUES (?, ?, ?)').run(text, now, now).lastInsertRowid);
  const added = photoIds.length ? add(id, photoIds) : 0;
  return { id, name: text, added };
}

function update(id, { name, coverPhotoId }) {
  const db = getDb();
  const album = find(id);
  if (name !== undefined) db.prepare('UPDATE albums SET name = ? WHERE id = ?').run(cleanName(name), album.id);
  if (coverPhotoId !== undefined) {
    const inside = db.prepare('SELECT 1 FROM album_photos WHERE album_id = ? AND photo_id = ?').get(album.id, Number(coverPhotoId));
    if (!inside) throw fail('VALIDATION_ERROR', 'Choose a cover from the photos in this album.');
    db.prepare('UPDATE albums SET cover_photo_id = ? WHERE id = ?').run(Number(coverPhotoId), album.id);
  }
  touch(db, album.id);
}

/** Take photos out of the album. The photos themselves stay in the library. */
function removePhotos(id, photoIds) {
  const db = getDb();
  const album = find(id);
  const { changes } = db.prepare('DELETE FROM album_photos WHERE album_id = ? AND photo_id IN (SELECT value FROM json_each(?))')
    .run(album.id, JSON.stringify(photoIds));
  if (changes) touch(db, album.id);
  return changes;
}

/** Put the album in the given order. Photos not mentioned keep their order, after the others. */
function reorder(id, photoIds) {
  const db = getDb();
  const album = find(id);
  db.transaction(() => {
    const current = db.prepare('SELECT photo_id FROM album_photos WHERE album_id = ? ORDER BY position').pluck().all(album.id);
    const inside = new Set(current);
    const wanted = [...new Set(photoIds)].filter((p) => inside.has(p));
    const moved = new Set(wanted);
    const set = db.prepare('UPDATE album_photos SET position = ? WHERE album_id = ? AND photo_id = ?');
    [...wanted, ...current.filter((p) => !moved.has(p))].forEach((p, i) => set.run(i + 1, album.id, p));
    touch(db, album.id);
  })();
}

/** Delete the album only; its photos stay. */
function remove(id) {
  const album = find(id);
  getDb().prepare('DELETE FROM albums WHERE id = ?').run(album.id);
}

module.exports = { list, layout, create, update, add, removePhotos, reorder, remove };
