'use strict';

const sharp = require('sharp');
const { renderJpeg, isBrowserNative } = require('../imagedecode');

/**
 * What can be measured about one photo from its pixels: how sharp it is, how it is
 * exposed, and a short description of what it looks like for comparing it with others.
 * No model, no network; the same picture always gives the same numbers.
 *
 * Raise VERSION whenever a number would come out differently. Photos analysed by an older
 * version are then analysed again.
 */
const VERSION = 1;

const SIDE = 1024; // about what a screen shows, so blur that nobody would see doesn't count
const TILES = 6;

/** The picture as displayed, at most SIDE pixels wide or high. */
async function load(input, format) {
  // The camera's decoder is slow for these; its embedded preview is what people see.
  const source = isBrowserNative(format) ? input : await renderJpeg(input, format, { width: SIDE, height: SIDE, quality: 92 });
  const { data, info } = await sharp(source, { failOn: 'none', sequentialRead: true }).rotate()
    .resize(SIDE, SIDE, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height, channels: info.channels };
}

function luminance({ data, w, h, channels }) {
  const y = new Uint8Array(w * h);
  if (channels < 3) { for (let i = 0; i < y.length; i++) y[i] = data[i * channels]; return y; }
  for (let i = 0, j = 0; i < y.length; i++, j += channels) y[i] = (data[j] * 77 + data[j + 1] * 151 + data[j + 2] * 28) >> 8;
  return y;
}

const EDGE = 3;

/** Each pixel averaged with its neighbours, weights 1-2-1 both ways. */
function smooth(y, w, h) {
  const across = new Uint16Array(y.length);
  const out = new Uint8Array(y.length);
  for (let r = 0; r < h; r++) {
    for (let c = 0, i = r * w; c < w; c++, i++) across[i] = y[c ? i - 1 : i] + 2 * y[i] + y[c < w - 1 ? i + 1 : i];
  }
  for (let r = 0; r < h; r++) {
    const up = r ? -w : 0;
    const down = r < h - 1 ? w : 0;
    for (let i = r * w, end = i + w; i < end; i++) out[i] = (across[i + up] + 2 * across[i] + across[i + down] + 8) >> 4;
  }
  return out;
}

/**
 * Sharpness from 0 (nothing but blur) to 1, after Crete et al., "The blur effect" (2007):
 * blurring a sharp picture changes it a lot, blurring a blurred one hardly at all.
 *
 * Measured per tile, and the sharpest tiles decide: a portrait before a soft background is
 * a sharp photo. Flat tiles such as sky say nothing and are left out. Movement blurs in one
 * direction only, so the softer direction counts. Grain is as fine as the sharpest detail
 * and would make a blurred night shot look sharp, so the picture is smoothed a little
 * first and differences too small to be an edge are ignored.
 */
function sharpness(raw, w, h) {
  const y = smooth(raw, w, h);
  const tw = Math.floor(w / TILES);
  const th = Math.floor(h / TILES);
  if (tw < 24 || th < 24) return { sharpness: null, detail: 0 };
  const R = 4; // blur over nine pixels
  const tiles = [];
  for (let ty = 0; ty < TILES; ty++) {
    for (let tx = 0; tx < TILES; tx++) {
      const dir = [];
      let energy = 0;
      for (const [step, along] of [[1, 'x'], [w, 'y']]) {
        let before = 0;
        let lost = 0;
        // Every other line is enough and halves the work.
        const lines = along === 'x' ? th : tw;
        const length = along === 'x' ? tw : th;
        for (let l = 0; l < lines; l += 2) {
          const start = along === 'x' ? (ty * th + l) * w + tx * tw : ty * th * w + tx * tw + l;
          let sum = 0;
          for (let k = 0; k < 2 * R + 1; k++) sum += y[start + k * step];
          let prevBlur = sum / 9;
          for (let k = R + 1; k < length - R; k++) {
            const at = start + k * step;
            sum += y[at + R * step] - y[at - (R + 1) * step];
            const blur = sum / 9;
            const d = Math.max(0, Math.abs(y[at] - y[at - step]) - EDGE);
            const b = Math.abs(blur - prevBlur);
            prevBlur = blur;
            before += d;
            if (d > b) lost += d - b;
          }
        }
        const n = (lines / 2) * (length - 2 * R - 1);
        energy += before / n;
        dir.push(before ? lost / before : 0);
      }
      tiles.push({ s: Math.min(dir[0], dir[1]), energy: energy / 2 });
    }
  }
  const textured = tiles.filter((t) => t.energy > 0.15).sort((a, b) => b.s - a.s);
  const detail = tiles.reduce((n, t) => n + t.energy, 0) / tiles.length;
  if (textured.length < 3) { // no edges anywhere: badly blurred, or fog or a wall, which have little contrast
    const { low, high } = exposure(raw);
    return { sharpness: high - low > 110 ? 0 : null, detail };
  }
  const top = textured.slice(0, Math.max(3, Math.round(textured.length * 0.25)));
  return { sharpness: top.reduce((n, t) => n + t.s, 0) / top.length, detail };
}

/** Brightness statistics, 0..255, and the shares lost to pure white and pure black. */
function exposure(y) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < y.length; i++) hist[y[i]]++;
  const at = (q) => { let n = 0; for (let v = 0; v < 256; v++) { n += hist[v]; if (n >= q * y.length) return v; } return 255; };
  let white = 0;
  let black = 0;
  let sum = 0;
  for (let v = 0; v < 256; v++) { sum += v * hist[v]; if (v >= 252) white += hist[v]; if (v <= 4) black += hist[v]; }
  return { mean: sum / y.length, low: at(0.05), median: at(0.5), high: at(0.95), white: white / y.length, black: black / y.length };
}

/* ----------------------------------- likeness ---------------------------------- */

const LOOK = { hash: 8, layout: 5 * 5 * 3, shapes: 4 * 4 * 8, colours: 64 };
const LOOK_BYTES = LOOK.hash + LOOK.layout + LOOK.shapes + LOOK.colours;

/**
 * A description of what the picture looks like, 275 bytes:
 *   hash     which way brightness runs across a 9 x 8 grid, one bit each. Equal for copies
 *   layout   average colour of a 5 x 5 grid (YCbCr)
 *   shapes   directions of the edges in a 4 x 4 grid, eight directions each
 *   colours  how much of the picture has each of 64 colours, wherever it is
 */
async function look({ data, w, h, channels }) {
  const small = (sw, sh) => sharp(data, { raw: { width: w, height: h, channels } }).toColourspace('srgb').removeAlpha()
    .resize(sw, sh, { fit: 'fill' }).raw().toBuffer();
  const [nine, big] = await Promise.all([small(9, 8), small(80, 80)]);
  const per = big.length / 6400; // one channel for grey pictures
  const rgb = (buf, i) => (per === 3 ? [buf[i * 3], buf[i * 3 + 1], buf[i * 3 + 2]] : [buf[i], buf[i], buf[i]]);
  const luma = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
  const out = Buffer.alloc(LOOK_BYTES);
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) if (luma(rgb(nine, r * 9 + c)) > luma(rgb(nine, r * 9 + c + 1)) + 0.5) out[r] |= 1 << c;
  }
  const Y = new Float32Array(6400);
  const layout = new Float64Array(75);
  const colours = new Float64Array(64);
  for (let i = 0; i < 6400; i++) {
    const c = rgb(big, i);
    const l = luma(c);
    Y[i] = l;
    const cell = (Math.floor(Math.floor(i / 80) / 16) * 5 + Math.floor((i % 80) / 16)) * 3;
    layout[cell] += l;
    layout[cell + 1] += 128 + 0.564 * (c[2] - l);
    layout[cell + 2] += 128 + 0.713 * (c[0] - l);
    colours[(c[0] >> 6) * 16 + (c[1] >> 6) * 4 + (c[2] >> 6)]++;
  }
  let at = LOOK.hash;
  for (const v of layout) out[at++] = Math.max(0, Math.min(255, v / 256));
  const cells = new Float64Array(128);
  for (let r = 1; r < 79; r++) {
    for (let c = 1; c < 79; c++) {
      const i = r * 80 + c;
      const gx = Y[i + 1] - Y[i - 1];
      const gy = Y[i + 80] - Y[i - 80];
      const m = Math.hypot(gx, gy);
      if (m < 6) continue;
      const bin = Math.floor(((Math.atan2(gy, gx) / Math.PI + 1) % 1) * 8) & 7; // a direction and its opposite are the same edge
      cells[(Math.floor(r / 20) * 4 + Math.floor(c / 20)) * 8 + bin] += Math.sqrt(m);
    }
  }
  let norm = 0;
  for (const v of cells) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (const v of cells) out[at++] = Math.min(255, (v / norm) * 512);
  for (const v of colours) out[at++] = Math.min(255, Math.round(Math.sqrt(v / 6400) * 255));
  return out;
}

const BITS = Uint8Array.from({ length: 256 }, (_, i) => { let n = 0; for (let v = i; v; v &= v - 1) n++; return n; });

/** The differences between two descriptions, each from 0 (equal). */
function differences(a, b) {
  let bits = 0;
  for (let i = 0; i < 8; i++) bits += BITS[a[i] ^ b[i]];
  let at = LOOK.hash;
  let layout = 0;
  for (let i = 0; i < LOOK.layout; i++, at++) layout += Math.abs(a[at] - b[at]) * (i % 3 ? 1.6 : 1);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < LOOK.shapes; i++, at++) { dot += a[at] * b[at]; na += a[at] * a[at]; nb += b[at] * b[at]; }
  let same = 0;
  for (let i = 0; i < LOOK.colours; i++, at++) same += a[at] * b[at];
  return {
    hash: bits / 64,
    layout: layout / LOOK.layout / 255,
    shapes: na && nb ? 1 - dot / Math.sqrt(na * nb) : na === nb ? 0 : 1,
    colours: Math.max(0, 1 - same / 65025),
  };
}

/**
 * Everything about one photo.
 * @param {string|Buffer} input the file, or a preview of it when the file is out of reach
 */
async function analyse(input, format) {
  const img = await load(input, format);
  const y = luminance(img);
  return { ...sharpness(y, img.w, img.h), ...exposure(y), look: await look(img) };
}

module.exports = { VERSION, analyse, sharpness, exposure, look, differences, luminance, load, LOOK_BYTES };
