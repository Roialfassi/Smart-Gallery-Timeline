'use strict';

/*
 * Runs the whole test suite in independent parallel parts: `npm test`.
 *
 *   node scripts/run-tests.js [words]   only files whose name contains one of the words
 *
 * Tests are the files named test/<name>.test.js and nothing else. Shared set-up lives in
 * test-support/, because `node --test` treats every file below a folder called "test", and
 * every file called test-*.js, as a test. test/discovery.test.js keeps it that way.
 *
 * Every test file is its own process with its own temporary folder, so files can
 * run side by side. The slowest file is also split by test name. Tests that share
 * something system-wide (the installer's registry keys) stay in one process.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'test');
// Longest first, so that they never start last. `split` gives a slow test its own process.
const SLOW = {
  'video-export.test.js': { split: 'crossfade, motion, cards and map' },
  'desktop-installer.test.js': {},
  'library-db.test.js': {},
};
const LANES = Math.max(2, Math.min(6, Math.floor(os.cpus().length / 2)));

const only = process.argv.slice(2);
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.test.js'))
  .filter((f) => !only.length || only.some((o) => f.includes(o)));
const jobs = [];
for (const file of [...Object.keys(SLOW).filter((f) => files.includes(f)), ...files.filter((f) => !SLOW[f])]) {
  const { split } = SLOW[file] || {};
  if (split) {
    jobs.push({ file, args: [`--test-name-pattern=${split}`] }, { file, args: [`--test-skip-pattern=${split}`] });
  } else jobs.push({ file, args: [] });
}

function run({ file, args }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    // One process per part and no nested runner, so the lane count is the real limit.
    const child = spawn(process.execPath, [...args, '--test-reporter=spec', path.join(DIR, file)], { cwd: ROOT });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      const count = (word) => Number((new RegExp(`^ℹ ${word} (\\d+)`, 'm').exec(out) || [0, 0])[1]);
      resolve({ file, code, out, ms: Date.now() - startedAt, pass: count('pass'), fail: count('fail'), skipped: count('skipped') });
    });
  });
}

(async () => {
  const startedAt = Date.now();
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: LANES }, async () => {
    while (next < jobs.length) results.push(await run(jobs[next++]));
  }));
  const sum = (k) => results.reduce((n, r) => n + r[k], 0);
  // A part with no tests at all means a split pattern no longer matches anything.
  const bad = results.filter((r) => r.code !== 0 || r.fail || !r.pass);
  for (const r of bad) console.log(`\n--- ${r.file} (exit ${r.code})\n${r.out}`);
  console.log(`${sum('pass')} passed, ${sum('fail')} failed, ${sum('skipped')} skipped in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  process.exit(bad.length ? 1 : 0);
})();
