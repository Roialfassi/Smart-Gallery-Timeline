'use strict';

const { getDb } = require('../db/database');

/**
 * Materialized timeline rollups (plan/architecture.md Section 4, Phase 3).
 *
 * Decade/Year/Month summary aggregates so large-scope timeline queries read
 * pre-computed metrics instead of GROUP BY over the photos table.
 */

/** Period keys for a date string, read at face value (pass `date_local`). */
function periodKeysFor(iso) {
  const m = String(iso ?? '').match(/^(\d{4})-(0[1-9]|1[0-2])/);
  if (!m) return null;
  return { decade: `${m[1].slice(0, 3)}0s`, year: m[1], month: `${m[1]}-${m[2]}` };
}

/**
 * Full rebuild of all rollups from the active photo set, by local date. SQLite
 * does the counting, so only one row per month/country/camera reaches JS.
 * Catalogs from before `date_local` / `hidden` existed still work.
 */
function rebuildAll() {
  const db = getDb();
  const cols = new Set(db.prepare('PRAGMA table_info(photos)').all().map((c) => c.name));
  const date = cols.has('date_local') ? 'COALESCE(date_local, date_taken)' : 'date_taken';
  const visible = cols.has('hidden') ? ' AND hidden = 0' : '';
  const rows = db.prepare(
    `SELECT substr(${date}, 1, 7) month, country_code, camera_model, COUNT(*) n FROM photos ` +
    `WHERE status = 'active' AND date_taken IS NOT NULL${visible} GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`
  ).all();

  const agg = new Map(); // `${type}|${key}` -> { type, key, count, countries:Set, cameras:Map }
  for (const r of rows) {
    const keys = periodKeysFor(r.month);
    if (!keys) continue;
    for (const type of ['decade', 'year', 'month']) {
      const id = `${type}|${keys[type]}`;
      let e = agg.get(id);
      if (!e) {
        e = { type, key: keys[type], count: 0, countries: new Set(), cameras: new Map() };
        agg.set(id, e);
      }
      e.count += r.n;
      if (r.country_code) e.countries.add(r.country_code);
      if (r.camera_model) e.cameras.set(r.camera_model, (e.cameras.get(r.camera_model) || 0) + r.n);
    }
  }

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM timeline_rollups').run();
    const ins = db.prepare(
      'INSERT INTO timeline_rollups (period_type, period_key, photo_count, countries_list, camera_models_counts) ' +
      'VALUES (?, ?, ?, ?, ?)'
    );
    for (const e of agg.values()) {
      ins.run(
        e.type,
        e.key,
        e.count,
        JSON.stringify([...e.countries].sort()),
        JSON.stringify(Object.fromEntries([...e.cameras.entries()].sort((a, b) => b[1] - a[1])))
      );
    }
  });
  tx();
  return agg.size;
}

module.exports = { rebuildAll, periodKeysFor };
