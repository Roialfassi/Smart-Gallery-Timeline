'use strict';

/*
 * Ensures the native better-sqlite3 binary matches the ABI of whatever is about
 * to run it:
 *   - `node scripts/rebuild-native.js node`      -> Node ABI     (npm start / scan / test)
 *   - `node scripts/rebuild-native.js electron`  -> Electron ABI (electron / pack / dist)
 *
 * Node and Electron use different NODE_MODULE_VERSIONs, so one .node file can't
 * serve both.
 *
 * For the Node target we don't trust a marker file — we just try to load the
 * module in a throwaway child process. That's the only check that can't go
 * stale: a marker saying "built for node" told us nothing about *which* Node,
 * so upgrading Node (say 20 -> 24) left a binary that silently failed to load
 * while this script happily reported everything was fine.
 *
 * Rebuilds go through `npm rebuild`, which runs better-sqlite3's own
 * `prebuild-install || node-gyp rebuild` — i.e. it downloads a prebuilt binary
 * for this ABI and only falls back to compiling when none exists.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MARKER = path.join(ROOT, 'node_modules', '.sgt-native-abi');
const target = (process.argv[2] || 'node').toLowerCase();

function log(m) { console.log('[rebuild-native] ' + m); }
function readMarker() { try { return fs.readFileSync(MARKER, 'utf8').trim(); } catch (_) { return null; } }
function writeMarker(v) { try { fs.writeFileSync(MARKER, v); } catch (_) { /* best effort */ } }

/*
 * Probe the addon in a child process so a failed attempt can't poison this one.
 *
 * This must actually open a database, not merely `require()` the package:
 * better-sqlite3 defers the dlopen until the first Database is constructed, so
 * a require-only check happily succeeds against a binary built for a different
 * ABI and only blows up later at runtime.
 */
const PROBE = "new (require('better-sqlite3'))(':memory:').close()";
function loadsUnderNode() {
  const r = spawnSync(process.execPath, ['-e', PROBE], { cwd: ROOT, stdio: 'ignore' });
  return r.status === 0;
}

function installed() {
  return fs.existsSync(path.join(ROOT, 'node_modules', 'better-sqlite3', 'package.json'));
}

/*
 * Run better-sqlite3's own prebuild downloader for the given target. Resolved
 * and executed through Node rather than the `.bin` shim so no shell is involved
 * (a shell wouldn't escape its arguments, and on Windows Node refuses to spawn
 * a `.cmd` without one anyway). Returns true if a prebuilt binary was fetched.
 */
function prebuildInstall(args) {
  let bin = null;
  try { bin = require.resolve('prebuild-install/bin.js', { paths: [ROOT] }); } catch (_) { return false; }
  // --no-deprecation: prebuild-install still calls fs.R_OK internally, and that
  // warning is noise a first-time user shouldn't have to read past.
  const r = spawnSync(process.execPath, ['--no-deprecation', bin].concat(args), {
    cwd: path.join(ROOT, 'node_modules', 'better-sqlite3'),
    stdio: 'inherit',
  });
  return r.status === 0;
}

function fail(lines) {
  console.error('\n[rebuild-native] Could not prepare the native SQLite module.\n');
  for (const l of lines) console.error('  ' + l);
  console.error('\n  Run `npm run doctor` for a full diagnosis.\n');
  process.exit(1);
}

function electronTag() {
  const v = require(path.join(ROOT, 'node_modules', 'electron', 'package.json')).version;
  return 'electron-' + v;
}

function buildForElectron() {
  const tag = electronTag();
  if (readMarker() === tag) { log('better-sqlite3 already built for ' + tag + ' — skipping'); return; }
  const electronVersion = tag.replace('electron-', '');

  // Try a prebuilt Electron binary first: it needs no C++ toolchain at all.
  log('looking for a prebuilt better-sqlite3 for Electron ' + electronVersion + '...');
  if (prebuildInstall(['--runtime=electron', '--target=' + electronVersion])) {
    writeMarker(tag);
    log('done (prebuilt).');
    return;
  }
  log('no prebuilt Electron binary published for this version — compiling from source instead.');

  log('rebuilding better-sqlite3 for Electron ' + electronVersion + '...');
  let rebuild;
  try {
    ({ rebuild } = require('@electron/rebuild'));
  } catch (_) {
    fail([
      '@electron/rebuild is missing. It ships with electron-builder, so install',
      'the dev dependencies first:  npm install',
    ]);
  }
  rebuild({ buildPath: ROOT, electronVersion, onlyModules: ['better-sqlite3'], force: true })
    .then(() => { writeMarker(tag); log('done.'); })
    .catch((e) => {
      fail([
        'Compiling for Electron ' + electronVersion + ' failed:',
        '  ' + e.message,
        '',
        'Building the desktop app from source needs a C++ toolchain:',
        '  Windows: npm install --global windows-build-tools  (or install',
        '           "Desktop development with C++" via the Visual Studio Installer)',
        '  macOS:   xcode-select --install',
        '  Linux:   sudo apt install build-essential python3',
      ]);
    });
}

function buildForNode() {
  if (!installed()) {
    fail([
      'better-sqlite3 is not installed. Install dependencies first:',
      '  npm install',
    ]);
  }

  const stamp = 'node-' + process.versions.modules;
  if (readMarker() === stamp && loadsUnderNode()) return; // steady state: silent no-op

  if (loadsUnderNode()) { writeMarker(stamp); return; }

  log('native SQLite binary does not match Node ' + process.version +
      ' (ABI ' + process.versions.modules + ') — fetching the right one...');

  // Prefer prebuild-install directly: it downloads the binary for this exact ABI
  // and, unlike `npm rebuild`, needs neither a shell nor a compiler.
  let ok = false;
  if (prebuildInstall([])) ok = loadsUnderNode();

  // Fall back to a full npm rebuild, which compiles from source if it must.
  if (!ok) {
    const r = spawnSync('npm', ['rebuild', 'better-sqlite3'], { stdio: 'inherit', shell: true, cwd: ROOT });
    ok = r.status === 0 && loadsUnderNode();
  }

  if (!ok) {
    fail([
      'better-sqlite3 has no prebuilt binary for Node ' + process.version +
        ' (ABI ' + process.versions.modules + ') on this machine,',
      'and building it from source did not work.',
      '',
      'Easiest fix — use a Node version with a prebuilt binary (20, 22 or 24 LTS):',
      '  https://nodejs.org/en/download',
      '',
      'Then reinstall:',
      '  npm install',
    ]);
  }
  writeMarker(stamp);
  log('done.');
}

if (target === 'electron') buildForElectron();
else buildForNode();
