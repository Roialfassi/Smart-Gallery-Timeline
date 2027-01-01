'use strict';

/*
 * Finds faces (YuNet, MIT) and measures them (SFace, Apache 2.0) on one processor thread.
 * As a process it answers { file } with { faces: [{ box, score, side, v }] }.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const sharp = require('sharp');

const SIDE = 640;
const READ = 1600; // small faces are measured from a larger copy than they are found in
const EYES = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];

async function createEngine(dir) {
  const ort = await import(pathToFileURL(path.join(dir, 'ort.wasm.bundle.min.mjs')).href);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmBinary = fs.readFileSync(path.join(dir, 'ort-wasm-simd-threaded.wasm'));
  ort.env.logLevel = 'error';
  const open = (name) => ort.InferenceSession.create(fs.readFileSync(path.join(dir, name)), { executionProviders: ['wasm'] });
  const [finder, measurer] = [await open('yunet.onnx'), await open('sface.onnx')];

  async function find(px, w, h, least) {
    const out = await finder.run({ input: new ort.Tensor('float32', px, [1, 3, SIDE, SIDE]) });
    const found = [];
    for (const s of [8, 16, 32]) {
      const [cls, obj, box, pts] = ['cls', 'obj', 'bbox', 'kps'].map((k) => out[`${k}_${s}`].data);
      const cols = SIDE / s;
      for (let i = 0; i < cls.length; i++) {
        const score = Math.sqrt(Math.min(1, Math.max(0, cls[i])) * Math.min(1, Math.max(0, obj[i])));
        if (score < least) continue;
        const [c, r] = [i % cols, Math.floor(i / cols)];
        const [bw, bh] = [Math.exp(box[i * 4 + 2]) * s, Math.exp(box[i * 4 + 3]) * s];
        found.push({ score, box: [(c + box[i * 4]) * s - bw / 2, (r + box[i * 4 + 1]) * s - bh / 2, bw, bh], points: EYES.map((_, k) => [(pts[i * 10 + k * 2] + c) * s, (pts[i * 10 + k * 2 + 1] + r) * s]) });
      }
    }
    found.sort((a, b) => b.score - a.score);
    const over = (a, b) => { const x = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]); const y = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]); const both = Math.max(0, x) * Math.max(0, y); return both / (a[2] * a[3] + b[2] * b[3] - both); };
    return found.filter((f, i) => f.box[0] < w && f.box[1] < h && !found.slice(0, i).some((g) => !g.gone && over(f.box, g.box) > 0.3 && (f.gone = true)));
  }

  /** Turn, scale and move the face so that eyes, nose and mouth are where SFace expects them. */
  async function measure({ data, info }, points) {
    const mid = (l) => [l.reduce((s, p) => s + p[0], 0) / 5, l.reduce((s, p) => s + p[1], 0) / 5];
    const [from, to] = [mid(EYES), mid(points)];
    let [re, im, n] = [0, 0, 0];
    EYES.forEach(([x, y], i) => { const [a, b, c, d] = [x - from[0], y - from[1], points[i][0] - to[0], points[i][1] - to[1]]; re += a * c + b * d; im += a * d - b * c; n += a * a + b * b; });
    [re, im] = [re / n, im / n];
    const px = new Float32Array(3 * 112 * 112);
    const { width: w, height: h } = info;
    for (let y = 0; y < 112; y++) {
      for (let x = 0; x < 112; x++) {
        const [a, b] = [x - from[0], y - from[1]];
        const [sx, sy] = [re * a - im * b + to[0], im * a + re * b + to[1]];
        const [x0, y0] = [Math.floor(sx), Math.floor(sy)];
        const [fx, fy] = [sx - x0, sy - y0];
        for (let c = 0; c < 3; c++) {
          const at = (u, v) => (u < 0 || v < 0 || u >= w || v >= h ? 0 : data[(v * w + u) * 3 + c]);
          px[c * 12544 + y * 112 + x] = (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
        }
      }
    }
    const v = Object.values(await measurer.run({ data: new ort.Tensor('float32', px, [1, 3, 112, 112]) }))[0].data;
    const len = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return Array.from(v, (x) => Math.round((x / len) * 1e4) / 1e4);
  }

  return {
    async faces(file, least = 0.8) {
      const big = await sharp(file, { failOn: 'none' }).rotate().flatten({ background: '#fff' }).toColourspace('srgb').resize(READ, READ, { fit: 'inside', withoutEnlargement: true }).toFormat('png', { compressionLevel: 0 }).toBuffer();
      const raw = await sharp(big).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
      if (raw.info.channels !== 3) return [];
      const k = SIDE / Math.max(raw.info.width, raw.info.height);
      const [w, h] = [Math.round(raw.info.width * k), Math.round(raw.info.height * k)];
      const small = await sharp(raw.data, { raw: raw.info }).resize(w, h, { fit: 'fill' }).raw().toBuffer();
      const px = new Float32Array(3 * SIDE * SIDE);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) px[c * SIDE * SIDE + y * SIDE + x] = small[(y * w + x) * 3 + 2 - c]; // blue first
      const list = [];
      for (const f of await find(px, w, h, least)) {
        const box = f.box.map((v) => v / k);
        list.push({ box: [box[0] / raw.info.width, box[1] / raw.info.height, box[2] / raw.info.width, box[3] / raw.info.height], score: f.score, side: Math.round(Math.min(box[2], box[3])), v: await measure(raw, f.points.map((p) => [p[0] / k, p[1] / k])) });
      }
      return list;
    },
  };
}

if (require.main === module) {
  try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (_) { /* not allowed: carry on */ }
  sharp.concurrency(1);
  const engine = createEngine(process.argv[2]);
  process.on('message', async ({ file, least }) => { const t = performance.now(); try { const faces = await (await engine).faces(file, least); process.send({ faces, ms: performance.now() - t, rss: process.memoryUsage().rss }); } catch (e) { process.send({ error: e.message }); } });
  process.on('disconnect', () => process.exit(0));
}
module.exports = { createEngine };
