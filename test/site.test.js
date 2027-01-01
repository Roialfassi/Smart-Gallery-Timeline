'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { offer, fill } = require('../scripts/build-site');

const SITE = path.join(__dirname, '..', 'site');
const page = fs.readFileSync(path.join(SITE, 'index.html'), 'utf8');
const release = (tag, day, more = {}) => ({
  tag_name: tag, draft: false, prerelease: tag.includes('-'), published_at: `2027-02-${day}T10:00:00Z`,
  assets: [{ name: 'SHA256SUMS', size: 1, browser_download_url: 'x' }, { name: `Setup.${tag}.exe`, size: 210 * 1048576, digest: `sha256:${'a'.repeat(64)}`, browser_download_url: `https://example.test/${tag}/Setup.exe` }], ...more,
});

test('the site offers the newest finished version, and a test version only while there is no other', () => {
  const tests = [release('v0.3.0-rc.1', '03'), release('v0.3.0-rc.2', '05'), release('v0.3.0-rc.3', '07', { assets: [] }), release('v0.3.0-rc.4', '08', { draft: true })];
  assert.strictEqual(offer(tests).version, '0.3.0-rc.2');
  assert.strictEqual(offer([...tests, release('v0.2.0', '01')]).version, '0.2.0');
  assert.strictEqual(offer([]), null);
});

test('a release is filled in everywhere on the page', () => {
  const html = fill(page, offer([release('v0.3.0', '09')]));
  assert.strictEqual(html.split('href="https://example.test/v0.3.0/Setup.exe"').length, 3);
  for (const words of ['>0.3.0<', '>210 MB<', '>February 9, 2027<', `>${'a'.repeat(64)}<`, '>Setup.v0.3.0.exe<']) assert.ok(html.includes(words), words);
  assert.ok(!/rc\.|test version|releases\/download/.test(html), 'nothing of the release before is left');
  assert.ok(!fill(page, offer([release('v0.3.0', '09', { assets: [{ name: 'a.exe', size: 1, browser_download_url: 'https://example.test/a.exe' }] })])).includes('Get-FileHash'));
});

test('everything the page needs is beside it, and nothing is loaded from elsewhere', () => {
  const css = fs.readFileSync(path.join(SITE, 'style.css'), 'utf8');
  for (const [, url] of page.matchAll(/<(?:img|script|link)[^>]* (?:src|href)="([^"]+)"/g)) assert.ok(!/^(https?:)?\/\//.test(url) && fs.existsSync(path.join(SITE, url)), url);
  assert.ok(!/url\(|@import/.test(css));
  for (const [, id] of page.matchAll(/href="#([^"]+)"/g)) assert.ok(page.includes(`id="${id}"`), id);
  assert.ok(fs.existsSync(path.join(SITE, 'img', 'share.jpg')));
});
