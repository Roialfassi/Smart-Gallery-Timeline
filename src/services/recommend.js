'use strict';

const path = require('path');
const { getDb } = require('../db/database');
const config = require('../config');

/**
 * Weighted tag recommendation engine (plan/features.md Section 4).
 *
 * Each signal is the share of a photo's peers that carry the tag:
 *   spatial:  photos within TAG_SUGGESTION_RADIUS_METERS     w = 0.5
 *   temporal: photos within TEMPORAL_WINDOW_HOURS            w = 0.3
 *   folder:   photos directly in the same directory          w = 0.2
 *
 * The score is the weighted average over the signals that have any peers, so a
 * photo without GPS or a date is judged on what is known about it. Folder-derived
 * tags count for AUTOMATIC_LINK_WEIGHT of a tag somebody chose.
 *
 * Tags scoring above RECOMMENDATION_THRESHOLD are returned as chips.
 */

const {
  WEIGHT_SPATIAL, WEIGHT_TEMPORAL, WEIGHT_FOLDER, TEMPORAL_WINDOW_HOURS, RECOMMENDATION_THRESHOLD,
} = config.tagging;
const AUTOMATIC_LINK_WEIGHT = 0.3;
const MAX_RESULTS = 12;
const EARTH_RADIUS_M = 6371000;
const METERS_PER_DEGREE = (Math.PI / 180) * EARTH_RADIUS_M;

/** Peers within the suggestion radius: an indexed box, then exact distance. */
function spatialSignal(p) {
  if (p.latitude == null || p.longitude == null) return null;
  const radius = config.spatial.TAG_SUGGESTION_RADIUS_METERS;
  const dLat = (radius / METERS_PER_DEGREE) * 1.01;
  const cos = Math.cos((p.latitude * Math.PI) / 180);
  const dLon = cos > 0.001 ? dLat / cos : 360;
  return {
    where: `p.latitude BETWEEN @lat - @dLat AND @lat + @dLat
      AND (abs(p.longitude - @lon) <= @dLon OR abs(p.longitude - @lon) >= 360 - @dLon)
      AND 2 * ${EARTH_RADIUS_M} * asin(min(1, sqrt(
        pow(sin(radians(p.latitude - @lat) / 2), 2)
        + cos(radians(@lat)) * cos(radians(p.latitude)) * pow(sin(radians(p.longitude - @lon) / 2), 2)
      ))) <= @radius`,
    params: { lat: p.latitude, lon: p.longitude, dLat, dLon, radius },
  };
}

/** Peers taken around the same time. Stored dates are ISO UTC, so text order is time order. */
function temporalSignal(p) {
  const t = p.date_taken ? Date.parse(p.date_taken) : NaN;
  if (Number.isNaN(t)) return null;
  const windowMs = TEMPORAL_WINDOW_HOURS * 3600 * 1000;
  return {
    where: 'p.date_taken BETWEEN @from AND @to',
    params: { from: new Date(t - windowMs).toISOString(), to: new Date(t + windowMs).toISOString() },
  };
}

/** Peers directly in the same directory (not merely one with the same name). */
function folderSignal(p) {
  const file = p.file_path;
  const cut = Math.max(file.lastIndexOf(path.sep), file.lastIndexOf('/'));
  if (cut < 0) return null;
  const sep = file[cut];
  const dir = file.slice(0, cut + 1);
  return {
    // The range uses the unique file_path index; instr() excludes subfolders.
    where: `p.file_path >= @dir AND p.file_path < @dirEnd
      AND instr(substr(p.file_path, length(@dir) + 1), @sep) = 0`,
    params: { dir, sep, dirEnd: file.slice(0, cut) + String.fromCharCode(sep.charCodeAt(0) + 1) },
  };
}

/**
 * Suggest tags for a photo, best first.
 * @returns {Array<{id, name, type, score, breakdown:{spatial,temporal,folder},
 *   reasons:Array<{signal:'spatial'|'temporal'|'folder', count:number, total:number}>}>}
 *   `breakdown` holds the plain share per signal; `reasons` the same as counts
 *   ("7 of 9 nearby"), strongest first.
 */
function recommend(photoId) {
  const db = getDb();
  const p = db.prepare('SELECT * FROM photos WHERE id = ?').get(photoId);
  if (!p) return [];

  const visible = "p.status = 'active' AND p.id != @id" + ('hidden' in p ? ' AND p.hidden = 0' : '');
  const signals = [
    { signal: 'spatial', weight: WEIGHT_SPATIAL, query: spatialSignal(p) },
    { signal: 'temporal', weight: WEIGHT_TEMPORAL, query: temporalSignal(p) },
    { signal: 'folder', weight: WEIGHT_FOLDER, query: folderSignal(p) },
  ].filter((s) => s.query);

  const candidates = new Map(); // tag id -> { score, reasons }
  let totalWeight = 0;
  for (const { signal, weight, query } of signals) {
    const where = `${visible} AND ${query.where}`;
    const params = { id: photoId, ...query.params };
    const total = db.prepare(`SELECT COUNT(*) FROM photos p WHERE ${where}`).pluck().get(params);
    if (!total) continue;
    totalWeight += weight;
    // CROSS JOIN pins the join order: find the peers first, then their tags.
    const rows = db.prepare(
      `SELECT pt.tag_id, COUNT(*) AS count,
              SUM(CASE pt.source WHEN 'automatic' THEN ${AUTOMATIC_LINK_WEIGHT} ELSE 1 END) AS weighted
       FROM photos p CROSS JOIN photo_tags pt ON pt.photo_id = p.id
       WHERE ${where} GROUP BY pt.tag_id`
    ).all(params);
    for (const r of rows) {
      const c = candidates.get(r.tag_id) || { score: 0, reasons: [] };
      const part = weight * (r.weighted / total);
      c.score += part;
      c.reasons.push({ signal, count: r.count, total, part });
      candidates.set(r.tag_id, c);
    }
  }
  if (!candidates.size) return [];

  // Never suggest what the photo has, or a folder tag the user took off it.
  const excluded = db.prepare('SELECT tag_id FROM photo_tags WHERE photo_id = ?').pluck().all(photoId);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'photo_tag_suppressions'").get()) {
    excluded.push(...db.prepare('SELECT tag_id FROM photo_tag_suppressions WHERE photo_id = ?').pluck().all(photoId));
  }
  for (const id of excluded) candidates.delete(id);

  const tagInfo = db.prepare('SELECT name, type FROM tags WHERE id = ?');
  const results = [];
  for (const [id, c] of candidates) {
    const score = c.score / totalWeight;
    const info = score > RECOMMENDATION_THRESHOLD && tagInfo.get(id);
    if (!info) continue;
    const breakdown = { spatial: 0, temporal: 0, folder: 0 };
    for (const r of c.reasons) breakdown[r.signal] = +(r.count / r.total).toFixed(2);
    results.push({
      id, name: info.name, type: info.type, score: +score.toFixed(3), breakdown,
      reasons: c.reasons.sort((a, b) => b.part - a.part).map(({ signal, count, total }) => ({ signal, count, total })),
    });
  }
  const evidence = (r) => Math.max(...r.reasons.map((x) => x.count));
  results.sort((a, b) => b.score - a.score || evidence(b) - evidence(a) || (a.name < b.name ? -1 : 1));
  return results.slice(0, MAX_RESULTS);
}

module.exports = { recommend };
