'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Catalog migrations, applied in order. `PRAGMA user_version` holds the version
 * of the last step applied; catalogs from before versioning report 0. The runner
 * in database.js runs each step and its version bump in one transaction, so an
 * interrupted migration leaves the catalog exactly at the previous version.
 *
 * Rules for a new step: append it, never edit a released one, and use plain SQL
 * for backfills so a 100,000 photo catalog still opens quickly.
 */

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
}

/** Wall-clock text for a UTC timestamp and its '+HH:MM' offset, as a SQL expression. */
const DATE_LOCAL_SQL =
  "COALESCE(strftime('%Y-%m-%dT%H:%M:%S', date_taken, COALESCE(tz_offset, '+00:00')), " +
  "strftime('%Y-%m-%dT%H:%M:%S', date_taken))";

function baseline(db) {
  db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

  // Unversioned builds added these two columns over time, so either may be absent.
  if (!columns(db, 'photos').has('date_source')) {
    db.exec('ALTER TABLE photos ADD COLUMN date_source TEXT');
  }
  // Tag origin moved from the tag name (tags.type) to each photo link, so a
  // user's own tag that happens to match a folder keyword survives rescans.
  if (!columns(db, 'photo_tags').has('source')) {
    db.exec(`
      ALTER TABLE photo_tags ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
      UPDATE photo_tags SET source = 'automatic'
        WHERE tag_id IN (SELECT id FROM tags WHERE type = 'automatic');
    `);
  }
}

function libraryAndAlbums(db) {
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);

    ALTER TABLE photos ADD COLUMN date_local TEXT;
    ALTER TABLE photos ADD COLUMN tz_source  TEXT;
    ALTER TABLE photos ADD COLUMN favorite   INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE photos ADD COLUMN hidden     INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE photos ADD COLUMN added_at   TEXT;

    CREATE TABLE albums (
      id             INTEGER PRIMARY KEY,
      name           TEXT NOT NULL,
      cover_photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL
    );
    CREATE TABLE album_photos (
      album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
      photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      PRIMARY KEY (album_id, photo_id)
    );
    CREATE INDEX idx_album_photos_photo ON album_photos(photo_id);
    CREATE INDEX idx_albums_cover       ON albums(cover_photo_id) WHERE cover_photo_id IS NOT NULL;

    -- 'split' always starts an event at this photo, 'merge' never does.
    CREATE TABLE event_edits (
      photo_id INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
      kind     TEXT NOT NULL
    );
    CREATE TABLE event_meta (
      photo_id       INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
      title          TEXT,
      cover_photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL
    );
    CREATE INDEX idx_event_meta_cover ON event_meta(cover_photo_id) WHERE cover_photo_id IS NOT NULL;

    CREATE TABLE photo_tag_suppressions (
      photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
      tag_id   INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (photo_id, tag_id)
    );
    CREATE INDEX idx_tag_suppressions_tag ON photo_tag_suppressions(tag_id);

    CREATE TABLE memory_hides (kind TEXT, key TEXT, PRIMARY KEY (kind, key));

    -- The oldest thumbnail is the best surviving record of when a photo was indexed.
    UPDATE photos SET added_at =
      (SELECT MIN(created_at) FROM thumbnail_cache t WHERE t.photo_id = photos.id);

    UPDATE photos SET date_local = ${DATE_LOCAL_SQL} WHERE date_taken IS NOT NULL;

    -- Earlier builds stored the sensor's dimensions for rotated photos. HEIC is
    -- excluded: its decoder already reports the displayed size.
    UPDATE photos SET width = height, height = width
      WHERE orientation >= 5 AND COALESCE(format, '') NOT IN ('heic', 'heif');

    -- Thumbnail names now include the orientation and the tiers changed size, so
    -- the old rows describe files nothing asks for. The files are cleaned up by a
    -- later scan, once each photo has its replacement.
    INSERT INTO meta (key, value)
      SELECT 'legacy_thumbnails', '1' WHERE EXISTS (SELECT 1 FROM thumbnail_cache);
    DELETE FROM thumbnail_cache;
    ALTER TABLE thumbnail_cache ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0;

    -- Summaries were bucketed by UTC date; the next open rebuilds them.
    INSERT INTO meta (key, value)
      SELECT 'rollups_dirty', '1' WHERE EXISTS (SELECT 1 FROM photos);

    CREATE INDEX idx_photos_date_local   ON photos(date_local);
    CREATE INDEX idx_photos_favorite     ON photos(id) WHERE favorite = 1;
    CREATE INDEX idx_photos_directory    ON photos(directory_id);
    CREATE INDEX idx_thumbnails_file     ON thumbnail_cache(file_path);
  `);
}

/**
 * Cities, and event corrections that know the zoom level they were made at: joining
 * two trips must not join the events inside them, and cutting an event in two must
 * not cut the year. A name also remembers the time span it was given to, so that it
 * finds its event again after photos are added or removed.
 */
function citiesAndEvents(db) {
  db.exec(`
    ALTER TABLE photos ADD COLUMN city TEXT;
    CREATE INDEX idx_photos_city  ON photos(city) WHERE city IS NOT NULL;
    CREATE INDEX idx_photos_added ON photos(added_at);
    -- Everything the search box looks at, so that a search never reads the wide photo rows.
    -- It must not start with status or hidden: SQLite would then choose it over the date index.
    CREATE INDEX idx_photos_search ON photos(folder_name, file_name, status, hidden, country_code, city, camera_model,
      camera_make, date_local, favorite, date_taken);

    ALTER TABLE event_edits RENAME TO event_edits_v2;
    CREATE TABLE event_edits (
      photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
      kind     TEXT NOT NULL,              -- 'split' | 'merge'
      step     INTEGER,                    -- split: applies at this zoom and closer; merge: at this and wider. NULL = always
      from_at  TEXT,                       -- merge: end of the event before, so nothing between breaks either
      PRIMARY KEY (photo_id, kind)
    );
    INSERT INTO event_edits (photo_id, kind) SELECT photo_id, kind FROM event_edits_v2;
    DROP TABLE event_edits_v2;

    ALTER TABLE event_meta RENAME TO event_meta_v2;
    CREATE TABLE event_meta (
      photo_id       INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
      step           INTEGER NOT NULL DEFAULT 8,
      title          TEXT,
      cover_photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,
      start_at       TEXT,
      end_at         TEXT,
      PRIMARY KEY (photo_id, step)
    );
    INSERT INTO event_meta (photo_id, title, cover_photo_id) SELECT photo_id, title, cover_photo_id FROM event_meta_v2;
    DROP TABLE event_meta_v2;
    CREATE INDEX idx_event_meta_cover ON event_meta(cover_photo_id) WHERE cover_photo_id IS NOT NULL;
  `);
}

/** Photo analysis (everything in photo_analysis can be worked out again), the user's decisions about it, and stories. */
function analysisAndStories(db) {
  db.exec(`
    CREATE TABLE photo_analysis (
      photo_id     INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
      version      INTEGER NOT NULL,       -- of services/analysis/features.js
      content_hash TEXT,                   -- the content that was looked at
      source       TEXT NOT NULL,          -- 'file' | 'preview' | 'failed'
      sharpness    REAL,
      detail       REAL,
      mean REAL, low REAL, median REAL, high REAL, white REAL, black REAL,
      look         BLOB
    );
    CREATE TABLE photo_choices (
      photo_id  INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
      choice    TEXT,                      -- 'pick' | 'skip' | NULL
      protected INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE suggestion_dismissals (
      kind     TEXT NOT NULL,              -- 'group' | 'blurry' | 'dark' | 'bright' | 'small'
      photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
      PRIMARY KEY (kind, photo_id)
    );
    CREATE TABLE stories (
      id         INTEGER PRIMARY KEY,
      title      TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      doc        TEXT NOT NULL             -- JSON: options and scenes, see services/stories.js
    );
  `);
}

/**
 * Searching by content, corrections of suggestions, story drafts and the user's own
 * judgement of recommendations. photo_vectors can be worked out again; the rest can't.
 */
function discoveryAndDrafts(db) {
  db.exec(`
    -- By content, so that a moved or copied photo is never looked at twice.
    CREATE TABLE photo_vectors (
      content_hash TEXT NOT NULL,
      model        TEXT NOT NULL,          -- of services/discovery/model.js
      vector       BLOB,                   -- 512 bytes; NULL when the picture could not be read
      common       REAL,                   -- how well everyday words fit it, see relevance.js
      PRIMARY KEY (content_hash, model)
    ) WITHOUT ROWID;

    ALTER TABLE photo_choices ADD COLUMN intended TEXT; -- 'dark', 'soft' or 'dark,soft': meant to be like this
    -- Photos the user said are not shots of one moment, smaller id first.
    CREATE TABLE photos_apart (
      a INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
      b INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
      PRIMARY KEY (a, b)
    ) WITHOUT ROWID;
    CREATE INDEX idx_photos_apart_b ON photos_apart(b);
    -- One row for each time the user chose among similar shots: how the choice differed from the rest.
    CREATE TABLE taste (id INTEGER PRIMARY KEY, at TEXT NOT NULL, photo_id INTEGER, differences TEXT NOT NULL);

    ALTER TABLE stories ADD COLUMN source BLOB;         -- ids of every photo it was made from, in time order, 32 bits each
    ALTER TABLE stories ADD COLUMN facts TEXT;          -- JSON: titles to choose from, dates and route of those photos
    CREATE TABLE story_drafts (
      id         INTEGER PRIMARY KEY,
      story_id   INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      kind       TEXT NOT NULL,            -- 'kept' (what was there before) | 'other' | 'calm' | 'lively'
      title      TEXT NOT NULL,
      doc        TEXT NOT NULL
    );
    CREATE INDEX idx_story_drafts_story ON story_drafts(story_id);

    -- Filled only while the user judges the recommendations. Never leaves the computer.
    CREATE TABLE evaluation (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
  `);
}

/** Photos the user said don't show what was searched for. By content, so that it survives a moved file. */
function visualCorrections(db) {
  db.exec(`
    CREATE TABLE visual_rejections (
      words        TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      at           TEXT NOT NULL,
      PRIMARY KEY (words, content_hash)
    ) WITHOUT ROWID;
  `);
}

/** Where a photo was taken, said by the user because the file doesn't know. */
function placesByHand(db) {
  db.exec('ALTER TABLE photos ADD COLUMN placed INTEGER NOT NULL DEFAULT 0');
}

/** Corrected places and dates: the user's word stands in photos, what the file says is kept here. */
function recordedValues(db) {
  const columns = 'latitude, longitude, country_code, city, date_taken, date_local, tz_offset, tz_source, date_source';
  db.exec(`
    ALTER TABLE photos ADD COLUMN dated INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE photo_recorded (
      photo_id     INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
      latitude REAL, longitude REAL, country_code TEXT, city TEXT,
      date_taken TEXT, date_local TEXT, tz_offset TEXT, tz_source TEXT, date_source TEXT
    );
    -- Until now a place could only be given to photos without one.
    INSERT INTO photo_recorded (photo_id, ${columns})
      SELECT id, NULL, NULL, NULL, NULL, date_taken, date_local, tz_offset, tz_source, date_source FROM photos WHERE placed = 1;
  `);
}

const MIGRATIONS = [
  { version: 1, name: 'baseline', up: baseline },
  { version: 2, name: 'local dates, favourites, albums and event edits', up: libraryAndAlbums },
  { version: 3, name: 'cities and lasting event corrections', up: citiesAndEvents },
  { version: 4, name: 'photo analysis and stories', up: analysisAndStories },
  { version: 5, name: 'search by content, corrections and story drafts', up: discoveryAndDrafts },
  { version: 6, name: 'corrections of searches by content', up: visualCorrections },
  { version: 7, name: 'places given by the user', up: placesByHand },
  { version: 8, name: 'corrected places and dates', up: recordedValues },
];

module.exports = { MIGRATIONS, DATE_LOCAL_SQL };
