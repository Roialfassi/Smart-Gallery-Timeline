'use strict';

// Node treats every script below a "test" folder, and scripts with certain names anywhere,
// as tests. A helper among them runs as an empty or hanging "test".
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', '.git', 'dist-installer', 'cache', 'demo-photos']);

function scripts(dir = ROOT) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return SKIP.has(e.name) ? [] : scripts(full);
    return /\.[cm]?js$/.test(e.name) ? [path.relative(ROOT, full).split(path.sep).join('/')] : [];
  });
}

test('a bare "node --test" finds the test files and nothing else', () => {
  const found = scripts().filter((f) => /(^|\/)test\//.test(f) || /(^|\/)(test|test-[^/]*|[^/]*[._-]test)\.[cm]?js$/.test(f));
  assert.deepStrictEqual(found.filter((f) => !/^test\/[^/]+\.test\.js$/.test(f)), []);
  assert.ok(found.length > 30);
});
