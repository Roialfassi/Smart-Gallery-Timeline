'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const {
  compareVersions, isNewer, parseRepo, pickInstallerAsset, pickSignatureAsset, parseDigest, autoCheckDue,
} = require('../electron/update-utils');

test('compareVersions: ordering, padding, v-prefix, pre-release', () => {
  assert.strictEqual(compareVersions('0.2.0', '0.1.0'), 1);
  assert.strictEqual(compareVersions('0.1.0', '0.2.0'), -1);
  assert.strictEqual(compareVersions('1.0.0', '1.0.0'), 0);
  assert.strictEqual(compareVersions('0.1.10', '0.1.2'), 1, 'numeric, not lexical');
  assert.strictEqual(compareVersions('v0.2.0', '0.2.0'), 0, 'leading v ignored');
  assert.strictEqual(compareVersions('1.2', '1.2.0'), 0, 'missing patch == 0');
  assert.strictEqual(compareVersions('1.0.0+a', '1.0.0+b'), 0, 'build metadata ignored');
});

test('compareVersions: pre-releases follow SemVer precedence', () => {
  // The example order from semver.org, section 11.
  const order = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2',
    '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1-a'];
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) {
      assert.strictEqual(compareVersions(order[i], order[j]), Math.sign(i - j), `${order[i]} vs ${order[j]}`);
    }
  }
});

test('isNewer: beta users get the final release, stable users never get a beta', () => {
  assert.ok(isNewer('0.3.0', '0.3.0-beta.1'));
  assert.ok(isNewer('0.3.0-beta.2', '0.3.0-beta.1'));
  assert.ok(!isNewer('0.3.0-beta.1', '0.2.0'));
  assert.ok(!isNewer('', '0.1.0'));
});

test('isNewer: only strictly greater is an update', () => {
  assert.ok(isNewer('0.2.0', '0.1.9'));
  assert.ok(!isNewer('0.1.0', '0.1.0'));
  assert.ok(!isNewer('0.1.0', '0.2.0'));
});

test('parseRepo: https, ssh, shorthand, fallback', () => {
  const fb = { owner: 'fb', repo: 'fb' };
  assert.deepStrictEqual(parseRepo({ url: 'https://github.com/Roialfassi/Smart-Gallery-Timeline.git' }, fb),
    { owner: 'Roialfassi', repo: 'Smart-Gallery-Timeline' });
  assert.deepStrictEqual(parseRepo('git@github.com:Owner/Repo.git', fb), { owner: 'Owner', repo: 'Repo' });
  assert.deepStrictEqual(parseRepo('https://github.com/a/b', fb), { owner: 'a', repo: 'b' });
  assert.deepStrictEqual(parseRepo(undefined, fb), fb, 'falls back when missing');
  assert.deepStrictEqual(parseRepo('https://gitlab.com/a/b', fb), fb, 'non-github falls back');
});

test('pickInstallerAsset: only the installer for that exact version', () => {
  const spaces = { name: 'Smart Gallery Timeline Setup 0.2.0.exe' };
  const dots = { name: 'Smart.Gallery.Timeline.Setup.0.2.0.exe' };
  assert.strictEqual(pickInstallerAsset([{ name: 'tool.exe' }, spaces], '0.2.0'), spaces);
  assert.strictEqual(pickInstallerAsset([dots], '0.2.0'), dots);
  assert.strictEqual(pickInstallerAsset([dots], '0.3.0'), null, 'another version');
  assert.strictEqual(pickInstallerAsset([{ name: 'tool.exe' }, { name: 'Other Setup 0.2.0.exe' }], '0.2.0'), null);
  assert.strictEqual(pickInstallerAsset(undefined, '0.2.0'), null);
});

test('pickSignatureAsset and parseDigest', () => {
  const sig = { name: 'a.exe.sig' };
  assert.strictEqual(pickSignatureAsset([{ name: 'b.sig' }, sig], { name: 'a.exe' }), sig);
  assert.strictEqual(pickSignatureAsset([], { name: 'a.exe' }), null);
  assert.strictEqual(parseDigest('sha256:' + 'AB'.repeat(32)), 'ab'.repeat(32));
  for (const bad of [undefined, null, '', 'sha256:abc', 'md5:' + 'ab'.repeat(32), 'ab'.repeat(32)]) {
    assert.strictEqual(parseDigest(bad), null);
  }
});

test('autoCheckDue: once a day, unless turned off', () => {
  const now = Date.UTC(2026, 0, 10);
  const hour = 3600 * 1000;
  assert.ok(autoCheckDue({ lastCheckAt: 0 }, now));
  assert.ok(!autoCheckDue({ lastCheckAt: now - 23 * hour }, now));
  assert.ok(autoCheckDue({ lastCheckAt: now - 24 * hour }, now));
  assert.ok(autoCheckDue({ lastCheckAt: now + hour }, now), 'a clock set back does not stop checks');
  assert.ok(!autoCheckDue({ autoCheck: false, lastCheckAt: 0 }, now));
});
