'use strict';

const { getDb } = require('../db/database');
const config = require('../config');
const { dbscan, centroid, haversine } = require('./spatial');
const { buildFilters } = require('../api/queries');
const { placeName } = require('./naming');

/**
 * Spatial DBSCAN clustering with stable IDs (plan/architecture.md Section 8)
 * and Apriori keyword-intersection itemsets (plan/features.md Section 3B).
 */

const { JACCARD_STABLE_THRESHOLD, CENTROID_SHIFT_STABLE_METERS } = config.clustering;

const autoName = placeName; // shared place labelling (see services/naming.js)

/**
 * Compute (and persist with stable IDs) spatial clusters at a given radius.
 *
 * Clusters describe the whole catalog. Filters only narrow what is returned: a
 * filtered request never deletes, shrinks or renames a stored cluster.
 */
function computeSpatialClusters(radiusMeters, q = {}) {
  const db = getDb();
  const radius = Math.max(
    config.spatial.SPATIAL_CLUSTER_RADIUS_MIN_METERS,
    Math.min(config.spatial.SPATIAL_CLUSTER_RADIUS_MAX_METERS, Number(radiusMeters) || config.spatial.SPATIAL_CLUSTER_RADIUS_DEFAULT_METERS)
  );

  const everything = buildFilters({});
  const rows = db
    .prepare(`SELECT id, latitude AS lat, longitude AS lon, folder_name, country_code FROM photos WHERE ${everything.where} AND latitude IS NOT NULL ORDER BY id`)
    .all(everything.params);
  const { where, params } = buildFilters(q);
  const selected = where === everything.where
    ? null // no filters
    : new Set(db.prepare(`SELECT id FROM photos WHERE ${where} AND latitude IS NOT NULL`).all(params).map((r) => r.id));

  const rawClusters = dbscan(rows, radius, 2);

  // Existing clusters at this radius (for stable-ID re-association).
  const existing = new Map(db
    .prepare("SELECT * FROM clusters WHERE type = 'spatial' AND radius_meters = ? ORDER BY id")
    .all(radius)
    .map((c) => [c.id, { ...c, size: 0 }]));
  const memberOf = new Map(); // photo id -> existing cluster ids
  for (const m of db
    .prepare("SELECT pc.photo_id, pc.cluster_id FROM photo_clusters pc JOIN clusters c ON c.id = pc.cluster_id WHERE c.type = 'spatial' AND c.radius_meters = ?")
    .all(radius)) {
    existing.get(m.cluster_id).size++;
    if (!memberOf.has(m.photo_id)) memberOf.set(m.photo_id, []);
    memberOf.get(m.photo_id).push(m.cluster_id);
  }
  const usedExisting = new Set();

  const resolved = rawClusters.map((pts) => {
    const c = centroid(pts);
    const shared = new Map(); // existing cluster id -> photos in common
    for (const p of pts) for (const id of memberOf.get(p.id) || []) shared.set(id, (shared.get(id) || 0) + 1);
    let match = null, matchScore = -1;
    for (const [id, inter] of shared) {
      if (usedExisting.has(id)) continue;
      const ex = existing.get(id);
      const j = inter / (pts.length + ex.size - inter);
      const shift = haversine(c.lat, c.lon, ex.center_latitude, ex.center_longitude);
      if (j <= JACCARD_STABLE_THRESHOLD && shift >= CENTROID_SHIFT_STABLE_METERS) continue;
      // On a tie the cluster the user named wins, then the older one.
      if (j > matchScore || (j === matchScore &&
        (ex.custom_named - match.custom_named || match.id - ex.id) > 0)) { match = ex; matchScore = j; }
    }
    if (match) usedExisting.add(match.id);
    return { ids: pts.map((p) => p.id), center: c, match, members: pts };
  });

  // Persist: drop unused existing clusters of this radius, upsert matched/new,
  // and replace memberships. A cluster the user named is kept even when its photos
  // are gone for now (an unplugged drive), so the name returns with them.
  const tx = db.transaction(() => {
    for (const ex of existing.values()) {
      if (!usedExisting.has(ex.id) && !ex.custom_named) {
        db.prepare('DELETE FROM clusters WHERE id = ?').run(ex.id); // cascades photo_clusters
      }
    }
    const insCluster = db.prepare(
      "INSERT INTO clusters (name, type, radius_meters, center_latitude, center_longitude, custom_named) VALUES (?, 'spatial', ?, ?, ?, 0)"
    );
    const updCluster = db.prepare(
      'UPDATE clusters SET center_latitude = ?, center_longitude = ?, name = ? WHERE id = ?'
    );
    const clearMembers = db.prepare('DELETE FROM photo_clusters WHERE cluster_id = ?');
    const addMember = db.prepare('INSERT OR IGNORE INTO photo_clusters (photo_id, cluster_id) VALUES (?, ?)');

    for (const r of resolved) {
      let clusterId;
      let name;
      if (r.match) {
        clusterId = r.match.id;
        name = r.match.custom_named ? r.match.name : autoName(r.members);
        updCluster.run(r.center.lat, r.center.lon, name, clusterId);
        clearMembers.run(clusterId);
      } else {
        name = autoName(r.members);
        const info = insCluster.run(name, radius, r.center.lat, r.center.lon);
        clusterId = info.lastInsertRowid;
      }
      r.id = clusterId; r.name = name;
      for (const id of r.ids) addMember.run(id, clusterId);
    }
  });
  tx();

  // Response: only the photos the filters select, and clusters that have any.
  const shown = resolved
    .map((r) => (selected ? { ...r, members: r.members.filter((m) => selected.has(m.id)) } : r))
    .filter((r) => r.members.length)
    .map((r) => ({ ...r, ids: r.members.map((m) => m.id) }));
  return {
    radius,
    count: shown.length,
    clusters: shown
      .map((r) => ({
        id: r.id,
        name: r.name,
        center: r.center,
        radius,
        photoCount: r.ids.length,
        sampleIds: r.ids.slice(0, 4),
        countries: [...new Set(r.members.map((m) => m.country_code).filter(Boolean))],
      }))
      .sort((a, b) => b.photoCount - a.photoCount || a.id - b.id),
  };
}

/** Values present in both ascending arrays. */
function intersect(a, b) {
  const out = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j]) { out.push(a[i]); i++; j++; } else if (a[i] < b[j]) i++; else j++;
  }
  return out;
}

/**
 * Apriori keyword-intersection itemsets (sizes 2-3) above the min-support
 * threshold (default 5% of the filtered gallery). Each tag keeps the sorted list
 * of photos carrying it, so an itemset's support is one list intersection.
 */
function wordItemsets(q = {}) {
  const db = getDb();
  const { where, params } = buildFilters(q);
  const total = db.prepare(`SELECT COUNT(*) n FROM photos WHERE ${where}`).get(params).n;
  if (total === 0) return { total: 0, minSupport: 0, itemsets: [] };
  const minSupportCount = Math.max(2, Math.ceil(config.tagging.MIN_SUPPORT_TAG_INTERSECTION * total));

  // One pass over the matching links; ascending photo ids per tag.
  const byTag = new Map(); // tag id -> [photo id, ...]
  const links = db.prepare(
    `SELECT tag_id, photo_id FROM photo_tags WHERE photo_id IN (SELECT id FROM photos WHERE ${where}) ORDER BY photo_id`
  ).raw();
  for (const [tag, photo] of links.iterate(params)) {
    const list = byTag.get(tag);
    if (list) list.push(photo); else byTag.set(tag, [photo]);
  }
  const nameOf = db.prepare('SELECT name FROM tags WHERE id = ?').pluck();
  const frequent = [...byTag].filter(([, l]) => l.length >= minSupportCount)
    .map(([id, list]) => ({ name: nameOf.get(id), list }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const names = frequent.map((t) => t.name);
  const lists = frequent.map((t) => t.list);

  // Pairs, then triples i<j<k whose three pairs are all frequent.
  const pairs = new Map(); // i -> Map(j -> photo list)
  const found = [];
  for (let i = 0; i < names.length; i++) {
    const row = new Map();
    for (let j = i + 1; j < names.length; j++) {
      const both = intersect(lists[i], lists[j]);
      if (both.length < minSupportCount) continue;
      row.set(j, both);
      found.push({ items: [names[i], names[j]], count: both.length });
    }
    pairs.set(i, row);
  }
  for (const [i, row] of pairs) {
    for (const [j, both] of row) {
      for (const k of row.keys()) {
        if (k <= j || !pairs.get(j).has(k)) continue;
        const n = intersect(both, lists[k]).length;
        if (n >= minSupportCount) found.push({ items: [names[i], names[j], names[k]], count: n });
      }
    }
  }

  const itemsets = found
    .map((s) => ({ ...s, support: +(s.count / total).toFixed(3) }))
    .sort((a, b) => b.count - a.count || a.items.length - b.items.length || (a.items.join() < b.items.join() ? -1 : 1))
    .slice(0, 40);

  return { total, minSupport: +(minSupportCount / total).toFixed(3), minSupportCount, itemsets };
}

module.exports = { computeSpatialClusters, wordItemsets };
