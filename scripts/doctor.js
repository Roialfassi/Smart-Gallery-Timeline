'use strict';

/*
 * `npm run doctor` — a one-shot environment check.
 *
 * Everything this app needs that can plausibly be missing or mismatched on a
 * fresh machine gets a line here, with the fix spelled out. Exits non-zero if
 * anything required is broken, so it doubles as a CI smoke check.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));

const PASS = 'ok  ';
const WARN = 'warn';
const FAIL = 'FAIL';
let failed = 0;
let warned = 0;

function report(status, label, detail) {
  if (status === FAIL) failed++;
  if (status === WARN) warned++;
  console.log(`  [${status}] ${label}${detail ? '  — ' + detail : ''}`);
}

function hint(lines) {
  for (const l of [].concat(lines)) console.log('         ' + l);
}

function depVersion(name) {
  try { return require(path.join(ROOT, 'node_modules', name, 'package.json')).version; } catch (_) { return null; }
}

/*
 * Smoke-test each dependency in a child process, so a binary that fails to
 * dlopen can't take the whole check down with it.
 *
 * A bare `require()` is not a sufficient probe for every package: better-sqlite3
 * defers loading its native addon until the first Database is constructed, so an
 * ABI-mismatched build passes a require-only check and then crashes at runtime.
 * Anything with a native component gets an expression that really exercises it.
 */
const SMOKE = {
  'better-sqlite3': "new (require('better-sqlite3'))(':memory:').close()",
  sharp: "require('sharp')({create:{width:1,height:1,channels:3,background:'#000'}})",
};

function loads(name) {
  const expr = SMOKE[name] || `require(${JSON.stringify(name)})`;
  const r = spawnSync(process.execPath, ['-e', expr], { cwd: ROOT, stdio: 'pipe' });
  const stderr = String(r.stderr || '');
  return {
    ok: r.status === 0,
    // Classify against the whole stderr — Node prints the ABI complaint several
    // lines below the "Error:" headline.
    abiMismatch: /NODE_MODULE_VERSION/.test(stderr),
    err: stderr.split('\n').find((l) => l.includes('Error')) || '',
  };
}

console.log('\nSmart Gallery Timeline — environment check\n');

// --- Node itself -------------------------------------------------------------
const major = Number(process.versions.node.split('.')[0]);
const minor = Number(process.versions.node.split('.')[1]);
const nodeOk = major > 20 || (major === 20 && minor >= 9);
report(nodeOk ? PASS : FAIL, 'Node ' + process.version, 'ABI ' + process.versions.modules + ', needs ' + pkg.engines.node);
if (!nodeOk) {
  hint(['Install Node 22 LTS (or 20.9+/24) from https://nodejs.org/en/download',
        'then delete node_modules and run `npm install` again.']);
}
report(PASS, 'Platform', process.platform + ' ' + process.arch);

// --- Dependencies installed at all -------------------------------------------
if (!fs.existsSync(path.join(ROOT, 'node_modules'))) {
  report(FAIL, 'node_modules', 'missing');
  hint('Run `npm install`.');
  console.log('');
  process.exit(1);
}

// --- Native / required modules ----------------------------------------------
for (const name of Object.keys(pkg.dependencies)) {
  const v = depVersion(name);
  if (!v) {
    report(FAIL, name, 'not installed');
    hint('Run `npm install`.');
    continue;
  }
  const { ok, err, abiMismatch } = loads(name);
  if (ok) {
    report(PASS, name, v);
  } else if (abiMismatch) {
    report(FAIL, name, 'built for a different Node version');
    hint(['This binary was compiled for another Node release.',
          'Fix: npm rebuild ' + name + '   (or delete node_modules and `npm install`)']);
  } else {
    report(FAIL, name, err.slice(0, 120));
    hint('Fix: npm rebuild ' + name);
  }
}

// --- Optional: ffmpeg (MP4 export only) --------------------------------------
let ffmpeg = null;
try {
  const bundled = require(path.join(ROOT, 'node_modules', 'ffmpeg-static'));
  if (bundled && fs.existsSync(bundled)) ffmpeg = 'ffmpeg-static';
} catch (_) { /* optional */ }
if (!ffmpeg) {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const probe = spawnSync(finder, ['ffmpeg'], { encoding: 'utf8' });
  const first = probe.status === 0 && String(probe.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  if (first && fs.existsSync(first)) ffmpeg = 'system PATH (' + first + ')';
}
if (ffmpeg) {
  report(PASS, 'ffmpeg', ffmpeg);
} else {
  report(WARN, 'ffmpeg', 'not available — MP4 export disabled, everything else works');
  hint(['Optional. To enable it: npm install ffmpeg-static',
        'or install ffmpeg yourself and put it on your PATH.']);
}

// --- Optional: Electron (desktop build only) ---------------------------------
const electron = depVersion('electron');
if (electron) report(PASS, 'electron', electron + ' (desktop build available)');
else report(WARN, 'electron', 'not installed — `npm start` works, `npm run dist` does not');

// --- Demo library -------------------------------------------------------------
const demo = path.join(ROOT, 'demo-photos');
const demoCount = fs.existsSync(demo) ? fs.readdirSync(demo).length : 0;
if (demoCount > 0) report(PASS, 'demo library', demoCount + ' entries');
else report(WARN, 'demo library', 'not generated yet — run `npm run seed`');

// --- Verdict ------------------------------------------------------------------
console.log('');
if (failed > 0) {
  console.log(`${failed} problem(s) found. Fix the FAIL lines above, then re-run \`npm run doctor\`.\n`);
  process.exit(1);
}
console.log(warned > 0
  ? `Ready to run (${warned} optional feature(s) unavailable). Start with:  npm start\n`
  : 'Everything checks out. Start with:  npm start\n');
