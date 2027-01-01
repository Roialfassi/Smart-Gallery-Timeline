'use strict';

/**
 * Pixel work on planar YUV 4:2:0 frames (BT.709, limited range), the format the
 * encoder wants anyway: half the bytes of RGB to mix, copy and pipe.
 */

function makeFrame(w, h, buffer) {
  const n = w * h;
  const data = buffer ? new Uint8Array(buffer, 0, (n * 3) / 2) : new Uint8Array((n * 3) / 2);
  return { w, h, data, planes: [
    { w, h, d: data.subarray(0, n) },
    { w: w / 2, h: h / 2, d: data.subarray(n, n + n / 4) },
    { w: w / 2, h: h / 2, d: data.subarray(n + n / 4) },
  ] };
}

const yOf = (r, g, b) => 16 + 0.18259 * r + 0.61423 * g + 0.06201 * b;
const uOf = (r, g, b) => 128 - 0.10064 * r - 0.33857 * g + 0.43922 * b;
const vOf = (r, g, b) => 128 + 0.43922 * r - 0.39894 * g - 0.04027 * b;

function yuvColor(hex) {
  const n = parseInt(hex.slice(1), 16);
  const c = [n >> 16, (n >> 8) & 255, n & 255];
  return [yOf(...c), uOf(...c), vOf(...c)];
}

function fill(frame, color) {
  frame.planes.forEach((p, i) => p.d.fill(Math.round(color[i])));
}

function fromRgb(src, w, h, channels = 3) {
  const f = makeFrame(w, h);
  const [Y, U, V] = f.planes;
  for (let i = 0, j = 0; i < w * h; i++, j += channels) Y.d[i] = yOf(src[j], src[j + 1], src[j + 2]) + 0.5;
  const stride = w * channels;
  for (let y = 0, o = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2, o++) {
      const a = y * stride + x * channels;
      const b = a + channels, c = a + stride, d = c + channels;
      const r = (src[a] + src[b] + src[c] + src[d]) / 4;
      const g = (src[a + 1] + src[b + 1] + src[c + 1] + src[d + 1]) / 4;
      const bl = (src[a + 2] + src[b + 2] + src[c + 2] + src[d + 2]) / 4;
      U.d[o] = uOf(r, g, bl) + 0.5;
      V.d[o] = vOf(r, g, bl) + 0.5;
    }
  }
  return f;
}

/** Back to RGB, for preview stills. */
function toRgb(f) {
  const out = Buffer.allocUnsafe(f.w * f.h * 3);
  const [Y, U, V] = f.planes;
  const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v + 0.5);
  for (let y = 0, o = 0; y < f.h; y++) {
    for (let x = 0; x < f.w; x++, o += 3) {
      const c = (y >> 1) * U.w + (x >> 1);
      const l = 1.16438 * (Y.d[y * f.w + x] - 16);
      const u = U.d[c] - 128, v = V.d[c] - 128;
      out[o] = clamp(l + 1.79274 * v);
      out[o + 1] = clamp(l - 0.21325 * u - 0.53291 * v);
      out[o + 2] = clamp(l + 2.1124 * u);
    }
  }
  return out;
}

/** An RGBA picture with straight alpha, ready to be laid over frames. */
function overlayFromRgba(src, w, h) {
  const f = fromRgb(src, w, h, 4);
  const [, U, V] = f.planes;
  const a = new Uint8Array(w * h);
  for (let i = 0; i < a.length; i++) a[i] = src[i * 4 + 3];
  const ac = new Uint8Array((w * h) / 4);
  // Colour under transparent pixels is meaningless, so weight it by alpha.
  for (let y = 0, o = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2, o++) {
      let r = 0, g = 0, b = 0, sum = 0;
      for (const i of [y * w + x, y * w + x + 1, (y + 1) * w + x, (y + 1) * w + x + 1]) {
        r += src[i * 4] * a[i]; g += src[i * 4 + 1] * a[i]; b += src[i * 4 + 2] * a[i]; sum += a[i];
      }
      ac[o] = sum / 4;
      if (sum) {
        U.d[o] = uOf(r / sum, g / sum, b / sum) + 0.5;
        V.d[o] = vOf(r / sum, g / sum, b / sum) + 0.5;
      }
    }
  }
  return { frame: f, alpha: [a, ac, ac] };
}

/** Lay `src` over `dst` at (x, y); `alpha` planes are optional, `opacity` is 0..1. */
function blit(dst, src, x, y, { alpha = null, opacity = 1 } = {}) {
  const k = Math.round(opacity * 256);
  for (let p = 0; p < 3; p++) {
    const s = src.planes[p], d = dst.planes[p];
    const ox = p ? x / 2 : x, oy = p ? y / 2 : y;
    for (let row = 0; row < s.h; row++) {
      const so = row * s.w, to = (oy + row) * d.w + ox;
      if (!alpha && k === 256) { d.d.set(s.d.subarray(so, so + s.w), to); continue; }
      const A = alpha && alpha[p];
      for (let i = 0; i < s.w; i++) {
        const a = A ? (A[so + i] * k * 257) >> 16 : k;
        if (a) d.d[to + i] += ((s.d[so + i] - d.d[to + i]) * a + 128) >> 8;
      }
    }
  }
}

/** out = a + (b - a) * t, over whole frames. */
function mix(out, a, b, t) {
  const k = Math.round(t * 256), j = 256 - k;
  const O = out.data, A = a.data, B = b.data;
  for (let i = 0; i < O.length; i++) O[i] = (A[i] * j + B[i] * k + 128) >> 8;
}

/** `b` pushes `a` out to the left; `t` 0..1. */
function slide(out, a, b, t) {
  const by = Math.round((t * out.w) / 2) * 2; // whole colour pixels
  for (let p = 0; p < 3; p++) {
    const O = out.planes[p], A = a.planes[p].d, B = b.planes[p].d;
    const off = p ? by / 2 : by;
    for (let y = 0, o = 0; y < O.h; y++, o += O.w) {
      O.d.set(A.subarray(o + off, o + O.w), o);
      O.d.set(B.subarray(o, o + off), o + O.w - off);
    }
  }
}

/** Bilinear sample of the window {x, y, s} of `tex` into the pane of `dst`. */
function sample(dst, pane, tex, win) {
  const still = win.s === 1 && win.x === 0 && win.y === 0;
  if (still && tex.w === pane.w && tex.h === pane.h) { blit(dst, tex, pane.x, pane.y); return; }
  for (let p = 0; p < 3; p++) {
    const half = p ? 2 : 1;
    const S = tex.planes[p], D = dst.planes[p];
    const w = pane.w / half, h = pane.h / half;
    const x0 = win.x / half, y0 = win.y / half;
    const src = S.d, out = D.d, sw = S.w;
    const xi = new Int32Array(w), xf = new Int32Array(w);
    for (let x = 0; x < w; x++) {
      const v = Math.max(0, Math.min(sw - 1.001, x0 + (x + 0.5) * win.s - 0.5));
      xi[x] = v; xf[x] = (v - xi[x]) * 256;
    }
    for (let y = 0; y < h; y++) {
      const v = Math.max(0, Math.min(S.h - 1.001, y0 + (y + 0.5) * win.s - 0.5));
      const yi = v | 0, f = ((v - yi) * 256) | 0, g = 256 - f;
      const a = yi * sw;
      const o = (pane.y / half + y) * D.w + pane.x / half;
      for (let x = 0; x < w; x++) {
        const i = a + xi[x], q = xf[x], r = 256 - q;
        out[o + x] = ((src[i] * r + src[i + 1] * q) * g + (src[i + sw] * r + src[i + sw + 1] * q) * f + 32768) >> 16;
      }
    }
  }
}

/** Antialiased thick line with round ends; a zero-length line is a dot. */
function line(frame, x0, y0, x1, y1, radius, color, opacity = 1) {
  for (let p = 0; p < 3; p++) {
    const P = frame.planes[p];
    const z = p ? 0.5 : 1;
    const ax = x0 * z, ay = y0 * z, dx = (x1 - x0) * z, dy = (y1 - y0) * z, r = radius * z;
    const len2 = dx * dx + dy * dy;
    const minX = Math.max(0, Math.floor(Math.min(ax, ax + dx) - r - 1));
    const maxX = Math.min(P.w - 1, Math.ceil(Math.max(ax, ax + dx) + r + 1));
    const minY = Math.max(0, Math.floor(Math.min(ay, ay + dy) - r - 1));
    const maxY = Math.min(P.h - 1, Math.ceil(Math.max(ay, ay + dy) + r + 1));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5 - ax, py = y + 0.5 - ay;
        const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
        const cover = r + 0.5 - Math.hypot(px - t * dx, py - t * dy);
        if (cover <= 0) continue;
        const i = y * P.w + x;
        P.d[i] += (color[p] - P.d[i]) * Math.min(1, cover) * opacity;
      }
    }
  }
}

module.exports = { makeFrame, yuvColor, fill, fromRgb, toRgb, overlayFromRgba, blit, mix, slide, sample, line };
