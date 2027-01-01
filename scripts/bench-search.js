'use strict';

/*
 * Where the time goes between a key press in the search box and the suggestions on screen.
 *
 *   node scripts/bench-search.js <library> <cache folder> [other version's folder, its library, its cache folder]
 *
 * With a second version both are measured in turn, query by query, so that whatever else the
 * computer does falls on both alike. Libraries come from bench-library.js.
 *
 *   wait      from the key press until the request leaves: the typing pause, plus a busy page
 *   network   until the answer has arrived and been read
 *   render    building the list (script)
 *   layout    measuring and placing it
 *   paint     until the frame showing it has been drawn
 */

const { fork } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openPage } = require('./browser');

const QUERIES = ['italy', 'italy 2022', 'tokyo april 2019', 'paris favorites', 'favorites', 'christmas', '2019', 'beach', 'canon', 'dog 2021',
  'summer 2020', 'new york', 'img_0042', 'since 2023 family', 'london or paris', 'japan', 'december', 'iphone 12 beach', 'rome -food', 'garden school'];
const ROUNDS = 4; // of 20 queries each, so that a p95 rests on more than one outlier
const at = (list, q) => { const s = [...list].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] * 10) / 10 : null; };

/** In the page: note when each stage of one search ends. */
const PROBE = `(() => {
  const real = window.fetch; window.__s = null;
  window.fetch = async (...a) => { const s = window.__s; const mine = s && /api\\/search/.test(a[0]) && s.text === new URLSearchParams(String(a[0]).split('?')[1]).get('q');
    if (mine && !s.sent) s.sent = performance.now(); const r = await real(...a);
    if (mine) { const json = r.json.bind(r); r.json = async () => { const v = await json(); s.got = performance.now(); return v; }; } return r; };
  window.__type = (text, slow) => new Promise((done) => {
    const input = document.querySelector('#searchInput'); const panel = document.querySelector('#searchPanel');
    const s = window.__s = { text }; input.focus();
    const o = new MutationObserver(() => { if (!s.got) return; o.disconnect(); s.drawn = performance.now(); void panel.offsetHeight; s.laid = performance.now();
      requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => { s.painted = performance.now(); done(s); }; c.port2.postMessage(0); }); });
    o.observe(panel, { childList: true });
    const last = () => { s.key = performance.now(); input.value = text; input.dispatchEvent(new Event('input')); };
    if (!slow) { last(); return; }
    let i = 0; const next = () => { i++; if (i === text.length) { last(); return; } input.value = text.slice(0, i); input.dispatchEvent(new Event('input')); setTimeout(next, 90); }; next();
  });
})()`;

async function start(root, base, cache, tmp) {
  const child = fork(path.join(root, 'scripts', 'bench-ui.js'), ['--serve', base], { env: { ...process.env, SGT_CACHE_DIR: cache } });
  const { port } = await new Promise((resolve, reject) => { child.once('message', resolve); child.once('exit', () => reject(new Error('The server stopped'))); });
  fs.mkdirSync(tmp);
  const page = await openPage(`http://127.0.0.1:${port}/#timeline`, { tmp, shots: tmp });
  await page.until("document.querySelectorAll('.tile.loaded').length > 3", 30000);
  await page.js(PROBE);
  await new Promise((r) => setTimeout(r, 800));
  return { child, page, once: [], typed: [] };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length < 2) { console.error('Usage: node scripts/bench-search.js <library> <cache folder> [other version, its library, its cache folder]'); process.exit(1); }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-bench-search-'));
  const sides = { now: await start(path.join(__dirname, '..'), args[0], args[1], path.join(tmp, 'a')) };
  if (args[2]) sides.other = await start(path.resolve(args[2]), args[3], args[4], path.join(tmp, 'b'));
  const names = Object.keys(sides);
  try {
    for (let round = 0; round < ROUNDS; round++) {
      for (const [i, q] of QUERIES.entries()) {
        for (const n of (round + i) % 2 ? names : [...names].reverse()) {
          const slow = round % 2 === 1; // key by key, as people type
          sides[n][slow ? 'typed' : 'once'].push(await sides[n].page.js(`__type(${JSON.stringify(q)}, ${slow})`));
        }
      }
    }
    const out = {};
    for (const n of names) {
      out[n] = {};
      for (const kind of ['once', 'typed']) {
        const l = sides[n][kind];
        const stage = (a, b) => { const v = l.map((s) => s[b] - s[a]); return `${at(v, 0.5)} / ${at(v, 0.95)}`; };
        out[n][kind] = { samples: l.length, 'total (median / p95)': stage('key', 'painted'), worst: at(l.map((s) => s.painted - s.key), 1), wait: stage('key', 'sent'), network: stage('sent', 'got'), render: stage('got', 'drawn'), layout: stage('drawn', 'laid'), paint: stage('laid', 'painted') };
      }
      out[n].errors = sides[n].page.errors;
    }
    console.log(JSON.stringify(out, null, 2));
  } finally {
    for (const n of names) { sides[n].page.close(); sides[n].child.kill(); }
    await new Promise((r) => setTimeout(r, 500));
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (_) { /* the browser may hold a file a little longer */ }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
