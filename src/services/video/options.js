'use strict';

/**
 * Export options, frame timing and layout. Everything here is a pure function of
 * its arguments, so the estimate, the preview and the export always agree.
 */

const FPS = 30;
const DEFAULT_SECONDS = 2.5;
const MIN_SECONDS = 0.5;
const MAX_SECONDS = 10;
const CARD_SECONDS = 2.5;
const CROSSFADE_SECONDS = 0.5;
const MAX_TITLE_LENGTH = 200;

const SHORT_SIDE = { '720p': 720, '1080p': 1080 };
const ASPECTS = ['16:9', '9:16', '1:1'];

function fail(errorCode, message, extra) {
  return Object.assign(new Error(message), { errorCode }, extra);
}
const invalid = (message) => fail('VALIDATION_ERROR', message);

function pick(name, value, allowed, fallback, aliases = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const v = Object.prototype.hasOwnProperty.call(aliases, String(value)) ? aliases[String(value)] : value;
  if (!allowed.includes(v)) throw invalid(`${name} must be one of: ${allowed.join(', ')}.`);
  return v;
}

function idList(name, value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw invalid(`${name} must be a list of photo ids.`);
  return value.map((v) => {
    const id = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
    if (!Number.isSafeInteger(id) || id <= 0) throw invalid(`${name} contains an invalid photo id.`);
    return id;
  });
}

/** Validate and fill in defaults. Throws VALIDATION_ERROR on anything unusable. */
function normalizeOptions(o = {}) {
  let seconds = o.secondsPerPhoto == null ? DEFAULT_SECONDS : Number(o.secondsPerPhoto);
  if (!Number.isFinite(seconds)) throw invalid('secondsPerPhoto must be a number.');
  seconds = Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, seconds));

  // `false` means no opening or closing card; blank means "name it for me".
  let title = null;
  if (o.title === false) title = false;
  else if (o.title != null) {
    if (typeof o.title !== 'string') throw invalid('title must be text.');
    title = cleanText(o.title).slice(0, MAX_TITLE_LENGTH) || null;
  }
  if (o.musicPath != null && typeof o.musicPath !== 'string') throw invalid('musicPath must be a file path.');

  return {
    photoIds: idList('photoIds', o.photoIds),
    excludeIds: idList('excludeIds', o.excludeIds) || [],
    filters: o.filters || {},
    secondsPerPhoto: seconds,
    aspect: pick('aspect', o.aspect, ASPECTS, '16:9'),
    quality: pick('quality', o.quality, Object.keys(SHORT_SIDE), '720p', { 720: '720p', 1080: '1080p' }),
    transition: pick('transition', o.transition, ['crossfade', 'cut'], 'crossfade', { none: 'cut' }),
    motion: pick('motion', o.motion, ['kenburns', 'none'], 'kenburns', { true: 'kenburns', false: 'none' }),
    background: pick('background', o.background, ['blur', 'black'], 'blur'),
    title,
    musicPath: o.musicPath || null,
  };
}

/** Drop characters XML cannot carry (control codes, lone surrogates); collapse whitespace. */
function cleanText(s) {
  return String(s == null ? '' : s)
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
    .replace(/\s+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\ufffe\uffff]/g, '')
    .trim();
}

/*
 * Every scene owns a fixed slot. A crossfade happens inside the start of the
 * incoming slot, while the outgoing scene keeps moving, so transitions never
 * change the total length.
 */
function timing(opts) {
  const photoFrames = Math.max(1, Math.round(opts.secondsPerPhoto * FPS));
  const fadeFrames = opts.transition === 'crossfade'
    ? Math.min(Math.round(CROSSFADE_SECONDS * FPS), Math.floor(photoFrames * 0.4)) : 0;
  return { fps: FPS, photoFrames, fadeFrames, cardFrames: opts.title === false ? 0 : Math.round(CARD_SECONDS * FPS) };
}

const totalFrames = (photos, t) => (photos > 0 ? photos * t.photoFrames + 2 * t.cardFrames : 0);

const even = (n) => Math.round(n / 2) * 2;

/**
 * Rectangles for one output shape. All coordinates are even because 4:2:0 video
 * stores colour at half resolution. `map` is null when nothing has GPS, and then
 * the photo gets the whole frame with its caption laid over the bottom.
 */
function layout(aspect, quality, hasMap) {
  const short = SHORT_SIDE[quality];
  const k = short / 1080;
  const width = aspect === '16:9' ? even((short * 16) / 9) : short;
  const height = aspect === '9:16' ? even((short * 16) / 9) : short;
  const r = (x, y, w, h) => ({ x: even(x * k), y: even(y * k), w: even(w * k), h: even(h * k) });
  const full = { x: 0, y: 0, w: width, h: height };
  if (!hasMap) {
    const H = height / k;
    const W = width / k;
    return { width, height, scale: k, photo: full, map: null, caption: r(0, H - 240, W, 240), captionPad: 56 * k, overlay: true };
  }
  if (aspect === '16:9') {
    return { width, height, scale: k, photo: r(0, 0, 1248, 1080), map: r(1248, 0, 672, 830), caption: r(1248, 830, 672, 250), captionPad: 48 * k, overlay: false };
  }
  if (aspect === '9:16') {
    return { width, height, scale: k, photo: r(0, 0, 1080, 1180), map: r(0, 1380, 1080, 540), caption: r(0, 1180, 1080, 200), captionPad: 56 * k, overlay: false };
  }
  return { width, height, scale: k, photo: r(0, 0, 1080, 770), map: r(500, 770, 580, 310), caption: r(0, 770, 500, 310), captionPad: 44 * k, overlay: false };
}

const MAX_ZOOM = 1.08;
const DRIFT = [[1, 0.4], [-1, -0.3], [0.5, -0.8], [-0.6, 0.7]];

/**
 * Ken Burns window into a texture slightly larger than the pane, at `p` in 0..1.
 * Coordinates stay fractional: rounding them to whole pixels is what makes slow
 * zooms visibly shake.
 */
function motionWindow(index, p, pane, tex) {
  const max = Math.min(tex.w / pane.w, tex.h / pane.h);
  const q = index % 2 ? 1 - p : p;
  const s = max - (max - 1) * Math.min(1, Math.max(0, q));
  const [dx, dy] = DRIFT[index % DRIFT.length];
  const roomX = (tex.w - pane.w * s) / 2;
  const roomY = (tex.h - pane.h * s) / 2;
  return { x: roomX * (1 + 0.7 * dx), y: roomY * (1 + 0.7 * dy), s };
}

function textureSize(pane, motion, zoom = MAX_ZOOM) {
  const z = motion === 'kenburns' ? zoom : 1;
  return { w: even(pane.w * z), h: even(pane.h * z) };
}

/** Rough bytes: bits per pixel measured on detailed pictures; smooth ones come out smaller. */
function estimateBytes({ width, height, frames, motion, music }) {
  const bitsPerPixel = motion === 'kenburns' ? 0.08 : 0.06;
  return Math.round((width * height * frames * bitsPerPixel) / 8 + (music ? (frames / FPS) * (192000 / 8) : 0));
}

module.exports = {
  FPS, ASPECTS, QUALITIES: Object.keys(SHORT_SIDE), fail, normalizeOptions, cleanText,
  timing, totalFrames, layout, motionWindow, textureSize, estimateBytes,
};
