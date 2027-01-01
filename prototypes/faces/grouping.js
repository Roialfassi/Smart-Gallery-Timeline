'use strict';

/*
 * Putting faces together: average linkage over cosine similarity. Two groups join while their
 * members are alike on average, which one lucky resemblance can't bring about. What the user
 * said comes first: `together` pairs always share a group, `apart` pairs never do.
 */

/** `faces`: [{ id, v: unit vector }]. Returns lists of ids, largest first. */
function group(faces, { limit, together = [], apart = [] }) {
  const n = faces.length;
  const index = new Map(faces.map((f, i) => [f.id, i]));
  const sim = Array.from({ length: n }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = faces[i].v;
      const b = faces[j].v;
      let s = 0;
      for (let k = 0; k < a.length; k++) s += a[k] * b[k];
      sim[i][j] = sim[j][i] = s;
    }
  }
  const pairs = (list) => list.map(([a, b]) => [index.get(a), index.get(b)]).filter(([a, b]) => a !== undefined && b !== undefined && a !== b);
  const members = faces.map((_, i) => [i]);
  const alive = new Uint8Array(n).fill(1);
  const near = new Int32Array(n).fill(-1);
  const nearest = (i) => { let best = -1; for (let j = 0; j < n; j++) if (alive[j] && j !== i && (best < 0 || sim[i][j] > sim[i][best])) best = j; near[i] = best; };
  const join = (a, b) => {
    const [x, y] = [members[a].length, members[b].length];
    for (let k = 0; k < n; k++) if (alive[k] && k !== a && k !== b) sim[a][k] = sim[k][a] = (sim[a][k] * x + sim[b][k] * y) / (x + y); // -Infinity stays
    members[a].push(...members[b]);
    alive[b] = 0;
  };
  const home = (i) => members.findIndex((m, k) => alive[k] && m.includes(i));
  for (const [a, b] of pairs(together)) { const [x, y] = [home(a), home(b)]; if (x !== y) join(x, y); }
  for (const [a, b] of pairs(apart)) { const [x, y] = [home(a), home(b)]; if (x !== y) sim[x][y] = sim[y][x] = -Infinity; }
  for (let i = 0; i < n; i++) if (alive[i]) nearest(i);
  for (;;) {
    let a = -1;
    for (let i = 0; i < n; i++) if (alive[i] && near[i] >= 0 && (a < 0 || sim[i][near[i]] > sim[a][near[a]])) a = i;
    if (a < 0 || !(sim[a][near[a]] >= limit)) break;
    const b = near[a];
    join(a, b);
    for (let i = 0; i < n; i++) if (alive[i] && (i === a || near[i] === a || near[i] === b)) nearest(i);
  }
  return members.filter((_, i) => alive[i]).map((m) => m.map((i) => faces[i].id)).sort((a, b) => b.length - a.length);
}

module.exports = { group };
