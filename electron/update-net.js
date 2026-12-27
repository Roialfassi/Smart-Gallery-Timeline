'use strict';

/*
 * Network side of the updater. Every request is https only, follows a limited
 * number of redirects, and ends: with a result, or with an error on a stall, an
 * overall deadline, a dropped connection or a cancel.
 */

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const HEADERS = { 'User-Agent': 'SmartGalleryTimeline-Updater', 'Accept-Encoding': 'identity' };
const MAX_REDIRECTS = 5;
const MB = 1024 * 1024;

const fail = (code, message, extra) => Object.assign(new Error(message), { code }, extra);

/** One hop. Resolves with the response, whose body has not been read. */
function get(url, { transport, headers, signal }) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch (_) { return reject(fail('BAD_URL', 'The server sent an invalid address.')); }
    if (target.protocol !== 'https:') return reject(fail('INSECURE_URL', 'Refused a download that is not https.'));
    return transport.get(target, { headers: { ...HEADERS, ...headers }, signal }, resolve).on('error', reject);
  });
}

/** Follow redirects to a 200, then pass the response to `consume(res, { signal, alive })`. */
async function fetchWith(url, options, consume) {
  const { transport = https, headers, idleMs = 15000, deadlineMs = 30000, signal } = options;
  const ctl = new AbortController();
  const stop = (code, message) => () => ctl.abort(fail(code, message));
  const idle = setTimeout(stop('TIMEOUT', 'The server stopped responding.'), idleMs);
  const deadline = setTimeout(stop('TIMEOUT', 'The download took too long.'), deadlineMs);
  const cancel = stop('CANCELLED', 'Cancelled.');
  if (signal) {
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  }
  try {
    let next = url;
    for (let hop = 0; ; hop++) {
      const res = await get(next, { transport, headers, signal: ctl.signal });
      idle.refresh();
      const { statusCode } = res;
      if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
        res.destroy();
        if (hop >= MAX_REDIRECTS) throw fail('TOO_MANY_REDIRECTS', 'Too many redirects.');
        next = new URL(res.headers.location, next).href;
        continue;
      }
      if (statusCode !== 200) {
        res.destroy();
        throw fail('HTTP_ERROR', 'The server answered with HTTP ' + statusCode + '.', { statusCode });
      }
      return await consume(res, { signal: ctl.signal, alive: () => idle.refresh() });
    }
  } catch (e) {
    // An abort surfaces as a generic stream error; report why it was aborted.
    throw ctl.signal.aborted ? ctl.signal.reason : e;
  } finally {
    clearTimeout(idle);
    clearTimeout(deadline);
    if (signal) signal.removeEventListener('abort', cancel);
  }
}

function getText(url, { maxBytes = 5 * MB, ...options } = {}) {
  return fetchWith(url, options, async (res, { signal, alive }) => {
    const chunks = [];
    let received = 0;
    await pipeline(res, async (source) => {
      for await (const chunk of source) {
        alive();
        received += chunk.length;
        if (received > maxBytes) throw fail('TOO_LARGE', 'The server sent more data than expected.');
        chunks.push(chunk);
      }
    }, { signal });
    return Buffer.concat(chunks).toString('utf8');
  });
}

async function getJson(url, options = {}) {
  return JSON.parse(await getText(url, {
    ...options, headers: { Accept: 'application/vnd.github+json', ...options.headers },
  }));
}

/**
 * Download to `dest`, which appears only once size and SHA-256 both match. Both are
 * required: without them there is nothing to check the file against.
 */
async function downloadFile(url, dest, { size, sha256, onProgress, ...options }) {
  if (!Number.isSafeInteger(size) || size <= 0 || !/^[0-9a-f]{64}$/.test(sha256 || '')) {
    throw fail('NO_CHECKSUM', 'The release does not say what the file should contain.');
  }
  const part = dest + '.part';
  try {
    await fetchWith(url, { deadlineMs: 60 * 60 * 1000, ...options }, async (res, { signal, alive }) => {
      const hash = crypto.createHash('sha256');
      let received = 0;
      const check = new Transform({
        transform(chunk, _enc, done) {
          alive();
          received += chunk.length;
          if (received > size) return done(fail('SIZE_MISMATCH', 'The download is larger than expected.'));
          hash.update(chunk);
          if (onProgress) onProgress(received / size);
          return done(null, chunk);
        },
      });
      await pipeline(res, check, fs.createWriteStream(part, { flags: 'wx' }), { signal });
      if (received !== size) throw fail('SIZE_MISMATCH', 'The download is incomplete.');
      if (hash.digest('hex') !== sha256) throw fail('DIGEST_MISMATCH', 'The download does not match its checksum.');
    });
    await fs.promises.rename(part, dest);
  } catch (e) {
    await fs.promises.rm(part, { force: true }).catch(() => {});
    throw e;
  }
  return dest;
}

/** Size and SHA-256 of a file on disk. */
async function fingerprint(file) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) { size += chunk.length; hash.update(chunk); }
  return { size, sha256: hash.digest('hex') };
}

module.exports = { getText, getJson, downloadFile, fingerprint };
