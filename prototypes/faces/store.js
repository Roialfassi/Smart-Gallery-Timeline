'use strict';

const fs = require('fs');
const path = require('path');
const { group } = require('./grouping');

/*
 * Everything known about faces, in one file apart from the catalog. Limits are from evaluate.js.
 */
const LIMIT = 0.45;
const SMALLEST = 40; // pixels; smaller faces are too vague to say whose they are

function openStore(dir) {
  const file = path.join(dir, 'faces.json');
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { photos: {}, faces: [], together: [], apart: [], forgotten: [] };
  const save = () => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(`${file}.new`, JSON.stringify(data)); fs.renameSync(`${file}.new`, file); };
  const same = ([a, b], [c, d]) => (a === c && b === d) || (a === d && b === c);
  const known = (id) => { if (!data.faces.some((f) => f.id === id)) throw new Error(`There is no face ${id}.`); };
  const groups = () => group(data.faces.filter((f) => f.side >= SMALLEST), { limit: LIMIT, together: data.together, apart: data.apart });
  const groupOf = (id) => groups().find((g) => g.includes(id)) || [id];
  return {
    data, groups, save,
    has: (hash) => hash in data.photos,
    add(hash, name, faces) {
      data.photos[hash] = name;
      faces.forEach((f, i) => { const id = `${hash.slice(0, 12)}-${i + 1}`; if (!data.forgotten.includes(id)) data.faces.push({ id, ...f }); });
    },
    merge(a, b) {
      known(a); known(b);
      if (a === b) return;
      // The latest word counts: whatever kept the two groups apart no longer does.
      const [x, y] = [groupOf(a), groupOf(b)];
      data.apart = data.apart.filter(([p, q]) => !((x.includes(p) && y.includes(q)) || (x.includes(q) && y.includes(p))));
      data.together.push([a, b]);
      save();
    },
    split(a, b) {
      known(a); known(b);
      if (a === b) throw new Error('That is one face.');
      // A chain of merges between the two would hold them together, so those of `b` go.
      data.together = data.together.filter((p) => !same(p, [a, b]));
      const linked = (from) => { const seen = new Set([from]); let grew = true; while (grew) { grew = false; for (const [p, q] of data.together) if (seen.has(p) !== seen.has(q)) { seen.add(p); seen.add(q); grew = true; } } return seen; };
      if (linked(a).has(b)) data.together = data.together.filter((p) => !p.includes(b));
      data.apart.push([a, b]);
      save();
    },
    /** Delete the measurements of everyone in this face's group. */
    forget(id) {
      known(id);
      const gone = new Set(groupOf(id));
      data.faces = data.faces.filter((f) => !gone.has(f.id));
      for (const k of ['together', 'apart']) data[k] = data[k].filter((p) => !p.some((x) => gone.has(x)));
      data.forgotten.push(...gone);
      save();
      return gone.size;
    },
    remove() { fs.rmSync(file, { force: true }); fs.rmSync(`${file}.new`, { force: true }); },
  };
}

module.exports = { openStore, LIMIT, SMALLEST };
