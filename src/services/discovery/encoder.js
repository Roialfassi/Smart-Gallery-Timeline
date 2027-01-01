'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const sharp = require('sharp');
const { createTokenizer } = require('./tokenizer');

/**
 * Pictures and words as directions in one space (CLIP): a picture lies close to words that
 * describe it. Runs in a process of its own, on one processor thread, without a graphics
 * card and without the network. `dir` holds the downloaded and checked files, see model.js.
 */

const SIDE = 224;
const DIM = 512;
const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];

function unit(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return Float32Array.from(v, (x) => x / n);
}

/** A direction in 512 bytes. Its length doesn't matter, so all of the range is used. */
function pack(v) {
  let most = 0;
  for (const x of v) most = Math.max(most, Math.abs(x));
  return Buffer.from(Int8Array.from(v, (x) => Math.round((x / (most || 1)) * 127)).buffer);
}

async function createEncoder(dir) {
  const ort = await import(pathToFileURL(path.join(dir, 'ort.wasm.bundle.min.mjs')).href);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmBinary = fs.readFileSync(path.join(dir, 'ort-wasm-simd-threaded.wasm'));
  ort.env.logLevel = 'error';
  const session = await ort.InferenceSession.create(fs.readFileSync(path.join(dir, 'model.onnx')), { executionProviders: ['wasm'] });
  const tokenize = createTokenizer(path.join(dir, 'merges.txt'));
  const blank = new ort.Tensor('float32', new Float32Array(3 * SIDE * SIDE), [1, 3, SIDE, SIDE]);
  const run = async (tokens, pixels) => {
    const shape = [1, tokens.length];
    const out = await session.run({
      input_ids: new ort.Tensor('int64', BigInt64Array.from(tokens, BigInt), shape),
      attention_mask: new ort.Tensor('int64', new BigInt64Array(tokens.length).fill(1n), shape), pixel_values: pixels,
    });
    return out;
  };
  const nothing = tokenize('').slice(0, 2);

  return {
    /** The direction of a picture: a file or its bytes. A small preview is all it needs. */
    async image(input) {
      const { data, info } = await sharp(input, { failOn: 'none' }).rotate().flatten({ background: '#fff' }).toColourspace('srgb').removeAlpha()
        .resize(SIDE, SIDE, { fit: 'cover', kernel: 'cubic' }).raw().toBuffer({ resolveWithObject: true });
      const px = new Float32Array(3 * SIDE * SIDE);
      const step = info.channels;
      for (let c = 0; c < 3; c++) {
        const from = step === 3 ? c : 0; // grey pictures have one channel
        for (let i = 0, j = from, o = c * SIDE * SIDE; i < SIDE * SIDE; i++, j += step) px[o + i] = (data[j] / 255 - MEAN[c]) / STD[c];
      }
      return unit((await run(nothing, new ort.Tensor('float32', px, [1, 3, SIDE, SIDE]))).image_embeds.data);
    },
    async text(words) { return unit((await run(tokenize(words), blank)).text_embeds.data); },
  };
}

module.exports = { createEncoder, pack, unit, DIM };
