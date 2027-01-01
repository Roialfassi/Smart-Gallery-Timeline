'use strict';

const fsp = require('fs/promises');
const sharp = require('sharp');
const exifr = require('exifr');

/**
 * Decode any catalogued photo to a resized JPEG.
 *
 * sharp's prebuilt libvips reads JPEG/PNG/WebP but not HEIC (no HEVC decoder,
 * for patent reasons) and not camera RAW. So:
 *   HEIC/HEIF -> decoded by heic-decode (libheif compiled to WASM, no native
 *                build). It's an optionalDependency; without it HEIC falls
 *                through to the embedded-preview path below.
 *   RAW       -> the full-size JPEG preview every camera embeds in its RAW
 *                files (the same trick as `dcraw -e`), oriented from the RAW's
 *                own EXIF since the embedded JPEG usually carries none.
 * Everything else goes straight to sharp.
 */

const HEIF = new Set(['heic', 'heif']);
const RAW = new Set(['cr2', 'cr3', 'nef', 'arw', 'dng', 'raf', 'orf', 'rw2']);
const MAX_JPEG_CANDIDATES = 64; // bounds the SOI scan on pathological files

let heicDecode; // undefined = not loaded yet, null = unavailable
function heicDecoder() {
  if (heicDecode === undefined) {
    try { heicDecode = require('heic-decode'); } catch (_) { heicDecode = null; }
  }
  return heicDecode;
}

async function decodeHeic(buf) {
  const decode = heicDecoder();
  if (!decode) return null;
  // libheif applies the file's rotation/mirror transforms, so the pixels are
  // already display-oriented.
  const img = await decode({ buffer: buf });
  const data = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength);
  return sharp(data, { raw: { width: img.width, height: img.height, channels: 4 } });
}

// Measuring and rendering a RAW file both need its preview; find it once.
const previews = new WeakMap(); // Buffer -> Promise<Buffer|null>

/** The widest JPEG embedded in `buf` (a RAW file's preview), or null. */
function largestEmbeddedJpeg(buf) {
  if (!previews.has(buf)) previews.set(buf, findLargestJpeg(buf));
  return previews.get(buf);
}

/** Sensor data is often packed as lossless JPEG (C3), which looks like a wide preview and can't be decoded. */
function isLossless(buf, start) {
  for (let i = start + 2; i < buf.length - 4 && buf[i] === 0xff;) {
    const marker = buf[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return marker > 0xc2;
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return false;
}

async function findLargestJpeg(buf) {
  let best = null;
  let bestW = 0;
  let seen = 0;
  for (let i = buf.indexOf(0xff); i !== -1 && i < buf.length - 3; i = buf.indexOf(0xff, i + 1)) {
    if (buf[i + 1] !== 0xd8 || buf[i + 2] !== 0xff) continue;
    if (++seen > MAX_JPEG_CANDIDATES) break;
    if (isLossless(buf, i)) continue;
    try {
      const m = await sharp(buf.subarray(i), { failOn: 'none' }).metadata();
      if (m.format === 'jpeg' && m.width > bestW) { best = i; bestW = m.width; }
    } catch (_) { /* not a decodable JPEG at this offset */ }
  }
  return best == null ? null : buf.subarray(best);
}

// EXIF orientation -> rotation for the embedded preview (mirrored variants are
// vanishingly rare from real cameras and are left as-is).
const ORIENT_DEG = { 3: 180, 6: 90, 8: 270 };

// One shared object: exifr keeps every options object it is given, forever.
const ORIENTATION_ONLY = { pick: ['Orientation'], translateValues: false };

async function exifOrientation(buf) {
  try {
    const o = await exifr.parse(buf, ORIENTATION_ONLY);
    const n = o && Number(o.Orientation);
    return n >= 1 && n <= 8 ? n : 1;
  } catch (_) { return 1; }
}

/**
 * Size of the photo as displayed (rotation applied) and its EXIF orientation.
 * @param {string|Buffer} input file path or bytes
 * @returns {Promise<{width:number|null, height:number|null, orientation:number}>}
 */
async function readGeometry(input, format) {
  const fmt = String(format || '').toLowerCase();
  const unknown = { width: null, height: null, orientation: 1 };
  if (RAW.has(fmt)) {
    // The main image of a RAW file is often described by a sub-directory sharp
    // doesn't report, so measure the preview that is actually displayed.
    const buf = Buffer.isBuffer(input) ? input : await fsp.readFile(input);
    const orientation = await exifOrientation(buf);
    const preview = await largestEmbeddedJpeg(buf);
    if (!preview) return { ...unknown, orientation };
    const m = await sharp(preview, { failOn: 'none' }).metadata();
    const deg = ORIENT_DEG[orientation];
    const { width, height } = deg ? m : m.autoOrient || m;
    return deg === 90 || deg === 270 ? { width: height, height: width, orientation } : { width, height, orientation };
  }
  try {
    const m = await sharp(input, { failOn: 'none' }).metadata();
    if (m.width && m.height) {
      // HEIC stores its rotation in the container and reports the turned size;
      // its EXIF tag is informational only.
      if (HEIF.has(fmt)) return { width: m.width, height: m.height, orientation: 1 };
      const orientation = m.orientation || 1;
      return orientation >= 5
        ? { width: m.height, height: m.width, orientation }
        : { width: m.width, height: m.height, orientation };
    }
  } catch (_) { /* unreadable header */ }
  if (!HEIF.has(fmt)) return unknown;
  try {
    const decoded = await decodeHeic(Buffer.isBuffer(input) ? input : await fsp.readFile(input));
    if (!decoded) return unknown;
    const { width, height } = await decoded.metadata();
    return { width, height, orientation: 1 };
  } catch (_) { return unknown; }
}

/**
 * @param {string|Buffer} input file path or bytes
 * @param {string} format lowercase extension without the dot ('jpg', 'heic', ...)
 * @param {{width?:number, height?:number, quality:number}} tier the result fits inside width x height
 * @returns {Promise<Buffer>} JPEG bytes
 */
async function renderJpeg(input, format, { width, height, quality }) {
  const finish = (img) => img
    .resize({ width, height, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality })
    .toBuffer();

  const fmt = String(format || '').toLowerCase();
  if (!HEIF.has(fmt) && !RAW.has(fmt)) return finish(sharp(input, { failOn: 'none' }).rotate());

  const buf = Buffer.isBuffer(input) ? input : await fsp.readFile(input);
  if (HEIF.has(fmt)) {
    const img = await decodeHeic(buf).catch(() => null);
    if (img) return finish(img);
  }
  const preview = await largestEmbeddedJpeg(buf);
  if (preview) {
    const deg = RAW.has(fmt) ? ORIENT_DEG[await exifOrientation(buf)] : 0;
    const img = sharp(preview, { failOn: 'none' });
    return finish(deg ? img.rotate(deg) : img.rotate());
  }
  return finish(sharp(buf, { failOn: 'none' }).rotate());
}

/** Formats a browser can display directly (everything else needs renderJpeg). */
const BROWSER_NATIVE = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'bmp']);
const isBrowserNative = (format) => BROWSER_NATIVE.has(String(format || '').toLowerCase());

module.exports = { renderJpeg, readGeometry, isBrowserNative, largestEmbeddedJpeg };
