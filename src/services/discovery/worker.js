'use strict';

/*
 * The process behind searching by content. It is started for one of two jobs:
 *   index   describes one picture at a time, for engine.js
 *   search  holds the descriptions of the open library and compares words with them
 * It reads the catalog, never writes to it, and has no use for the network. Its priority is
 * below normal: whatever the user does comes first.
 */
const os = require('os');
const { common, synonyms, score, phrasings, HOPELESS, SCALE, STRONG, POSSIBLE } = require('./relevance');

function serve(createEncoder) {
  try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (_) { /* not allowed: carry on */ }
  const dir = process.argv[2];
  const { pack, unit } = require('./encoder');
  let encoder = null;
  const ready = () => (encoder = encoder || createEncoder(dir));

  async function describe({ files }) {
    require('sharp').concurrency(1);
    const e = await ready();
    let error = 'No file';
    for (const file of files) {
      try {
        const v = await e.image(file);
        return { vector: pack(v), common: common(v) };
      } catch (err) { error = err.message; }
    }
    return { error, unreadable: true };
  }

  let library = null; // { file, key, ids, matrix, scale, commons }
  function load({ file, key, model }) {
    if (library && library.file === file && library.key === key) return;
    const db = new (require('better-sqlite3'))(file, { readonly: true });
    try {
      const from = `FROM photos p JOIN photo_vectors v ON v.content_hash = p.content_hash AND v.model = ? WHERE p.status = 'active' AND p.hidden = 0 AND v.vector IS NOT NULL`;
      const n = db.prepare(`SELECT COUNT(*) ${from}`).pluck().get(model);
      const ids = new Uint32Array(n);
      const commons = new Float32Array(n);
      const scale = new Float32Array(n);
      const matrix = new Int8Array(n * 512);
      let i = 0;
      for (const [id, vector, c] of db.prepare(`SELECT p.id, v.vector, v.common ${from} ORDER BY p.id`).raw().iterate(model)) {
        if (i === n) break;
        const v = new Int8Array(vector.buffer, vector.byteOffset, 512);
        matrix.set(v, i * 512);
        let s = 0;
        for (let k = 0; k < 512; k++) s += v[k] * v[k];
        scale[i] = SCALE / Math.sqrt(s || 1);
        ids[i] = id;
        commons[i++] = c;
      }
      library = { file, key, ids, matrix, scale, commons };
    } finally { db.close(); }
  }

  const asked = new Map(); // words -> direction
  async function directionOf(words) {
    if (asked.has(words)) return asked.get(words);
    const e = await ready();
    const sum = new Float32Array(512);
    for (const t of phrasings(words)) (await e.text(t)).forEach((x, i) => { sum[i] += x; });
    const v = unit(sum);
    if (asked.size > 500) asked.delete(asked.keys().next().value);
    asked.set(words, v);
    return v;
  }

  /** How close photo `i` is to each of a few directions. Apart from the loop in find(), which has to stay plain to be fast. */
  function closeness(directions, i) {
    const { matrix, scale } = library;
    const out = [];
    for (const b of directions) {
      let c = 0;
      for (let k = 0, at = i * 512; k < 512; k++, at++) c += b[k] * matrix[at];
      out.push((c * scale[i]) / SCALE);
    }
    return out;
  }

  async function find({ words, among, limit = 600, nearest = 24, ...where }) {
    const q = await directionOf(words);
    load(where);
    const { ids, matrix, scale, commons } = library;
    const allowed = among && new Set(among);
    const hits = [];
    const same = synonyms(q);
    const near = []; // the best few, however weak
    let compared = 0;
    for (let i = 0, at = 0; i < ids.length; i++, at += 512) {
      if (allowed && !allowed.has(ids[i])) continue;
      compared++;
      let s = 0;
      for (let k = 0; k < 512; k += 4) s += q[k] * matrix[at + k] + q[k + 1] * matrix[at + k + 1] + q[k + 2] * matrix[at + k + 2] + q[k + 3] * matrix[at + k + 3];
      s = s * scale[i] - commons[i];
      if (same.length && s > HOPELESS) s = score(s, commons[i], closeness(same, i));
      if (s > POSSIBLE) hits.push([s, ids[i]]);
      else if (near.length < nearest || s > near[near.length - 1][0]) { near.push([s, ids[i]]); near.sort((a, b) => b[0] - a[0]); if (near.length > nearest) near.pop(); }
    }
    hits.sort((a, b) => b[0] - a[0]);
    const strong = hits.filter(([s]) => s > STRONG);
    return { strong: strong.slice(0, limit).map((h) => h[1]), possible: hits.slice(strong.length, strong.length + limit).map((h) => h[1]), nearest: hits.length ? [] : near.map((h) => h[1]), compared };
  }

  process.on('message', async (m) => {
    try { process.send(m.words !== undefined ? await find(m) : m.warm ? (await ready(), { ok: true }) : await describe(m)); } catch (e) { process.send({ error: e.message }); }
  });
  process.on('disconnect', () => process.exit(0));
}

if (require.main === module) serve(require('./encoder').createEncoder);
module.exports = { serve };
