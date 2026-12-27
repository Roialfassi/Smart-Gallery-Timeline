'use strict';

/* Updater against a local stub server: bad networks, bad files and bad signatures. */

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const net = require('../electron/update-net');
const { sign, verify } = require('../electron/update-signature');
const { createUpdater, RELEASES_URL } = require('../electron/updater');
const { createSettings } = require('../electron/settings');
const { createQuitGuard } = require('../electron/quit-guard');
const { keygen, signInstaller } = require('../build/sign-release');

const newKey = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    pub: publicKey.export({ type: 'spki', format: 'pem' }),
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
};
const KEY = newKey();
const OTHER_KEY = newKey();
const FILE = crypto.randomBytes(200000);
const SHA = crypto.createHash('sha256').update(FILE).digest('hex');
const quiet = { info() {}, warn() {}, error() {}, log() {} };

let server;
let routes; // path -> (req, res)
let hits;
let dir;

// The code under test insists on https, so https://stub/x is sent to the local http server here.
const transport = {
  get: (url, options, cb) => http.get({
    host: '127.0.0.1', port: server.address().port, path: url.pathname, agent: false, ...options,
  }, cb),
};

before(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url);
    (routes[req.url] || ((_q, r) => { r.statusCode = 404; r.end(); }))(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { routes = {}; hits = []; dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-updater-test-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const sendFile = (_q, res) => { res.setHeader('Content-Length', FILE.length); res.end(FILE); };
const download = (options = {}) => net.downloadFile('https://stub/f', path.join(dir, 'f.exe'),
  { transport, size: FILE.length, sha256: SHA, ...options });
const rejectsAndCleans = async (promise, code) => {
  await assert.rejects(promise, code ? { code } : undefined);
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'nothing is left behind');
};

test('download: verified file appears under its final name', async () => {
  routes['/f'] = (_q, res) => { res.statusCode = 302; res.setHeader('Location', 'https://stub/real'); res.end(); };
  routes['/real'] = sendFile;
  const seen = [];
  await download({ onProgress: (f) => seen.push(f) });
  assert.deepStrictEqual(fs.readdirSync(dir), ['f.exe']);
  assert.ok(fs.readFileSync(path.join(dir, 'f.exe')).equals(FILE));
  assert.strictEqual(seen.at(-1), 1);
});

test('download: a server that never answers times out', async () => {
  routes['/f'] = () => {};
  await rejectsAndCleans(download({ idleMs: 100 }), 'TIMEOUT');
});

test('download: a stall halfway times out', async () => {
  routes['/f'] = (_q, res) => { res.setHeader('Content-Length', FILE.length); res.write(FILE.subarray(0, 50000)); };
  await rejectsAndCleans(download({ idleMs: 200 }), 'TIMEOUT');
});

test('download: a trickle cannot outlast the overall deadline', async () => {
  routes['/f'] = (_q, res) => {
    const t = setInterval(() => res.write('x'), 20);
    res.on('close', () => clearInterval(t));
  };
  await rejectsAndCleans(download({ idleMs: 1000, deadlineMs: 300 }), 'TIMEOUT');
});

test('download: a dropped connection is an error', async () => {
  routes['/f'] = (_q, res) => {
    res.setHeader('Content-Length', FILE.length);
    res.write(FILE.subarray(0, 50000), () => setTimeout(() => res.destroy(), 30));
  };
  await rejectsAndCleans(download());
});

test('download: a clean but short response is refused', async () => {
  routes['/f'] = (_q, res) => { res.write(FILE.subarray(0, 50000)); res.end(); }; // chunked, so ends normally
  await rejectsAndCleans(download(), 'SIZE_MISMATCH');
});

test('download: too much data is refused', async () => {
  routes['/f'] = (_q, res) => { res.write(FILE); res.end('extra'); };
  await rejectsAndCleans(download(), 'SIZE_MISMATCH');
});

test('download: right size with other contents is refused', async () => {
  const other = Buffer.from(FILE); other[1000] ^= 1;
  routes['/f'] = (_q, res) => res.end(other);
  await rejectsAndCleans(download(), 'DIGEST_MISMATCH');
});

test('download: refused outright without a checksum or size', async () => {
  await rejectsAndCleans(download({ sha256: null }), 'NO_CHECKSUM');
  await rejectsAndCleans(download({ size: undefined }), 'NO_CHECKSUM');
  assert.deepStrictEqual(hits, []);
});

test('download: can be cancelled', async () => {
  routes['/f'] = (_q, res) => { res.write(FILE.subarray(0, 1000)); };
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 100);
  await rejectsAndCleans(download({ signal: ctl.signal }), 'CANCELLED');
});

test('requests: redirects are limited and never leave https', async () => {
  routes['/loop'] = (_q, res) => { res.statusCode = 302; res.setHeader('Location', '/loop'); res.end(); };
  await assert.rejects(net.getText('https://stub/loop', { transport }), { code: 'TOO_MANY_REDIRECTS' });
  assert.strictEqual(hits.length, 6);
  routes['/down'] = (_q, res) => { res.statusCode = 302; res.setHeader('Location', 'http://stub/f'); res.end(); };
  await assert.rejects(net.getText('https://stub/down', { transport }), { code: 'INSECURE_URL' });
  await assert.rejects(net.getText('file:///c:/x', { transport }), { code: 'INSECURE_URL' });
});

test('requests: status code is reported and the response size is limited', async () => {
  await assert.rejects(net.getJson('https://stub/none', { transport }), { statusCode: 404 });
  routes['/big'] = (_q, res) => res.end('x'.repeat(5000));
  await assert.rejects(net.getText('https://stub/big', { transport, maxBytes: 4096 }), { code: 'TOO_LARGE' });
});

test('signature: bound to version, size, contents and key', () => {
  const release = { version: '0.3.0', size: 10, sha256: SHA };
  const sig = sign(release, KEY.priv);
  assert.ok(verify(release, sig + '\n', [OTHER_KEY.pub, KEY.pub]));
  assert.ok(!verify({ ...release, version: '0.4.0' }, sig, [KEY.pub]), 'an old installer cannot pose as a newer one');
  assert.ok(!verify({ ...release, size: 11 }, sig, [KEY.pub]));
  assert.ok(!verify({ ...release, sha256: SHA.replace(/^./, (c) => (c === '0' ? '1' : '0')) }, sig, [KEY.pub]));
  assert.ok(!verify(release, sig, [OTHER_KEY.pub]));
  assert.ok(!verify(release, sig, []));
  assert.ok(!verify(release, sig, ['not a key']));
  for (const bad of [undefined, '', 'x', 'A'.repeat(86) + '==']) assert.ok(!verify(release, bad, [KEY.pub]));
});

test('sign-release: signs, skips without a key, and refuses a key the app does not know', async (t) => {
  t.mock.method(console, 'log', () => {});
  const f = path.join(dir, 'setup.exe');
  fs.writeFileSync(f, FILE);
  assert.strictEqual(await signInstaller(f, '0.3.0', { key: '' }), null);
  await assert.rejects(signInstaller(f, '0.3.0', { key: KEY.priv, keys: [OTHER_KEY.pub] }), /does not match/);
  assert.deepStrictEqual(fs.readdirSync(dir), ['setup.exe']);
  const sigFile = await signInstaller(f, '0.3.0', { key: KEY.priv, keys: [KEY.pub] });
  assert.ok(verify({ version: '0.3.0', size: FILE.length, sha256: SHA }, fs.readFileSync(sigFile, 'utf8'), [KEY.pub]));
});

test('sign-release: keygen never writes into the repository or over a key', (t) => {
  t.mock.method(console, 'log', () => {});
  assert.throws(() => keygen(path.join(__dirname, 'keys')), /outside the repository/);
  keygen(path.join(dir, 'k'));
  assert.throws(() => keygen(path.join(dir, 'k')), { code: 'EEXIST' });
});

/* ------------------------------ Whole update flow ----------------------------- */

// A release on the stub server, and an updater with everything around it faked.
function setup({ version = '0.3.0', current = '0.2.0', signWith = KEY.priv, publicKeys = [KEY.pub], change = (r) => r,
  packaged = true, answers = [], busy = null, onAsk = () => {}, saved = {}, launch } = {}) {
  const name = `Smart.Gallery.Timeline.Setup.${version}.exe`;
  const release = change({
    tag_name: 'v' + version,
    body: 'What is new',
    assets: [
      { name, size: FILE.length, digest: 'sha256:' + SHA, browser_download_url: 'https://stub/f' },
      { name: name + '.sig', browser_download_url: 'https://stub/sig' },
    ],
  });
  routes['/latest'] = (_q, res) => res.end(JSON.stringify(release));
  routes['/f'] = routes['/f'] || sendFile;
  routes['/sig'] = (_q, res) => res.end(sign({ version, size: FILE.length, sha256: SHA }, signWith));

  const calls = { dialogs: [], launched: [], opened: [], quits: 0, states: [], shutdowns: 0 };
  const settings = createSettings(path.join(dir, 'settings.json'), quiet);
  settings.set(saved);
  const quit = createQuitGuard({
    log: quiet, busy: () => busy, ask: async () => { onAsk(); return answers.shift() === 'quit'; }, shutdown: async () => { calls.shutdowns++; },
  });
  const wrap = (fn) => (url, ...rest) => {
    const options = rest.pop() || {};
    return fn(url.includes('api.github.com') ? 'https://stub/latest' : url, ...rest, { idleMs: 300, ...options, transport });
  };
  const updater = createUpdater({
    app: { isPackaged: packaged, getVersion: () => current, getPath: () => dir, quit: () => { calls.quits++; } },
    dialog: { showMessageBox: async (...a) => {
      const options = a.at(-1);
      calls.dialogs.push(options);
      const i = (options.buttons || []).indexOf(answers[0]);
      if (i >= 0) answers.shift();
      return { response: i >= 0 ? i : options.cancelId || 0 };
    } },
    openExternal: (url) => calls.opened.push(url),
    settings, quit, log: quiet, getWindow: () => null, publicKeys, platform: 'win32',
    onState: (s) => calls.states.push(s),
    net: { ...net, getJson: wrap(net.getJson), getText: wrap(net.getText), downloadFile: wrap(net.downloadFile) },
    launch: launch || (async (f) => { calls.launched.push(fs.readFileSync(f)); }),
  });
  return { updater, calls, settings };
}

// Installing continues after check() resolves; wait for it to settle.
async function settle(calls, done) {
  for (let i = 0; i < 200 && !done(calls); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(done(calls), 'the update did not settle: ' + JSON.stringify(calls.states));
}
const leftovers = () => fs.readdirSync(dir).filter((f) => f.startsWith('sgt-update-'));

test('update: a signed release is verified, launched, and the app quits', async () => {
  const { updater, calls } = setup({ answers: ['Download and Install'] });
  await updater.check();
  await settle(calls, (c) => c.quits === 1);
  assert.strictEqual(calls.launched.length, 1);
  assert.ok(calls.launched[0].equals(FILE));
  assert.strictEqual(calls.shutdowns, 1, 'the engine was stopped first');
});

test('update: without a public key nothing is downloaded and the page opens', async () => {
  const { updater, calls } = setup({ publicKeys: [], answers: ['Open Download Page'] });
  await updater.check();
  await settle(calls, (c) => c.opened.length === 1);
  updater.act('install'); // even if the window asks for it
  assert.deepStrictEqual(calls.opened, [RELEASES_URL, RELEASES_URL]);
  assert.strictEqual(calls.launched.length, 0);
  assert.deepStrictEqual(hits, ['/latest']);
});

test('the shipped key list is empty or holds valid keys', () => {
  for (const pem of require('../electron/update-keys')) {
    assert.strictEqual(crypto.createPublicKey(pem).asymmetricKeyType, 'ed25519');
    assert.ok(!pem.includes('PRIVATE'));
  }
});

for (const [name, options] of Object.entries({
  'no checksum': { change: (r) => { delete r.assets[0].digest; return r; } },
  'no signature file': { change: (r) => { r.assets.pop(); return r; } },
  'no installer, only another exe': { change: (r) => { r.assets[0].name = 'tool.exe'; return r; } },
  'running from source': { packaged: false },
})) {
  test(`update: ${name} means the download page, not an install`, async () => {
    const { updater, calls } = setup(options);
    await updater.check();
    assert.strictEqual(calls.dialogs[0].buttons[0], 'Open Download Page');
    updater.act('install');
    assert.strictEqual(calls.launched.length, 0);
    assert.deepStrictEqual(hits, ['/latest']);
  });
}

test('update: a wrong signature stops before the download', async () => {
  const { updater, calls } = setup({ signWith: OTHER_KEY.priv, answers: ['Download and Install'] });
  await updater.check();
  await settle(calls, (c) => c.dialogs.length === 2);
  assert.match(calls.dialogs[1].detail, /not signed/);
  assert.strictEqual(calls.launched.length, 0);
  assert.ok(!hits.includes('/f'));
});

test('update: a changed file is refused, cleaned up, and a retry works', async () => {
  routes['/f'] = (_q, res) => { const b = Buffer.from(FILE); b[0] ^= 1; res.end(b); };
  const { updater, calls } = setup({ answers: ['Download and Install', 'Close', 'Download and Install'] });
  await updater.check();
  await settle(calls, (c) => c.dialogs.length === 2);
  assert.match(calls.dialogs[1].detail, /does not match its checksum/);
  assert.strictEqual(calls.launched.length + calls.quits, 0);
  assert.deepStrictEqual(leftovers(), []);

  await new Promise((r) => setTimeout(r, 50));
  routes['/f'] = sendFile;
  await updater.check();
  await settle(calls, (c) => c.quits === 1);
});

test('update: a hang does not block later checks', async () => {
  const { updater, calls } = setup({ answers: ['Later'] });
  const working = routes['/latest'];
  routes['/latest'] = () => {};
  assert.strictEqual((await updater.check()).status, 'error');
  routes['/latest'] = working;
  assert.strictEqual((await updater.check()).status, 'available');
  assert.strictEqual(calls.dialogs.length, 2);
});

test('update: a running job is confirmed first, and staying keeps the app open', async () => {
  const { updater, calls } = setup({ busy: 'a video export', answers: ['Download and Install', 'stay'] });
  await updater.check();
  await settle(calls, (c) => c.states.filter((s) => s.state === 'available').length === 2);
  assert.strictEqual(calls.launched.length + calls.quits + calls.shutdowns, 0);
  assert.deepStrictEqual(leftovers(), []);
});

test('update: a file swapped while the user decides is not run', async () => {
  const { updater, calls } = setup({
    busy: 'a scan or import',
    answers: ['Download and Install', 'quit'],
    onAsk: () => {
      const folder = path.join(dir, leftovers()[0]);
      fs.writeFileSync(path.join(folder, fs.readdirSync(folder)[0]), 'swapped');
    },
  });
  await updater.check();
  await settle(calls, (c) => c.dialogs.length === 2);
  assert.match(calls.dialogs[1].detail, /was changed/);
  assert.strictEqual(calls.launched.length + calls.quits, 0);
});

test('update: an installer that cannot start leaves the app running', async () => {
  const { updater, calls } = setup({
    answers: ['Download and Install'], launch: async () => { throw new Error('blocked by antivirus'); },
  });
  await updater.check();
  await settle(calls, (c) => c.dialogs.length === 2);
  assert.strictEqual(calls.quits + calls.shutdowns, 0);
});

test('update: cancelling a download returns to the offer', async () => {
  routes['/f'] = (_q, res) => { res.write(FILE.subarray(0, 1000)); };
  const { updater, calls } = setup({ answers: ['Download and Install'] });
  await updater.check();
  await settle(calls, () => hits.includes('/f'));
  updater.act('cancel');
  await settle(calls, (c) => c.states.at(-1).state === 'available');
  assert.strictEqual(calls.dialogs.length, 1, 'no error dialog');
});

test('automatic check: no dialog, at most daily, and skipped versions stay quiet', async () => {
  const { updater, calls, settings } = setup();
  await updater.start();
  assert.strictEqual(calls.dialogs.length, 0);
  assert.deepStrictEqual(calls.states, [{ state: 'available', version: '0.3.0', notes: 'What is new', canInstall: true }]);

  await updater.start();
  assert.strictEqual(hits.length, 1, 'not again on the same day');

  updater.act('skip');
  settings.set({ lastCheckAt: 0 });
  calls.states.length = 0;
  await updater.start();
  assert.strictEqual(hits.length, 2);
  assert.deepStrictEqual(calls.states, []);

  await updater.check();
  assert.strictEqual(calls.dialogs.length, 1, 'asking by hand still shows it');
});

test('automatic check: turned off or running from source means no request', async () => {
  await setup({ saved: { autoCheck: false } }).updater.start();
  await setup({ packaged: false }).updater.start();
  assert.deepStrictEqual(hits, []);
});

test('clean-up: deletes only a folder the updater created', async () => {
  const old = fs.mkdtempSync(path.join(dir, 'sgt-update-'));
  fs.writeFileSync(path.join(old, 'Setup.exe'), 'x');
  await setup({ saved: { updateDir: old, autoCheck: false } }).updater.start();
  assert.ok(!fs.existsSync(old));

  const mine = path.join(dir, 'my-tools');
  fs.mkdirSync(mine);
  fs.writeFileSync(path.join(mine, 'tool.exe'), 'x');
  await setup({ saved: { updateDir: mine, autoCheck: false } }).updater.start();
  assert.ok(fs.existsSync(path.join(mine, 'tool.exe')));
});
