'use strict';

const path = require('path');
const exifr = require('exifr');
const sharp = require('sharp');
const geocode = require('./geocode');

/**
 * Metadata extraction pipeline (plan/architecture.md Section 6).
 *
 * Two dates are kept for every photo:
 *   date_taken  the instant, UTC ISO with milliseconds: ordering and gap maths
 *   date_local  the wall clock where it was taken, YYYY-MM-DDTHH:MM:SS, no zone:
 *               everything a person reads (days, months, labels, filters)
 *
 * An EXIF date IS a wall clock, so date_local is right even when the offset is a
 * guess; the offset only decides date_taken. For a bare mtime it is the reverse.
 *
 * tz_source, in the order tried:
 *   'exif'       OffsetTimeOriginal / OffsetTimeDigitized / OffsetTime
 *   'gps'        camera clock minus the GPS UTC clock
 *   'country'    the country has one civil time (or sea separates its zones)
 *   'longitude'  estimated from the coordinate
 *   'host'       this computer's zone on that date
 *
 * date_source: 'exif', or an estimate: 'filename', 'exif-modified' (only the
 * file's edit date was recorded), 'file' (modified time).
 */

function num(v) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

function pad2(n) {
  return String(Math.abs(n)).padStart(2, '0');
}

function formatOffset(minutes) {
  const sign = minutes < 0 ? '-' : '+';
  const h = Math.floor(Math.abs(minutes) / 60);
  const m = Math.abs(minutes) % 60;
  return `${sign}${pad2(h)}:${pad2(m)}`;
}

// "+02:00" / "+0200" / "Z" -> minutes, or null (also when out of range).
function parseOffset(str) {
  if (!str || typeof str !== 'string') return null;
  const s = str.trim();
  if (s === 'Z') return 0;
  const m = s.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!m || +m[3] > 59) return null;
  const min = (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]);
  return min >= -12 * 60 && min <= 14 * 60 ? min : null;
}

const wallToMs = (p) => Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
const wallIso = (ms) => new Date(ms).toISOString().slice(0, 19);

/**
 * date_taken (UTC ISO) + tz_offset ("+09:00") -> date_local, or null for an
 * unusable date. A missing offset counts as +00:00, so the row keeps the date it
 * has always shown instead of losing it.
 */
function localFromUtc(dateTaken, tzOffset) {
  if (!dateTaken) return null;
  const ms = new Date(dateTaken).getTime();
  if (!Number.isFinite(ms)) return null;
  return wallIso(ms + (parseOffset(tzOffset) ?? 0) * 60000);
}

const FIRST_PHOTO_YEAR = 1826;

/**
 * "YYYY:MM:DD HH:MM:SS" (EXIF) -> components, or null when it is not a real,
 * plausible date. Years before 1990 are kept: people date scanned prints that
 * way. A date with a blank time (also common on scans) sits at noon.
 */
function parseExifDateString(str) {
  if (!str || typeof str !== 'string') return null;
  const m = str.match(/^(\d{4})[:-](\d{2})[:-](\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})|[ T:]*\0*$)/);
  if (!m) return null;
  const p = { y: +m[1], mo: +m[2], d: +m[3], h: 12, mi: 0, s: 0 };
  if (m[4] !== undefined) { p.h = +m[4]; p.mi = +m[5]; p.s = +m[6]; }
  if (p.y < FIRST_PHOTO_YEAR || p.y > new Date().getUTCFullYear() + 1) return null;
  if (p.h > 23 || p.mi > 59 || p.s > 59) return null;
  const day = new Date(Date.UTC(p.y, p.mo - 1, p.d));
  if (day.getUTCMonth() !== p.mo - 1 || day.getUTCDate() !== p.d) return null; // month 13, Feb 30
  return p;
}

/**
 * Dates that mean "clock never set" rather than a capture time. Jan 1 of 1904
 * and 1970 are software zero-times. Jan 1 1980 is also how people date a print
 * from "around 1980", so it is rejected only when a camera exposure is recorded.
 */
function isUnsetClock(p, hasExposure) {
  if (p.mo !== 1 || p.d !== 1) return false;
  return p.y === 1904 || p.y === 1970 || (p.y === 1980 && hasExposure);
}

/* ---------------------------- offset resolution --------------------------- */

const formatters = new Map();

/** Offset in minutes of an IANA zone at an instant, or null if Intl lacks it. */
function zoneOffsetAt(zone, ms) {
  let f = formatters.get(zone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: zone, hourCycle: 'h23', era: 'short',
        year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      });
    } catch (_) { f = null; }
    formatters.set(zone, f);
  }
  if (!f) return null;
  const v = {};
  for (const { type, value } of f.formatToParts(ms)) v[type] = +value;
  const local = Date.UTC(v.year, v.month - 1, v.day, v.hour, v.minute, v.second);
  return Math.round((local - Math.floor(ms / 1000) * 1000) / 60000);
}

const hostOffsetAt = (ms) => -new Date(ms).getTimezoneOffset();

/**
 * Offset that applies to a wall-clock time, given a function from instant to
 * offset. A time that happens twice (clocks going back) takes the first one; a
 * time that never happened (clocks going forward) takes the offset before it.
 */
function offsetForWall(offsetAt, wallMs) {
  const before = offsetAt(wallMs - 24 * 3600e3);
  if (before == null || offsetAt(wallMs - before * 60000) === before) return before;
  const after = offsetAt(wallMs + 24 * 3600e3);
  return offsetAt(wallMs - after * 60000) === after ? after : before;
}

// Part-hour offsets in civil use. Anything else a GPS comparison yields comes
// from a stale fix or a wrong clock.
const PART_HOUR_OFFSETS = new Set([-570, -210, -150, 210, 270, 330, 345, 390, 525, 570, 630, 765, 825]);
const isCivilOffset = (min) =>
  min >= -720 && min <= 840 && (min % 60 === 0 || PART_HOUR_OFFSETS.has(min));
const GPS_TOLERANCE_MIN = 5;

/**
 * Camera wall clock minus GPS UTC, as a civil offset in minutes, or null.
 * `stamp` is EXIF GPSTimeStamp ([h, m, s]) and `date` GPSDateStamp. Without a
 * date the day is ambiguous, so the longitude must settle it.
 */
function offsetFromGps(wallMs, stamp, date, longitude) {
  if (!stamp || stamp.length !== 3) return null;
  const [h, m, s] = Array.from(stamp, Number);
  if (!(h >= 0 && h < 24 && m >= 0 && m < 60 && s >= 0 && s < 61)) return null;
  const dayMs = 24 * 3600e3;
  const clock = ((h * 60 + m) * 60 + s) * 1000;

  const civil = (diffMs) => {
    const min = diffMs / 60000;
    const rounded = Math.round(min / 15) * 15;
    return Math.abs(min - rounded) <= GPS_TOLERANCE_MIN && isCivilOffset(rounded) ? rounded + 0 : null;
  };
  const d = String(date || '').match(/^(\d{4})[:-](\d{2})[:-](\d{2})/);
  if (d) return civil(wallMs - (Date.UTC(+d[1], +d[2] - 1, +d[3]) + clock));

  if (longitude == null) return null;
  const solar = longitude * 4; // minutes
  const wallDay = Math.floor(wallMs / dayMs) * dayMs;
  let best = null;
  for (const k of [-1, 0, 1]) {
    const o = civil(wallMs - (wallDay + k * dayMs + clock));
    if (o != null && Math.abs(o - solar) <= 240 && (best == null || Math.abs(o - solar) < Math.abs(best - solar))) best = o;
  }
  return best;
}

/** Where a photo was taken -> { offsetAt, source }, falling back to this computer. */
function placeClock(latitude, longitude, iso) {
  if (latitude == null || longitude == null) return { offsetAt: hostOffsetAt, source: 'host' };
  const z = geocode.zoneForCoord(latitude, longitude, iso);
  if (z && zoneOffsetAt(z.zone, 0) != null) {
    return { offsetAt: (ms) => zoneOffsetAt(z.zone, ms), source: z.certain ? 'country' : 'longitude' };
  }
  const solar = Math.round(longitude / 15) * 60 + 0;
  return { offsetAt: () => solar, source: 'longitude' };
}

const HOST_CLOCK = { offsetAt: hostOffsetAt, source: 'host' };

/** Date fields from a wall clock. `ms` is the sub-second part of date_taken. */
function fromWall(wallMs, offsetMin, tz_source, date_source, ms = 0) {
  return {
    date_taken: new Date(wallMs - offsetMin * 60000 + ms).toISOString(),
    date_local: wallIso(wallMs),
    tz_offset: formatOffset(offsetMin),
    tz_source,
    date_source,
  };
}

/** Date fields from a known instant. */
function fromInstant(ms, clock, date_source) {
  const offsetMin = clock.offsetAt(ms);
  return {
    date_taken: new Date(ms).toISOString(),
    date_local: wallIso(ms + offsetMin * 60000),
    tz_offset: formatOffset(offsetMin),
    tz_source: clock.source,
    date_source,
  };
}

// A date embedded in a file name, as written by phones, cameras and apps:
//   IMG_20240512_143015.jpg · PXL_20240512_143015123.jpg · 20240512_143015.jpg
//   Screenshot 2024-05-12 at 14.30.15.png · WhatsApp Image 2024-05-12 at 14.30.15.jpeg
//   Screenshot_2024-05-12-14-30-15.png · IMG-20240512-WA0001.jpg (date only)
// Only unambiguous year-first dates are accepted; day-first forms like
// 12-05-2024 could be either month order and are left to the mtime fallback.
const FILENAME_DATE = /(?<!\d)((?:19|20)\d{2})([-_.]?)(0[1-9]|1[0-2])\2(0[1-9]|[12]\d|3[01])/;
const FILENAME_TIME = /^(?:\s+at\s+|[ _T-]+)?([01]\d|2[0-3])[-_.:h]?([0-5]\d)(?:[-_.:m]?([0-5]\d))?/;

/** Wall-clock components parsed from a file name, or null. */
function dateFromFilename(name) {
  const stem = String(name || '').replace(/\.[^.]+$/, '');
  const m = stem.match(FILENAME_DATE);
  if (!m) return null;
  const y = +m[1], mo = +m[3], d = +m[4];
  if (y < 1990 || y > new Date().getUTCFullYear() + 1) return null;
  if (new Date(Date.UTC(y, mo - 1, d)).getUTCDate() !== d) return null; // e.g. Feb 30

  const rest = stem.slice(m.index + m[0].length);
  const t = rest.match(FILENAME_TIME);
  // A compact date running straight into more digits that aren't a time is
  // probably part of a longer number (a counter or id), not a date.
  if (!t && /^\d/.test(rest)) return null;
  // Date-only names sit at local noon so a timezone shift can't move the day.
  return t
    ? { y, mo, d, h: +t[1], mi: +t[2], s: t[3] ? +t[3] : 0 }
    : { y, mo, d, h: 12, mi: 0, s: 0 };
}

/** Date fields from the file name, or null when it carries no date. */
function fileNameDate(fileName, clock) {
  const parts = dateFromFilename(fileName);
  if (!parts) return null;
  const ms = wallToMs(parts);
  // Google's camera app names files in UTC, unlike every other scheme.
  if (/^PXL_\d{8}_\d{6}/i.test(fileName)) return fromInstant(ms, clock, 'filename');
  return fromWall(ms, offsetForWall(clock.offsetAt, ms), clock.source, 'filename');
}

const asClock = (offsetMin) =>
  (offsetMin == null ? HOST_CLOCK : { offsetAt: () => offsetMin, source: null });

/**
 * Best-effort capture date for a photo without an EXIF date (screenshots,
 * messaging-app images, downloads): the file name if it carries one, else the
 * file's modified time. `date_source` records which, so the UI can mark the
 * date as estimated.
 * @param {number} [offsetMin] fixed offset; by default this computer's zone on that date
 */
function fallbackDate(fileName, mtimeMs, offsetMin) {
  const clock = asClock(offsetMin);
  const named = fileNameDate(fileName, clock);
  if (named) return named;
  return Number.isFinite(mtimeMs) && mtimeMs > 0 ? fromInstant(mtimeMs, clock, 'file') : null;
}

/** "5" -> 500, "12" -> 120, "123456" -> 123 (EXIF sub-seconds are a decimal fraction). */
function subSecMs(v) {
  const m = String(v ?? '').trim().match(/^\d+/);
  return m ? Number(m[0].slice(0, 3).padEnd(3, '0')) : 0;
}

/**
 * All date fields for a photo, from raw EXIF strings plus its file name, modified
 * time and position (pure). Capture tags come first; then a dated file name; the
 * EXIF edit date only after that, since it is often just the export time.
 */
function resolveDates(raw, { fileName = '', mtimeMs, latitude = null, longitude = null, country = null } = {}) {
  const clock = placeClock(latitude, longitude, country);
  const hasExposure = raw.ExposureTime != null || raw.FNumber != null;
  const usable = (str) => {
    const p = parseExifDateString(str);
    return p && !isUnsetClock(p, hasExposure) ? wallToMs(p) : null;
  };
  const offsets = (...tags) => tags.reduce((found, t) => found ?? parseOffset(raw[t]), null);

  const captures = [
    ['DateTimeOriginal', 'SubSecTimeOriginal', ['OffsetTimeOriginal', 'OffsetTimeDigitized', 'OffsetTime']],
    ['CreateDate', 'SubSecTimeDigitized', ['OffsetTimeDigitized', 'OffsetTimeOriginal', 'OffsetTime']],
  ];
  for (const [tag, sub, offsetTags] of captures) {
    const wall = usable(raw[tag]);
    if (wall == null) continue;
    const ms = subSecMs(raw[sub]);
    const own = offsets(...offsetTags);
    if (own != null) return fromWall(wall, own, 'exif', 'exif', ms);
    const gps = offsetFromGps(wall, raw.GPSTimeStamp, raw.GPSDateStamp, longitude);
    if (gps != null) return fromWall(wall, gps, 'gps', 'exif', ms);
    return fromWall(wall, offsetForWall(clock.offsetAt, wall), clock.source, 'exif', ms);
  }

  const named = fileNameDate(fileName, clock);
  if (named) return named;

  const modified = usable(raw.ModifyDate);
  if (modified != null) {
    const own = offsets('OffsetTime');
    return own != null
      ? fromWall(modified, own, 'exif', 'exif-modified', subSecMs(raw.SubSecTime))
      : fromWall(modified, offsetForWall(clock.offsetAt, modified), clock.source, 'exif-modified', subSecMs(raw.SubSecTime));
  }
  if (Number.isFinite(mtimeMs) && mtimeMs > 0) return fromInstant(mtimeMs, clock, 'file');
  return { date_taken: null, date_local: null, tz_offset: null, tz_source: null, date_source: null };
}

const RAW_TAGS = [
  'DateTimeOriginal', 'CreateDate', 'ModifyDate',
  'OffsetTimeOriginal', 'OffsetTimeDigitized', 'OffsetTime',
  'SubSecTimeOriginal', 'SubSecTimeDigitized', 'SubSecTime',
  'GPSDateStamp', 'GPSTimeStamp', 'ExposureTime', 'FNumber',
];
// Shared, not built per call: exifr keeps every options object it is given for
// good, which leaked about 15 KB per photo on large scans.
const PARSED_OPTIONS = { tiff: true, ifd0: true, exif: true, gps: true };
const RAW_OPTIONS = { pick: RAW_TAGS, reviveValues: false };

/**
 * @param {object} [opts]
 * @param {number} [opts.mtimeMs] file modified time, the last-resort capture date
 */
async function extractMetadata(filePath, buffer, opts = {}) {
  // When the caller already has the bytes (ingest reads each file once), parse
  // from the in-memory buffer so sharp + the two exifr passes don't each re-open
  // the file from disk.
  const src = buffer || filePath;

  // Reliable dimensions + orientation via sharp (works across formats).
  let width = null, height = null, orientation = 1;
  try {
    const m = await sharp(src, { failOn: 'none' }).metadata();
    width = m.width || null;
    height = m.height || null;
    orientation = m.orientation || 1;
  } catch (_) { /* non-fatal */ }

  let exif = {};
  try {
    exif = (await exifr.parse(src, PARSED_OPTIONS)) || {};
  } catch (_) { exif = {}; }

  // Raw (unrevived) strings: exifr would otherwise read dates in this
  // computer's time zone.
  let raw = {};
  try {
    raw = (await exifr.parse(src, RAW_OPTIONS)) || {};
  } catch (_) { raw = {}; }

  let latitude = num(exif.latitude);
  let longitude = num(exif.longitude);
  let altitude = num(exif.GPSAltitude);
  if (!geocode.isValidCoord(latitude, longitude)) latitude = longitude = altitude = null;
  const country_code = latitude != null ? geocode.countryForCoord(latitude, longitude) : null;

  const dates = resolveDates(raw, {
    fileName: path.basename(String(filePath || '')), mtimeMs: opts.mtimeMs, latitude, longitude, country: country_code,
  });

  return {
    ...dates,
    country_code,
    latitude,
    longitude,
    altitude,
    camera_make: exif.Make ? String(exif.Make).trim() : null,
    camera_model: exif.Model ? String(exif.Model).trim() : null,
    orientation,
    width,
    height,
  };
}

module.exports = {
  extractMetadata, resolveDates, localFromUtc, parseOffset, formatOffset, parseExifDateString,
  dateFromFilename, fallbackDate, offsetFromGps, offsetForWall, zoneOffsetAt,
};
