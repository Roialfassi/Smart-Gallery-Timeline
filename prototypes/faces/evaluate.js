'use strict';

/*
 * How well does it work? Labelled Faces in the Wild for finding and grouping, COCO pictures
 * without people for faces that aren't there.
 *
 *   node prototypes/faces/evaluate.js <lfw> <models> <cache file> [coco pictures] [coco instances json]
 *
 * People are split in two halves. The limit is chosen on one and tested on the other.
 */
const fs = require('fs');
const path = require('path');
const { lane } = require('../../src/services/lane');
const { group } = require('./grouping');

const [lfw, models, cache, coco, instances] = process.argv.slice(2);
const MOST = 12; // photos of one person, or a few celebrities would decide everything
const pct = (a, b) => `${((100 * a) / b).toFixed(1)}%`;

(async () => {
  const people = fs.readdirSync(lfw).filter((d) => fs.statSync(path.join(lfw, d)).isDirectory()).sort();
  const several = people.map((d) => [d, fs.readdirSync(path.join(lfw, d)).filter((f) => f.endsWith('.jpg')).sort().slice(0, MOST)]);
  const pick = [...several.filter(([, f]) => f.length > 1).filter((_, i) => i % 3 === 0), ...several.filter(([, f]) => f.length === 1).filter((_, i) => i % 10 === 0)];
  const jobs = pick.flatMap(([who, f], i) => f.map((x) => ({ key: `${who}/${x}`, file: path.join(lfw, who, x), who, half: i % 2 })));
  const empty = [];
  if (coco) {
    const { images, annotations } = JSON.parse(fs.readFileSync(instances, 'utf8'));
    const withPeople = new Set(annotations.filter((a) => a.category_id === 1).map((a) => a.image_id));
    for (const im of images.filter((x) => !withPeople.has(x.id)).slice(0, 500)) empty.push({ key: `coco/${im.file_name}`, file: path.join(coco, im.file_name) });
  }
  const seen = fs.existsSync(cache) ? JSON.parse(fs.readFileSync(cache, 'utf8')) : {};
  const todo = [...jobs, ...empty].filter((j) => !seen[j.key]);
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 6 }, async () => {
    const l = lane(path.join(__dirname, 'engine.js'), [models]);
    while (todo.length) { const j = todo.pop(); seen[j.key] = await l.ask({ file: j.file }); }
    l.stop();
  }));
  fs.writeFileSync(cache, JSON.stringify(seen));
  console.log(`${jobs.length} photos of ${pick.length} people and ${empty.length} without people, ${((Date.now() - t0) / 1000).toFixed(0)} s with 6 processes`);

  // Pictures in LFW are centred on the person they are named after.
  const main = (r) => (r.faces || []).filter((f) => f.box[0] < 0.5 && f.box[0] + f.box[2] > 0.5 && f.box[1] < 0.5 && f.box[1] + f.box[3] > 0.5).sort((a, b) => b.side - a.side)[0];
  const faces = jobs.map((j) => ({ ...j, id: j.key, face: main(seen[j.key]) }));
  console.log(`Found: ${pct(faces.filter((f) => f.face).length, faces.length)} of the people the photos are centred on`);
  if (empty.length) console.log(`Faces reported in photos without people: in ${empty.filter((e) => (seen[e.key].faces || []).length).length} of ${empty.length}`);
  const ms = Object.values(seen).map((r) => r.ms).filter(Boolean).sort((a, b) => a - b);
  console.log(`Per photo and thread: median ${Math.round(ms[ms.length >> 1])} ms, p95 ${Math.round(ms[Math.floor(ms.length * 0.95)])} ms; memory of one process at most ${Math.round(Math.max(...Object.values(seen).map((r) => r.rss || 0)) / 1048576)} MB`);

  const test = (half, limit) => {
    const list = faces.filter((f) => f.half === half && f.face).map((f) => ({ id: f.id, who: f.who, v: f.face.v }));
    const who = new Map(list.map((f) => [f.id, f.who]));
    const groups = group(list, { limit });
    let [right, joined, mixed] = [0, 0, 0];
    const parts = new Map();
    for (const g of groups) {
      const n = new Map();
      for (const id of g) n.set(who.get(id), (n.get(who.get(id)) || 0) + 1);
      joined += (g.length * (g.length - 1)) / 2;
      for (const [p, c] of n) { right += (c * (c - 1)) / 2; parts.set(p, (parts.get(p) || 0) + 1); }
      if (n.size > 1) mixed++;
    }
    const of = new Map();
    for (const f of list) of.set(f.who, (of.get(f.who) || 0) + 1);
    const all = [...of.values()].reduce((s, c) => s + (c * (c - 1)) / 2, 0);
    const many = [...of].filter(([, c]) => c > 1).map(([p]) => p);
    return { limit, precision: right / (joined || 1), recall: right / all, real: groups.filter((g) => g.length > 1).length, mixed, whole: many.filter((p) => parts.get(p) === 1).length, many: many.length, faces: list.length };
  };
  const show = (name, r) => console.log(`${name} limit ${r.limit.toFixed(2)}: pairs put together that are right ${(r.precision * 100).toFixed(1)}%, found ${(r.recall * 100).toFixed(1)}%; ${r.mixed} of ${r.real} groups mix people; ${r.whole} of ${r.many} people in one piece; ${r.faces} faces`);
  const tried = [];
  for (let l = 0.25; l < 0.62; l += 0.05) { const r = test(0, l); tried.push(r); show('choose', r); }
  // The most complete setting that mixes people in at most 1 of 100 groups.
  const chosen = tried.filter((r) => r.mixed / r.real <= 0.01).sort((a, b) => b.recall - a.recall)[0];
  if (chosen) show('TEST  ', test(1, chosen.limit)); else console.log('No limit keeps mixed groups under 1%.');
})().catch((e) => { console.error(e); process.exit(1); });
