'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { TMP, photo, api, getDb, newProject, url } = require('../test-support/catalog');
const { runScan } = require('../src/api/server');
const project = require('../src/services/project');

/** Every file and folder below `dir` with size and time, to prove nothing was touched. */
function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map((f) => {
    const st = fs.statSync(path.join(dir, f));
    return st.isDirectory() ? f : `${f}|${st.size}|${st.mtimeMs}`;
  });
}

async function linked(name) {
  const dir = path.join(TMP, name);
  await photo(path.join(dir, 'a', 'one.jpg'));
  await photo(path.join(dir, 'two.jpg'));
  const { status, body } = await api('POST', '/api/projects/link', { baseDir: dir, name });
  assert.strictEqual(status, 200, JSON.stringify(body));
  await runScan(dir);
  return { dir, project: body.project };
}
const total = async () => (await api('GET', '/api/layout')).body.total;

test('browsing a folder in place writes nothing into it', async () => {
  const dir = path.join(TMP, 'Family Photos');
  await photo(path.join(dir, 'x.jpg'));
  const before = snapshot(dir);
  const { body } = await api('POST', '/api/projects/link', { baseDir: dir });
  assert.strictEqual(body.project.linked, true);
  assert.ok(!body.project.catalogDir.startsWith(dir), 'the catalog lives elsewhere');
  await runScan(dir);
  const { ids: [id] } = (await api('GET', '/api/layout')).body;
  assert.strictEqual((await fetch(url(`/api/thumb/${id}`))).status, 200);
  await api('POST', '/api/photos/tags', { ids: [id], add: ['kids'] });
  await api('POST', '/api/photos/favorite', { ids: [id], favorite: true });
  assert.deepStrictEqual(snapshot(dir), before);

  const refused = await api('POST', '/api/import/folders', { sources: [TMP] });
  assert.deepStrictEqual([refused.status, refused.body.errorCode], [409, 'LINKED_LIBRARY']);
  const again = await api('POST', '/api/projects/link', { baseDir: dir });
  assert.deepStrictEqual([again.body.existing, again.body.project.id], [true, body.project.id], 'choosing it again opens it');
  const recent = (await api('GET', '/api/projects/recent')).body.projects.find((r) => r.baseDir === dir);
  assert.deepStrictEqual([recent.linked, recent.available], [true, true]);
});


test('an unplugged folder can still be browsed, and is found again elsewhere', async () => {
  const { dir } = await linked('Drive E');
  const ids = (await api('GET', '/api/layout')).body.ids;
  await api('POST', '/api/photos/favorite', { ids: [ids[0]], favorite: true });
  const moved = path.join(TMP, 'Drive F');
  newProject(); // a drive cannot be renamed while its library is in use
  fs.renameSync(dir, moved);

  assert.strictEqual((await api('POST', '/api/projects/open', { baseDir: dir })).status, 200, 'opens without the drive');
  assert.strictEqual((await api('GET', '/api/projects/connection')).body.connected, false);
  assert.strictEqual(await total(), 2);
  const picture = await fetch(url(`/api/display/${ids[0]}`));
  assert.deepStrictEqual([picture.status, picture.headers.get('x-saved-preview')], [200, '1'], 'saved previews stand in');
  assert.strictEqual((await api('POST', '/api/scan', {})).status, 404, 'a scan cannot declare everything gone');

  const wrong = path.join(TMP, 'Wrong');
  await photo(path.join(wrong, 'other.jpg'));
  assert.strictEqual((await api('POST', '/api/projects/reconnect', { baseDir: wrong })).body.errorCode, 'DIFFERENT_FOLDER');
  assert.strictEqual(project.getActive().baseDir, dir, 'the library is unchanged');

  const { body } = await api('POST', '/api/projects/reconnect', { baseDir: moved });
  assert.strictEqual(body.project.baseDir, moved);
  assert.strictEqual((await api('GET', '/api/projects/connection')).body.connected, true);
  const summary = await runScan(moved);
  assert.deepStrictEqual([summary.added, summary.missing, summary.skipped], [0, 0, 2]);
  assert.strictEqual(getDb().prepare('SELECT favorite FROM photos WHERE id = ?').pluck().get(ids[0]), 1);
  assert.ok(!(await api('GET', '/api/projects/recent')).body.projects.some((r) => r.baseDir === dir));
});

test('linking refuses what it should', async () => {
  assert.strictEqual((await api('POST', '/api/projects/link', { baseDir: path.join(TMP, 'nowhere') })).status, 404);
  assert.strictEqual((await api('POST', '/api/projects/link', {})).status, 400);
  const root = await api('POST', '/api/projects/link', { baseDir: path.parse(TMP).root });
  assert.strictEqual(root.body.errorCode, 'NEEDS_CONFIRMATION');
  const managed = newProject();
  assert.strictEqual((await api('POST', '/api/projects/link', { baseDir: managed })).body.existing, true, 'a managed library just opens');
});

test('copies never replace a file and never land in the library', async () => {
  const { dir } = await linked('Source');
  const { ids } = (await api('GET', '/api/layout?order=oldest')).body;
  const out = path.join(TMP, 'out');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'one.jpg'), 'mine');
  assert.strictEqual((await api('POST', '/api/copies', { ids, destination: dir })).status, 400);
  assert.strictEqual((await api('POST', '/api/copies', { ids, destination: 'relative' })).status, 400);
  assert.strictEqual((await api('POST', '/api/copies', { ids, destination: out })).status, 200);
  let state;
  do { state = (await api('GET', '/api/copies/status')).body; } while (state.running);
  assert.deepStrictEqual([state.terminal.phase, state.terminal.copied], ['complete', 2]);
  assert.deepStrictEqual(fs.readdirSync(out).sort(), ['one (2).jpg', 'one.jpg', 'two.jpg']);
  assert.strictEqual(fs.readFileSync(path.join(out, 'one.jpg'), 'utf8'), 'mine');
  assert.deepStrictEqual(fs.readFileSync(path.join(out, 'one (2).jpg')), fs.readFileSync(path.join(dir, 'a', 'one.jpg')));
});

test('a picture may be cached only under the current image version', async () => {
  const { dir } = await linked('Versions');
  const { ids: [id] } = (await api('GET', '/api/layout')).body;
  const { project: { id: p, imageVersion } } = (await api('GET', '/api/projects/active')).body;
  const cache = async (v) => (await fetch(url(`/api/thumb/${id}?p=${p}&v=${v}`))).headers.get('cache-control');
  assert.match(await cache(imageVersion), /immutable/);
  assert.strictEqual(await cache('old'), 'private, no-cache');
  await photo(path.join(dir, 'two.jpg'));
  await photo(path.join(dir, 'a', 'one.jpg'));
  await runScan(dir);
  assert.notStrictEqual((await api('GET', '/api/projects/active')).body.project.imageVersion, imageVersion);
  assert.strictEqual(await cache(imageVersion), 'private, no-cache');
});

test('looking for new photos by itself never holds up what the user asks for', async () => {
  const dir = path.join(TMP, 'Looks by itself');
  for (let i = 0; i < 12; i++) await photo(path.join(dir, `${i}.jpg`));
  await api('POST', '/api/projects/link', { baseDir: dir, name: 'Looks' });

  assert.strictEqual((await api('POST', '/api/scan', { quiet: true })).body.started, true);
  assert.strictEqual((await api('POST', '/api/scan', { quiet: true })).body.started, false, 'one at a time');
  assert.strictEqual((await api('POST', '/api/scan', {})).status, 200, 'the user’s own scan takes over');
  assert.strictEqual((await api('POST', '/api/scan', {})).status, 409, 'and is not interrupted by another');
  assert.strictEqual((await api('POST', '/api/projects/link', { baseDir: dir })).status, 409, 'nor by opening a library');
  while ((await api('GET', '/api/scan/status')).body.running) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(await total(), 12);

  await photo(path.join(dir, 'later.jpg'));
  await api('POST', '/api/scan', { quiet: true });
  const { dir: other } = await linked('Opened meanwhile');
  assert.strictEqual(project.getActive().baseDir, other, 'another library opens at once');
  assert.strictEqual(await total(), 2);
});
