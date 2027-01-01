'use strict';

/*
 * How good is searching by content? Measured with the code the app uses, on photos people
 * took and described: COCO 2017 (cocodataset.org), any part of it.
 *
 *   node scripts/evaluate-search.js <model folder> <folder with images> <folder with annotations> <val2017|train2017> [cache.json] [--fresh]
 *
 * Every image in the folder is used. The validation photos chose the limits in relevance.js, so
 * results on them flatter. For an honest test use training photos that were never used before,
 * with --fresh, which asks the second set of questions in evaluation/queries.js.
 *
 * A photo is right if the object is outlined in it, or if people's captions mention the scene;
 * a trace of the object, or one of five captions, counts as right for precision and is left out
 * of recall. Absent: things no caption mentions, and each query after its photos were taken out.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');
const sharp = require('sharp');
const { createEncoder, pack, unit } = require('../src/services/discovery/encoder');
const { SCALE, STRONG, POSSIBLE, common, synonyms, score, phrasings } = require('../src/services/discovery/relevance');
const { scenes, absent, fresh, freshAbsent, languages } = require('./evaluation/queries');

const FRESH = process.argv.includes('--fresh');
const [dir, images, notes, set, cache] = process.argv.slice(2).filter((a) => a !== '--fresh');

async function child() {
  sharp.concurrency(1);
  os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  const e = await createEncoder(dir);
  process.on('message', async (names) => {
    const out = [];
    for (const n of names) out.push([n, pack(await e.image(await sharp(path.join(images, n)).resize(400, 400, { fit: 'inside' }).jpeg({ quality: 75 }).toBuffer())).toString('base64')]);
    process.send({ out, mb: Math.round(process.memoryUsage().rss / 1e6) });
  });
  process.send({ ready: true });
}

const dot = (a, b) => { let s = 0; for (let k = 0; k < 512; k++) s += a[k] * b[k]; return s; };
const mean = (l) => (l.reduce((a, b) => a + b, 0) / Math.max(1, l.length));
const sum = (l) => l.reduce((a, b) => a + b, 0);
const pc = (x) => (Number.isFinite(x) ? `${(100 * x).toFixed(0)}%` : 'none');
const rx = (p) => new RegExp(`\\b(${p})\\b`, 'i');

async function main() {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(notes, f)));
  const files = fs.readdirSync(images).filter((f) => f.endsWith('.jpg')).sort();
  const here = new Set(files);
  const inst = read(`instances_${set}.json`);
  const byId = new Map(inst.images.filter((i) => here.has(i.file_name)).map((i) => [i.id, i]));
  const cats = new Map(inst.categories.map((c) => [c.id, c.name]));
  const area = new Map();
  for (const a of inst.annotations) { const i = byId.get(a.image_id); if (!i) continue; const k = `${i.file_name}|${cats.get(a.category_id)}`; area.set(k, Math.max(area.get(k) || 0, a.area / (i.width * i.height))); }
  const captions = new Map(files.map((f) => [f, []]));
  for (const c of read(`captions_${set}.json`).annotations) { const i = byId.get(c.image_id); if (i) captions.get(i.file_name).push(c.caption); }

  const packed = new Map(cache && fs.existsSync(cache) ? JSON.parse(fs.readFileSync(cache)) : []);
  const todo = files.filter((f) => !packed.has(f));
  if (todo.length) {
    const [started, n] = [Date.now(), todo.length];
    let memory = 0;
    await Promise.all([0, 1, 2, 3].map(() => new Promise((resolve) => {
      const c = fork(__filename, process.argv.slice(2), { env: { ...process.env, CHILD: '1' } });
      c.on('message', (m) => {
        if (m.out) { for (const [k, v] of m.out) packed.set(k, v); memory = Math.max(memory, m.mb); }
        if (todo.length) c.send(todo.splice(0, 20)); else { c.kill(); resolve(); }
      });
    })));
    console.log(`described ${n} photos in ${((Date.now() - started) / 1000).toFixed(0)} s with 4 processes, ${memory} MB each`);
    if (cache) fs.writeFileSync(cache, JSON.stringify([...packed]));
  }
  const photos = files.map((f) => { const b = Buffer.from(packed.get(f), 'base64'); return unit(new Int8Array(b.buffer, b.byteOffset, 512)); });
  const commons = photos.map(common);
  const e = await createEncoder(dir);
  const ask = async (words) => {
    const total = new Float32Array(512);
    for (const t of phrasings(words)) (await e.text(t)).forEach((x, i) => { total[i] += x; });
    const q = unit(total);
    const same = synonyms(q);
    return photos.map((v, i) => score(SCALE * dot(v, q) - commons[i], commons[i], same.map((b) => dot(b, v))));
  };

  const mentioned = (ps) => files.map((f) => { const n = captions.get(f).filter((c) => ps.every((p) => rx(p).test(c))).length; return n > 1 ? 2 : n; });
  const objects = [...cats.values()].map((c) => ({ words: c, kind: 'object', truth: files.map((f) => { const a = area.get(`${f}|${c}`); return a === undefined ? 0 : a > 0.01 ? 2 : 1; }) }));
  const described = FRESH ? Object.entries(fresh).flatMap(([kind, l]) => l.map(([words, ps]) => ({ words, kind, truth: mentioned(ps) }))) : scenes.map(([words, ps]) => ({ words, kind: 'scene', truth: mentioned(ps) }));
  const few = described.filter((q) => q.truth.filter((t) => t === 2).length < 4).map((q) => q.words);
  const queries = [...objects, ...described].filter((q) => q.truth.filter((t) => t === 2).length >= 4);

  const rows = [];
  for (const q of queries) {
    const s = await ask(q.words);
    const order = s.map((x, i) => [x, q.truth[i], files[i]]).sort((a, b) => b[0] - a[0]);
    const over = (limit) => order.filter((o) => o[0] > limit);
    const first = (n) => mean(order.slice(0, n).map((o) => +!!o[1]));
    rows.push({ ...q, p5: first(5), p10: first(10), right: q.truth.filter((t) => t === 2).length, strong: over(STRONG), shown: over(POSSIBLE), removed: order.find((o) => !o[1])[0] });
  }
  console.log(`${files.length} photos, ${rows.length} queries${few.length ? ` (left out, fewer than 4 photos: ${few.join(', ')})` : ''}`);
  const precision = (l, key) => { const all = l.flatMap((r) => r[key]); return `${pc(all.filter((o) => o[1]).length / all.length)} of ${all.length}`; };
  for (const kind of [...new Set(rows.map((r) => r.kind)), null]) {
    const l = rows.filter((r) => !kind || r.kind === kind);
    console.log(`${(kind || 'all').padEnd(13)} ${String(l.length).padStart(3)} queries: P@5 ${pc(mean(l.map((r) => r.p5)))}, P@10 ${pc(mean(l.map((r) => r.p10)))}; sure results right ${precision(l, 'strong')}, all results ${precision(l, 'shown')}; anything shown for ${l.filter((r) => r.shown.length).length}`);
  }
  // The same objects, large or tiny in the picture: how many of the photos with them are shown.
  for (const [name, lo, hi] of [['tiny (under 1% of the picture)', 0, 0.01], ['small (1 to 5%)', 0.01, 0.05], ['medium (5 to 20%)', 0.05, 0.2], ['large', 0.2, 2]]) {
    let [n, found] = [0, 0];
    for (const r of rows.filter((x) => x.kind === 'object')) {
      const got = new Set(r.shown.map((o) => o[2]));
      for (const f of files) { const a = area.get(`${f}|${r.words}`); if (a > lo && a <= hi) { n++; if (got.has(f)) found++; } }
    }
    console.log(`object ${name}: shown in ${pc(found / n)} of ${n} photos`);
  }
  const gone = [];
  for (const [words, pattern] of FRESH ? freshAbsent : absent) {
    const s = await ask(words);
    const seen = files.map((f) => captions.get(f).some((c) => rx(pattern).test(c)));
    gone.push({ words, top: Math.max(...s.filter((_, i) => !seen[i])), n: s.filter((x, i) => !seen[i] && x > POSSIBLE).length });
  }
  const say = (l) => `${l.filter((x) => x > STRONG).length} sure, ${l.filter((x) => x > POSSIBLE && x <= STRONG).length} unsure, ${l.filter((x) => x <= POSSIBLE).length} nothing`;
  console.log(`absent (${gone.length}): ${say(gone.map((g) => g.top))}; photos shown for each, median ${gone.map((g) => g.n).sort((a, b) => a - b)[gone.length >> 1]}`);
  console.log(`their photos taken out (${rows.length}): ${say(rows.map((r) => r.removed))}`);
  console.log('sure of something absent:', gone.filter((g) => g.top > STRONG).map((g) => g.words).join(', ') || 'none');
  console.log('worst P@10:', [...rows].sort((a, b) => a.p10 - b.p10).slice(0, 8).map((r) => `${r.words} ${r.p10}`).join(', '));
  if (FRESH) {
    const known = new Map([...Object.values(fresh).flat(), ...scenes]);
    for (const [language, list] of Object.entries(languages)) {
      const [p, en, any] = [[], [], []];
      for (const [english, words] of Object.entries(list)) {
        const truth = mentioned(known.get(english));
        const best = async (w) => { const s = await ask(w); const o = s.map((x, i) => [x, truth[i]]).sort((a, b) => b[0] - a[0]); return [mean(o.slice(0, 10).map((x) => +!!x[1])), o[0][0] > POSSIBLE]; };
        const [a, shown] = await best(words);
        p.push(a); any.push(+shown); en.push((await best(english))[0]);
      }
      console.log(`${language.padEnd(8)} P@10 ${pc(mean(p))} (English ${pc(mean(en))}), something shown for ${sum(any)} of ${any.length}`);
    }
  }
  process.exit();
}

if (process.env.CHILD) child(); else main().catch((e) => { console.error(e); process.exit(1); });
