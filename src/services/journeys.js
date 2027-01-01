'use strict';

const { getDb } = require('../db/database');
const config = require('../config');
const { haversine, unwrapLon } = require('./spatial');
const { isValidCoord } = require('./geocode');
const { buildFilters } = require('../api/queries');

/**
 * Journey track segmentation (plan/features.md Section 2), shared by the map and
 * the video export.
 *
 * Geotagged photos with a real capture time are joined in time order. The line
 * breaks when the next photo is farther than JOURNEY_SEGMENT_MAX_DISTANCE_KM
 * (80 km) or later than JOURNEY_SEGMENT_MAX_TIME_HOURS (8 h).
 */

const round6 = (n) => Math.round(n * 1e6) / 1e6;

/** Whether a photo's time is a recorded one (NULL marks pre-migration EXIF rows). */
const hasExactTime = (p) => p.date_source == null || p.date_source === 'exif' || p.date_source === 'user';

/**
 * Split photos into travel segments (pure).
 *
 * Accepts photo rows (`latitude`, `longitude`, `date_taken`) or map points (`lat`,
 * `lon`, `date`). Points without a usable position or time, or whose `date_source`
 * marks the time as an estimate, are left out. Order is time, then id, whatever
 * the input order.
 *
 * @returns {Array<{points: object[], start: string, end: string, km: number}>}
 *   `points` are copies of the inputs with `lat`/`lon` set. Across the antimeridian
 *   `lon` runs on past 180 (179.9 -> 180.1), so a line never crosses the world.
 *   One-point segments are included.
 */
function segmentTrack(points) {
  const maxM = config.spatial.JOURNEY_SEGMENT_MAX_DISTANCE_KM * 1000;
  const maxMs = config.spatial.JOURNEY_SEGMENT_MAX_TIME_HOURS * 3600 * 1000;

  const usable = [];
  for (const p of points) {
    const lat = p.lat ?? p.latitude;
    const lon = p.lon ?? p.longitude;
    const date = p.date_taken ?? p.date;
    const t = date ? new Date(date).getTime() : NaN;
    if (isValidCoord(lat, lon) && Number.isFinite(t) && hasExactTime(p)) usable.push({ p, lat, lon, date, t });
  }
  usable.sort((a, b) => a.t - b.t || (a.p.id ?? 0) - (b.p.id ?? 0));

  const segments = [];
  let seg = null;
  let prev = null;
  for (const u of usable) {
    const m = prev ? haversine(prev.lat, prev.lon, u.lat, u.lon) : 0;
    if (!seg || m > maxM || u.t - prev.t > maxMs) {
      seg = { points: [], start: u.date, end: u.date, km: 0 };
      segments.push(seg);
    } else {
      seg.km += m / 1000;
    }
    const last = seg.points[seg.points.length - 1];
    seg.points.push({ ...u.p, lat: u.lat, lon: last ? unwrapLon(u.lon, last.lon) : u.lon });
    seg.end = u.date;
    prev = u;
  }
  return segments;
}

/**
 * Tracks and standalone photos for the map. Points carry only id and position;
 * everything else about a photo comes from /api/geo.
 */
function buildJourneys(q = {}) {
  const db = getDb();
  const { where, params } = buildFilters(q);
  const cols = new Set(db.prepare('PRAGMA table_info(photos)').all().map((c) => c.name));
  const local = cols.has('date_local') ? 'COALESCE(date_local, date_taken)' : 'date_taken';
  const rows = db
    .prepare(
      `SELECT id, date_taken, date_source, substr(${local}, 1, 10) day, latitude, longitude, country_code ` +
      `FROM photos WHERE ${where} AND latitude IS NOT NULL AND longitude IS NOT NULL ` +
      'ORDER BY date_taken ASC, id ASC'
    )
    .all(params);

  const compact = (p) => ({ id: p.id, lat: round6(p.lat), lon: round6(p.lon) });
  const tracks = [];
  const singles = [];
  let totalKm = 0;
  for (const s of segmentTrack(rows)) {
    if (s.points.length < 2) { singles.push(compact(s.points[0])); continue; }
    totalKm += s.km;
    tracks.push({
      points: s.points.map(compact),
      start: s.points[0].day, // local days
      end: s.points[s.points.length - 1].day,
      km: Math.round(s.km * 10) / 10,
      countries: [...new Set(s.points.map((p) => p.country_code).filter(Boolean))],
    });
  }

  const exact = rows.filter(hasExactTime);
  const days = [...new Set(exact.map((p) => p.day))].sort();
  return {
    tracks,
    singles,
    stats: {
      photos: rows.length,
      segments: tracks.length,
      standalone: singles.length,
      estimated: rows.length - exact.length, // on the map, but in no track
      totalKm: Math.round(totalKm),
      days: days.length, // distinct local days with a located photo
      firstDay: days[0] || null,
      lastDay: days[days.length - 1] || null,
      countries: [...new Set(rows.map((p) => p.country_code).filter(Boolean))],
    },
  };
}

module.exports = { buildJourneys, segmentTrack };
