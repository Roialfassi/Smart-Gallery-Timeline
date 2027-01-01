'use strict';

/**
 * Cheap fingerprints of a catalog, for deciding whether cached results still hold.
 *
 *   photosSignature   which photos there are, and event corrections. Not favourites or
 *                     tags, so that pressing the heart never regroups the library
 *   catalogSignature  the above plus favourites, tags, clusters and albums, for
 *                     anything that depends on filters
 */

let last = null; // { db, changes, version, photos, all }

function read(db) {
  // Counting rows takes tens of milliseconds in a large library, so skip it while
  // SQLite reports that nothing was written, by us or by another program.
  const changes = db.prepare('SELECT total_changes()').pluck().get();
  const version = db.pragma('data_version', { simple: true });
  if (last && last.db === db && last.changes === changes && last.version === version) return last;
  // Membership sums alongside the counts: moving a tag from one photo to
  // another keeps COUNT(*) equal but changes the weighted sum.
  const r = db.prepare(`
    SELECT
      (SELECT COUNT(*) || '/' || SUM(hidden * id) || '/' || SUM(id) || '/' || SUM(mtime) || '/' || SUM(file_size)
        || '|' || SUM(favorite * id) FROM photos WHERE status='active' AND date_taken IS NOT NULL) n,
      (SELECT COUNT(*) || '/' || TOTAL(photo_id * 1000003 + tag_id)     FROM photo_tags)     nt,
      (SELECT COUNT(*) || '/' || TOTAL(photo_id * 1000003 + cluster_id) FROM photo_clusters) nc,
      (SELECT COUNT(*) || '/' || TOTAL((photo_id * 1000003.0 + position) * album_id) FROM album_photos) na,
      (SELECT COALESCE(GROUP_CONCAT(id || updated_at || name), '') FROM albums) al,
      (SELECT value FROM meta WHERE key = 'events_revision') ev,
      (SELECT value FROM meta WHERE key = 'places_revision') pl
  `).get();
  const [visible, favorites] = String(r.n).split('|'); // all null in an empty library
  const photos = `${visible}:${r.ev}:${r.pl}`;
  last = { db, changes, version, photos, all: `${photos}:${favorites}:${r.nt}:${r.nc}:${r.na}:${r.al}` };
  return last;
}

module.exports = {
  catalogSignature: (db) => read(db).all,
  photosSignature: (db) => read(db).photos,
};
