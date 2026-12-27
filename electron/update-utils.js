'use strict';

/*
 * Pure decisions for the updater: version order, which release file to use, and
 * whether an automatic check is due. Network code is in update-net.js, signatures
 * in update-signature.js, and dialogs and launching in updater.js.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

// "v1.2.3-beta.1+build" -> { nums: [1,2,3], pre: ['beta','1'] }. Missing parts count as 0.
function parseVersion(v) {
  const [main, ...pre] = String(v == null ? '' : v).trim().replace(/^v/i, '').split('+')[0].split('-');
  const nums = main.split('.').map((n) => parseInt(n, 10) || 0);
  while (nums.length < 3) nums.push(0);
  return { nums, pre: pre.length ? pre.join('-').split('.') : [] };
}

/** SemVer precedence: 1 if a > b, -1 if a < b, 0 if equal. A pre-release is lower than its release. */
function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] || 0) - (y.nums[i] || 0);
    if (d) return Math.sign(d);
  }
  if (!x.pre.length || !y.pre.length) return Math.sign(y.pre.length - x.pre.length);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Math.sign(Number(p) - Number(q));
    if (pn !== qn) return pn ? -1 : 1; // numeric identifiers sort before text
    return p < q ? -1 : 1;
  }
  return 0;
}

const isPrerelease = (v) => parseVersion(v).pre.length > 0;

/** True when `latest` should be offered to someone on `current`. Stable users are never offered a pre-release. */
function isNewer(latest, current) {
  return compareVersions(latest, current) > 0 && (!isPrerelease(latest) || isPrerelease(current));
}

// Parse "owner/repo" from a package.json `repository` field (object or string,
// https or ssh GitHub URL). Returns `fallback` when it can't be parsed.
function parseRepo(repository, fallback) {
  const url = repository && (typeof repository === 'string' ? repository : repository.url);
  if (url) {
    const m = String(url).match(/github\.com[/:]+([^/]+)\/([^/.]+?)(?:\.git)?(?:[/#?].*)?$/i);
    if (m) return { owner: m[1], repo: m[2] };
  }
  return fallback || null;
}

/**
 * The installer for exactly this version, or null. Never falls back to another .exe.
 * GitHub replaces the spaces in uploaded file names with dots, so both are accepted.
 */
function pickInstallerAsset(assets, version) {
  return (Array.isArray(assets) ? assets : []).find((a) => {
    const m = a && /^Smart[ .-]Gallery[ .-]Timeline[ .-]Setup[ .-](.+)\.exe$/.exec(a.name);
    return Boolean(m) && m[1] === version;
  }) || null;
}

/** The detached signature published next to `installer`, or null. */
function pickSignatureAsset(assets, installer) {
  return (Array.isArray(assets) ? assets : []).find((a) => a && a.name === installer.name + '.sig') || null;
}

/** GitHub's asset digest "sha256:<64 hex>" -> lower-case hex, or null when missing or another algorithm. */
function parseDigest(digest) {
  const m = /^sha256:([0-9a-f]{64})$/i.exec(typeof digest === 'string' ? digest : '');
  return m ? m[1].toLowerCase() : null;
}

/** Automatic checks run at most once a day. A clock set back must not stop them for good. */
function autoCheckDue({ autoCheck, lastCheckAt }, now) {
  if (autoCheck === false) return false;
  const last = Number(lastCheckAt) || 0;
  return last > now || now - last >= DAY_MS;
}

module.exports = {
  compareVersions, isNewer, parseRepo, pickInstallerAsset, pickSignatureAsset, parseDigest, autoCheckDue,
};
