'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../../config');

/**
 * The optional download behind searching by content: which files, from where, and how they
 * are checked. Nothing is fetched before the user agrees, and nothing is used unless its
 * SHA-256 is the one written here. The files are shared by all libraries.
 */

const CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist';
const HUB = 'https://huggingface.co/onnx-community/TinyCLIP-ViT-8M-16-Text-3M-YFCC15M-ONNX/resolve/9463a9c508a344c837ffefe9d724f3827bf2dc79';
/** Changes when photos have to be looked at again: another model, or other handling of pictures. */
const KEY = 'tinyclip-8m-1';
const FILES = [
  { name: 'ort.wasm.bundle.min.mjs', url: `${CDN}/ort.wasm.bundle.min.mjs`, bytes: 77024, sha256: '51bd7168175767324ab0acfcfc4ca94a096a3826e3ebac9ccc4f195eb865f8dd' },
  { name: 'ort-wasm-simd-threaded.wasm', url: `${CDN}/ort-wasm-simd-threaded.wasm`, bytes: 14848852, sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d' },
  { name: 'merges.txt', url: `${HUB}/merges.txt`, bytes: 524619, sha256: '9fd691f7c8039210e0fced15865466c65820d09b63988b0174bfe25de299051a' },
  { name: 'model.onnx', url: `${HUB}/onnx/model_quantized.onnx`, bytes: 24281512, sha256: '10921310ddef06557ec1598d1260470a0a4db53f70ffe0deb60b946dcad6d27a' },
];
const ABOUT = {
  name: 'TinyCLIP 8M/16', bytes: FILES.reduce((n, f) => n + f.bytes, 0), from: ['huggingface.co', 'cdn.jsdelivr.net'],
  licences: [{ what: 'TinyCLIP, Microsoft', licence: 'MIT' }, { what: 'ONNX Runtime, Microsoft', licence: 'MIT' }],
};
const STALLED_MS = 30000;

const fail = (errorCode, message, status = 400) => Object.assign(new Error(message), { errorCode, status });
const root = () => path.join(config.paths.cacheDir, 'models');
const dir = () => path.join(root(), KEY);

let files = FILES; // replaced by tests
let job = null;
let last = null;
let sound = null; // folder that was found complete and correct since the app started

const sizeOf = (file) => { try { return fs.statSync(file).size; } catch (_) { return -1; } };
/** Quick: every file is there in full. They were checked when they were downloaded. */
const installed = () => files.every((f) => sizeOf(path.join(dir(), f.name)) === f.bytes);

function hash(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

/** Once per run of the app, before the files are used: are they still what was downloaded? */
async function verify() {
  if (sound === dir()) return true;
  if (!installed()) return false;
  for (const f of files) {
    if (await hash(path.join(dir(), f.name)) === f.sha256) continue;
    fs.rmSync(path.join(dir(), f.name), { force: true });
    return false;
  }
  sound = dir();
  return true;
}

const status = () => ({
  installed: installed(), ...ABOUT, bytes: files.reduce((n, f) => n + f.bytes, 0),
  downloading: job && { done: job.done, total: job.total }, last,
});

/** One file, continuing where an interrupted download stopped. */
async function fetchFile(f, mine) {
  const target = path.join(dir(), f.name);
  if (sizeOf(target) === f.bytes && await hash(target) === f.sha256) { mine.done += f.bytes; return; }
  const partial = `${target}.partial`;
  let have = Math.max(0, sizeOf(partial));
  if (have >= f.bytes) { fs.rmSync(partial, { force: true }); have = 0; }
  if (fs.statfsSync(dir()).bavail * fs.statfsSync(dir()).bsize < f.bytes * 2) throw fail('DISK_FULL', 'There is not enough free space for the download.', 507);
  const stop = new AbortController();
  mine.abort = () => stop.abort();
  let timer = setTimeout(() => stop.abort(), STALLED_MS);
  let out = null;
  try {
    // No cookies, no identification: just the public file.
    const res = await fetch(f.url, { signal: stop.signal, headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Encoding': 'identity', ...(have ? { Range: `bytes=${have}-` } : {}) } });
    if (!res.ok) throw fail('DOWNLOAD_FAILED', `The server answered ${res.status}. Try again later.`, 502);
    if (have && res.status !== 206) have = 0; // it sent everything again
    mine.done += have;
    out = fs.openSync(partial, have ? 'a' : 'w');
    let size = have;
    for await (const chunk of res.body) {
      clearTimeout(timer);
      timer = setTimeout(() => stop.abort(), STALLED_MS);
      size += chunk.length;
      if (size > f.bytes) throw fail('DOWNLOAD_FAILED', 'The download is not the expected file, so it was deleted.', 502);
      fs.writeSync(out, chunk);
      mine.done += chunk.length;
    }
  } finally {
    clearTimeout(timer);
    if (out !== null) fs.closeSync(out);
  }
  if (sizeOf(partial) < f.bytes) throw fail('DOWNLOAD_FAILED', 'The connection ended early. Download again to continue where it stopped.', 502);
  if (sizeOf(partial) !== f.bytes || await hash(partial) !== f.sha256) {
    fs.rmSync(partial, { force: true });
    throw fail('DOWNLOAD_FAILED', 'The download is not the expected file, so it was deleted.', 502);
  }
  fs.renameSync(partial, target);
}

/** Fetch what is missing. Returns at once; `finished()` waits. Only ever called because the user asked for it. */
function download() {
  if (job) return status();
  fs.mkdirSync(dir(), { recursive: true });
  const mine = job = { done: 0, total: files.reduce((n, f) => n + f.bytes, 0), stopped: false, abort: null };
  last = null;
  mine.promise = (async () => {
    try {
      for (const f of files) { if (mine.stopped) break; await fetchFile(f, mine); }
      last = { ended: mine.stopped ? 'stopped' : 'complete' };
    } catch (e) {
      const offline = e.name === 'TypeError' || e.name === 'AbortError';
      last = mine.stopped ? { ended: 'stopped' } : { ended: 'failed', message: e.errorCode ? e.message : e.code === 'ENOSPC' ? 'The disk is full.' : offline ? 'The download could not be reached. Check the internet connection and try again; it continues where it stopped.' : e.message };
    } finally { job = null; }
  })();
  return status();
}
async function cancel() { const j = job; if (!j) return; j.stopped = true; if (j.abort) j.abort(); await j.promise; }

/** Delete the download, and those of earlier versions. */
async function remove() {
  await cancel();
  sound = null;
  last = null;
  fs.rmSync(root(), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); // only this module writes there
}

module.exports = {
  KEY, FILES, ABOUT, dir, installed, verify, status, download, cancel, remove,
  finished: () => (job ? job.promise : Promise.resolve()),
  _useFiles: (list) => { files = list || FILES; sound = null; },
};
