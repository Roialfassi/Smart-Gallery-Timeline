'use strict';

const { getDb } = require('./database');

/**
 * Groups of active photos with identical image content. Read-only: deciding what
 * to do with a duplicate is up to the user.
 *
 * Paged by content hash: pass the returned `nextCursor` to get the next page; it
 * is null on the last one. Within a group the oldest entry comes first.
 * @returns {{groups: {hash:string, count:number, reclaimableBytes:number, photos:object[]}[], nextCursor: string|null}}
 */
function findDuplicateGroups({ limit = 50, cursor = null } = {}) {
  const db = getDb();
  const size = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 50));
  const hashes = db.prepare(`
    SELECT content_hash FROM photos
    WHERE status = 'active' AND content_hash > ?
    GROUP BY content_hash HAVING COUNT(*) > 1
    ORDER BY content_hash LIMIT ?`).pluck().all(cursor || '', size + 1);
  const members = db.prepare(`
    SELECT id, file_path, file_name, folder_name, file_size, format, width, height,
           date_taken, date_local, favorite, hidden, added_at, content_hash, orientation
    FROM photos WHERE status = 'active' AND content_hash = ? ORDER BY id`);
  const groups = hashes.slice(0, size).map((hash) => {
    const photos = members.all(hash);
    const sizes = photos.map((p) => p.file_size);
    return {
      hash, count: photos.length, reclaimableBytes: sizes.reduce((a, b) => a + b, 0) - Math.max(...sizes), photos,
    };
  });
  return { groups, nextCursor: hashes.length > size ? groups[groups.length - 1].hash : null };
}

module.exports = { findDuplicateGroups };
