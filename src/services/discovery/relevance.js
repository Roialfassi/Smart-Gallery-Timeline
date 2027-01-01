'use strict';

const fs = require('fs');
const path = require('path');
const concepts = require('./concepts');
const { KEY } = require('./model');

/**
 * How well words fit a photo, in a way that can be compared between searches.
 *
 * Closeness alone can't be: some words are close to everything and some photos to every
 * word. So the words compete with 224 everyday ones (concepts.js): the score says how much
 * better they fit the photo than those together. `common` is the photo's side of that and
 * is worked out once, when the photo is read.
 *
 * Everyday words that mean the same as those searched for don't compete: "a helicopter" would
 * otherwise rule itself out, while "an owl", which isn't on the list, meets no resistance.
 *
 * The limits were chosen on the COCO 2017 validation photos and tested once on others, see
 * scripts/evaluate-search.js and Docs/improvement/BENCHMARKS.md. They are no probabilities and
 * are never shown as such.
 */
const SCALE = 50;
const STRONG = 0.1;
const POSSIBLE = -1.8;
/** Below this, leaving out synonyms can't lift a photo into the results; the lowest that did was at -2.7. */
const HOPELESS = -5;
const SAME = 0.93; // this close, two descriptions mean the same

/** Directions of the everyday words, made by scripts/make-concepts.js. */
let bank = null;
function bankOf() {
  if (bank) return bank;
  const raw = fs.readFileSync(path.join(__dirname, `concepts-${KEY}.bin`));
  const all = new Int8Array(raw.buffer, raw.byteOffset, raw.length);
  bank = concepts.map((_, i) => {
    const v = Float32Array.from(all.subarray(i * 512, (i + 1) * 512));
    const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return v.map((x) => x / n);
  });
  return bank;
}

const dot = (a, b) => { let s = 0; for (let i = 0; i < 512; i++) s += a[i] * b[i]; return s; };

/** How well everyday words fit a picture. `v` has length one. */
function common(v) {
  const s = bankOf().map((b) => SCALE * dot(b, v));
  const top = Math.max(...s);
  return top + Math.log(s.reduce((n, x) => n + Math.exp(x - top), 0));
}

/** The everyday words that mean the same as the search, whose direction is `q`. */
const synonyms = (q) => bankOf().filter((b) => dot(b, q) > SAME);
/** The score of a photo without them. `raw` is closeness minus `common`, `ofSynonyms` their closeness to the photo. */
function score(raw, commonOfPhoto, ofSynonyms) {
  let rest = 1;
  for (const s of ofSynonyms) rest -= Math.exp(SCALE * s - commonOfPhoto);
  return raw - Math.log(Math.max(rest, 0.001));
}

/** What to look for: the words as they are and as a caption; together they do better than either. */
const phrasings = (words) => [words, `a photo of ${words}`];

const level = (score) => (score > STRONG ? 'strong' : score > POSSIBLE ? 'possible' : null);

module.exports = { HOPELESS, SCALE, STRONG, POSSIBLE, common, synonyms, score, phrasings, level };
