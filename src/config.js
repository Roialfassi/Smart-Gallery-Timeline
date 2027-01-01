'use strict';

const path = require('path');
const os = require('os');

// ROOT points at bundled, read-only resources (src/public/data/demo-photos).
// CACHE_DIR holds the writable SQLite DB + thumbnails. When packaged (e.g. inside
// an Electron installer under Program Files), the Electron main process sets
// SGT_CACHE_DIR to a writable per-user location; in dev both default to the repo.
const ROOT = process.env.SGT_RESOURCES_DIR
  ? path.resolve(process.env.SGT_RESOURCES_DIR)
  : path.resolve(__dirname, '..');
const CACHE_DIR = process.env.SGT_CACHE_DIR
  ? path.resolve(process.env.SGT_CACHE_DIR)
  : path.join(ROOT, 'cache');

/**
 * Centralized configuration parameters.
 * Mirrors plan/architecture.md Section 2 ("Centralized Configuration Parameters").
 * Every subsystem references this single block — do not hard-code these values elsewhere.
 */
const config = {
  paths: {
    root: ROOT,
    cacheDir: CACHE_DIR,
    dbFile: path.join(CACHE_DIR, 'gallery.db'),
    thumbnailDir: path.join(CACHE_DIR, 'thumbnails'),
    tileCacheDir: path.join(CACHE_DIR, 'tiles'),
    dataDir: path.join(ROOT, 'data'),
  },

  spatial: {
    SPATIAL_CLUSTER_RADIUS_DEFAULT_METERS: 300,
    SPATIAL_CLUSTER_RADIUS_MIN_METERS: 50,
    SPATIAL_CLUSTER_RADIUS_MAX_METERS: 50000,
    TAG_SUGGESTION_RADIUS_METERS: 200,
    JOURNEY_SEGMENT_MAX_DISTANCE_KM: 80,
    JOURNEY_SEGMENT_MAX_TIME_HOURS: 8,
  },

  // Moments timeline segmentation (trip detection + everyday period bucketing).
  timeline: {
    TRIP_GAP_DAYS: 3,            // a gap larger than this breaks a trip into two
    TRIP_MIN_PHOTOS: 6,          // a run needs at least this many photos to be a trip
    TRIP_MIN_HOURS: 6,           // ...and must span at least this long
    TRIP_MIN_DISTANCE_KM: 150,   // distance from home centroid that counts as "away"
    TRIP_STOP_RADIUS_KM: 25,     // a new stop ("place") starts beyond this from the stop centroid
    PERIOD_WEEKLY_MIN_PHOTOS: 30, // a non-trip month with >= this many photos splits into weeks
  },

  scanning: {
    // Thumbnail tiers fit inside a square of this size. GRID is made during the
    // scan and never evicted; the other two are made the first time they are needed.
    THUMBNAIL_GRID_PX: 400,
    THUMBNAIL_GRID_QUALITY: 75,
    THUMBNAIL_PREVIEW_PX: 1600,
    THUMBNAIL_PREVIEW_QUALITY: 82,
    THUMBNAIL_LARGE_PX: 2048,
    THUMBNAIL_LARGE_QUALITY: 85,
    THUMBNAIL_ON_DEMAND_CONCURRENCY: 3,
    THUMBNAIL_ON_DEMAND_MAX_QUEUE: 1000,
    IGNORE_EXTENSIONS: ['.tmp', '.lock', '.bak', '.part'],
    // How many photos the ingest pipeline hashes/decodes/thumbnails in parallel.
    // DB writes stay serialized; this only fans out the file I/O + sharp/exifr
    // work onto the libuv threadpool. Clamped to [2, 8] around the core count so
    // a laptop doesn't thrash and a big box still saturates.
    SCAN_CONCURRENCY: Math.max(2, Math.min(8, (os.cpus() || []).length || 4)),
    // Each batch is committed in one transaction. It ends at whichever limit is
    // reached first, so slow files still show up in the timeline regularly.
    SCAN_BATCH_FILES: 200,
    SCAN_BATCH_MS: 3000,
    // Ceiling on file bytes held in memory at once across all lanes.
    SCAN_MAX_BYTES_IN_FLIGHT: 384 * 1024 * 1024,
    // Files above this are streamed instead of being read into memory.
    SCAN_MAX_BUFFERED_FILE_BYTES: 256 * 1024 * 1024,
    // If more than this share of the library (and at least this many photos) seems
    // to have vanished, the folder is assumed to be unreachable and nothing is hidden.
    MASS_MISSING_MIN_PHOTOS: 50,
    MASS_MISSING_RATIO: 0.5,
    // A folder that still exists but is now completely empty looks like a drive
    // that is not mounted. From this many photos on, they are kept.
    EMPTY_FOLDER_MIN_PHOTOS: 10,
  },

  tagging: {
    MIN_SUPPORT_TAG_INTERSECTION: 0.05,
    STOPWORDS: [
      'dcim', 'canon', 'apple', 'camera', 'photo', 'image', 'dsc', 'img',
      'import', 'imported', 'imports', 'export', 'exported', 'exports',
    ],
    RECOMMENDATION_THRESHOLD: 0.15,
    TEMPORAL_WINDOW_HOURS: 12,
    WEIGHT_SPATIAL: 0.5,
    WEIGHT_TEMPORAL: 0.3,
    WEIGHT_FOLDER: 0.2,
  },

  clustering: {
    JACCARD_STABLE_THRESHOLD: 0.5,
    CENTROID_SHIFT_STABLE_METERS: 100,
  },

  // Unified spatiotemporal grouping for the zoomable Timeline view. The catalog
  // is walked chronologically and split wherever the gap to the next photo is
  // "too big" for the current granularity. A single slider scales BOTH the time
  // and distance thresholds together (tau = max time gap, delta = max location
  // jump); the named TIERS are the anchor stops the slider snaps its label to,
  // and intermediate positions log-interpolate between neighbouring anchors.
  // Wider scale => bigger thresholds => fewer/larger groups (monotonic: zooming
  // only ever merges or splits, never reshuffles). In 'time' mode delta is
  // ignored; in 'spacetime' mode a break fires when EITHER threshold is crossed.
  grouping: {
    TIERS: [
      { name: 'Event', tau: 2 * 3600e3, delta: 1000 },          // a few hours / one place
      { name: 'Trip', tau: 3 * 24 * 3600e3, delta: 50000 },     // days away / a city
      { name: 'Month', tau: 12 * 24 * 3600e3, delta: 400000 },  // a month / a region
      { name: 'Year', tau: 90 * 24 * 3600e3, delta: 3000000 },  // a year / a country-hop
    ],
    STEPS: 24,           // slider resolution between the first and last tier
    DEFAULT_STEP: 8,     // initial position (~"Trip")
  },

  cache: {
    THUMBNAIL_MAX_BYTES: 1024 * 1024 * 1024, // 1GB for PREVIEW + LARGE; GRID is not counted
    TILE_MAX_BYTES: 500 * 1024 * 1024, // 500MB
  },

  // Supported format classes. WRITABLE formats use metadata-invariant (structural)
  // hashing so an EXIF rewrite never changes their content hash; READ_ONLY formats
  // use full-file SHA-256. WRITEBACK is the (narrower) set whose tags can actually
  // be written back into the file header — JPEG only in this build. Tags for every
  // other format are kept in the database index. Keep WRITEBACK ⊆ WRITABLE.
  formats: {
    WRITABLE: ['.jpg', '.jpeg', '.png', '.webp'],
    READ_ONLY: ['.heic', '.heif', '.tif', '.tiff', '.cr2', '.cr3', '.nef', '.arw', '.dng', '.raf', '.orf', '.rw2'],
    WRITEBACK: ['.jpg', '.jpeg'],
    get ALL_IMAGES() {
      return [...this.WRITABLE, ...this.READ_ONLY];
    },
  },

  server: {
    PORT: process.env.PORT ? Number(process.env.PORT) : 4173,
    HOST: process.env.HOST || '127.0.0.1',
    PAGE_SIZE: 120, // default keyset page size for the timeline grid
  },

  system: {
    tzOffsetMinutes: -new Date().getTimezoneOffset(),
    hostname: os.hostname(),
  },
};

module.exports = config;
