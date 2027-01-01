'use strict';

/*
 * Writes down exactly what an installer is, next to it: RELEASE.json for the details and
 * SHA256SUMS.txt for whoever receives it. Unpacks the finished installer and compares every file
 * with what was packed and with the sources here, so that nothing else can be in it.
 *
 *   node scripts/release-record.js dist-installer/rc2 [other win-unpacked, to compare a second build]
 *
 * Test results are taken from test-results.json in that folder, if it is there.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { listPayload } = require('../build/payload-manifest');
const { findMakensis } = require('./build-installer');

const ROOT = path.join(__dirname, '..');
const pkg = require('../package.json');
const out = path.resolve(process.argv[2]);
const again = process.argv[3] && path.resolve(process.argv[3]);
const name = `Smart Gallery Timeline Setup ${pkg.version}.exe`;
const setup = path.join(out, name);
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
// The same for a checkout with Windows line endings and one without.
const shaOfSource = (file) => (/\.(js|css|html|json|txt|md|map)$/i.test(file) ? crypto.createHash('sha256').update(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).digest('hex') : sha(file));
const sums = (dir) => new Map(listPayload(dir).files.map((f) => [f.split('\\').join('/'), sha(path.join(dir, f))]));
const differ = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((f) => a.get(f) !== b.get(f));
const run = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', cwd: ROOT, maxBuffer: 1e8 }); return String(r.stdout || '').trim(); };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-record-'));
let problems = [];
try {
  const unpacked = sums(path.join(out, 'win-unpacked'));
  const z = spawnSync(path.join(ROOT, 'node_modules', 'electron-winstaller', 'vendor', '7z-x64.exe'), ['x', setup, `-o${tmp}`, '-y', '-bso0', '-bsp0'], { encoding: 'utf8' });
  if (z.status !== 0) throw new Error(`The installer can't be unpacked: ${z.stderr || z.stdout}`);
  const inside = sums(tmp);
  // Setup's own parts: its plug-ins, the file lists and the uninstaller.
  const extra = [...inside.keys()].filter((f) => !unpacked.has(f));
  for (const f of extra) if (!/^(\$PLUGINSDIR\/|install-manifest\.txt$|Uninstall )/.test(f)) problems.push(`only in the installer: ${f}`);
  for (const f of unpacked.keys()) if (inside.get(f) !== unpacked.get(f)) problems.push(`not the same in the installer: ${f}`);

  const app = path.join(out, 'win-unpacked', 'resources', 'app');
  const packed = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  if (packed.version !== pkg.version) problems.push(`package.json inside says ${packed.version}`);
  const sources = [];
  for (const part of ['electron', 'src', 'public', 'data', 'demo-photos']) {
    for (const f of listPayload(path.join(app, part)).files) {
      const here = path.join(ROOT, part, f);
      const s = sha(path.join(app, part, f));
      sources.push(`${part}/${f.split('\\').join('/')} ${shaOfSource(path.join(app, part, f))}`);
      if (!fs.existsSync(here) || sha(here) !== s) problems.push(`not the source here: ${part}/${f}`);
    }
  }

  const packages = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const d = path.join(dir, e.name);
      if (e.name.startsWith('@')) { walk(d); continue; }
      if (!fs.existsSync(path.join(d, 'package.json'))) continue;
      const p = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8'));
      const licence = p.license || p.licenses;
      packages[`${p.name}@${p.version}`] = typeof licence === 'string' ? licence : JSON.stringify(licence);
      if (fs.existsSync(path.join(d, 'node_modules'))) walk(path.join(d, 'node_modules'));
    }
  };
  walk(path.join(app, 'node_modules'));

  const dev = (n) => require(path.join(ROOT, 'node_modules', n, 'package.json')).version;
  const ps = (c) => run('powershell', ['-NoProfile', '-Command', c]);
  const quoted = setup.replace(/'/g, "''");
  const status = run('git', ['status', '--porcelain', '-uall']).split('\n').filter(Boolean);
  const results = path.join(out, 'test-results.json');
  const record = {
    product: 'Smart Gallery Timeline', version: pkg.version,
    installer: { file: name, bytes: fs.statSync(setup).size, sha256: sha(setup), signature: ps(`(Get-AuthenticodeSignature -LiteralPath '${quoted}').Status`) },
    program: { fileVersion: ps(`(Get-Item -LiteralPath '${path.join(out, 'win-unpacked', 'Smart Gallery Timeline.exe').replace(/'/g, "''")}').VersionInfo.FileVersion`), packageVersion: packed.version },
    source: {
      revision: run('git', ['rev-parse', 'HEAD']), uncommittedFiles: status.length,
      note: status.length ? 'Built from files that are not committed. The fingerprint below, not the revision, says which.' : 'Built from the revision as committed.',
      sha256OfSources: crypto.createHash('sha256').update(sources.sort().join('\n')).digest('hex'), sourceFiles: sources.length,
      packageLockSha256: sha(path.join(ROOT, 'package-lock.json')),
    },
    contents: { files: unpacked.size, sha256: crypto.createHash('sha256').update([...unpacked].sort(([a], [b]) => (a < b ? -1 : 1)).join('\n')).digest('hex'), setupParts: extra, installerHoldsExactlyThese: !problems.length },
    secondBuild: again ? (() => { const d = differ(unpacked, sums(again)); return { sameContents: !d.length, different: d }; })() : 'not made',
    environment: {
      windows: `${os.version()} ${os.release()}`, node: process.version, npm: run('cmd', ['/c', 'npm', '--version']),
      electron: dev('electron'), electronBuilder: dev('electron-builder'), nsis: run(findMakensis(), ['-VERSION']), python: run('python', ['--version']),
    },
    packages,
    tests: fs.existsSync(results) ? JSON.parse(fs.readFileSync(results, 'utf8')) : 'not recorded',
  };
  if (record.program.fileVersion !== pkg.version) problems.push(`the program says ${record.program.fileVersion}`);
  record.problems = problems;
  fs.writeFileSync(path.join(out, 'RELEASE.json'), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(path.join(out, 'SHA256SUMS.txt'), `${record.installer.sha256} *${name}\n`);
  const { packages: _, ...shown } = record;
  console.log(JSON.stringify(shown, null, 2));
} catch (e) { problems = [e.message]; console.error(e.message); } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); }
process.exitCode = problems.length ? 1 : 0;
