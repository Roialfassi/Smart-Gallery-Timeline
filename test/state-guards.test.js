'use strict';

// Guards the job / project / tag-origin state transitions: a project switch is
// refused mid-job, an export that fails instantly leaves a terminal snapshot,
// a user's tag survives folder-tag regeneration, the timeline cache notices
// tag moves, and a crash-stale 'scanning' directory is reset on open.
// Sets SGT_CACHE_DIR before requiring app modules (node --test = own process).
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-state-'));
process.env.SGT_CACHE_DIR = path.join(TMP, 'cache');

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const project = require('../src/services/project');
const { getDb, closeDb } = require('../src/db/database');
const keywords = require('../src/services/keywords');
const grouping = require('../src/services/grouping');
const queries = require('../src/api/queries');
const { createApp, runProgressJob } = require('../src/api/server');

const PROJ = path.join(TMP, 'proj');
const OTHER = path.join(TMP, 'other');
let server;
let base;

const api = async (method, url, body) => {
  const res = await fetch(base + url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

function addPhoto(db, n, folder) {
  return db.prepare(`INSERT INTO photos
    (directory_id,file_path,file_name,folder_name,file_size,mtime,content_hash,format,writable,date_taken,status)
    VALUES (1,@fp,@fn,@fld,100,1,@h,'png',0,@dt,'active')`).run({
    fp: path.join(PROJ, folder, `IMG_${n}.png`), fn: `IMG_${n}.png`, fld: folder,
    h: 'h' + n, dt: `2024-05-0${n}T12:00:00.000Z`,
  }).lastInsertRowid;
}

const tagsOf = (id) => queries.photoDetail(id).tags.map((t) => `${t.name}:${t.type}`).sort();

before(async () => {
  project.createProject({ baseDir: OTHER, name: 'Other' });
  project.createProject({ baseDir: PROJ, name: 'Main' });
  const db = getDb();
  db.prepare("INSERT INTO directories (id,path,status) VALUES (1,?,'idle')").run(PROJ);
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => { server.close(); closeDb(); fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5 }); });

test('project switch is refused while a scan/import job runs', async () => {
  let release;
  const job = runProgressJob(() => new Promise((r) => { release = r; }));
  const blocked = await api('POST', '/api/projects/open', { baseDir: OTHER });
  assert.strictEqual(blocked.status, 409);
  assert.match(blocked.body.message, /finish before switching libraries/);
  assert.strictEqual(project.getActive().baseDir, path.resolve(PROJ), 'catalog stays on the job\'s project');

  release({ added: 0 });
  await job;
  // Idle again: the guard lets project changes through (re-open the same one).
  const ok = await api('POST', '/api/projects/open', { baseDir: PROJ });
  assert.strictEqual(ok.status, 200);
});

test('an export that fails instantly leaves a terminal snapshot for late subscribers', async () => {
  const started = await api('POST', '/api/export/mp4', { filters: { country: 'ZZ' } });
  assert.strictEqual(started.status, 200);
  await new Promise((r) => setTimeout(r, 50));
  const { body } = await api('GET', '/api/export/status');
  assert.strictEqual(body.running, false);
  assert.strictEqual(body.terminal && body.terminal.phase, 'fatal');
});

test('a user tag matching a folder keyword survives folder-tag regeneration', async () => {
  const db = getDb();
  const inParis = addPhoto(db, 1, 'Paris');
  const atHome = addPhoto(db, 2, 'Lyon');
  keywords.regenerateFolderTags();
  assert.deepStrictEqual(tagsOf(inParis), ['paris:automatic']);

  // The user tags a Lyon photo "paris" — the tag name already exists as automatic.
  const r = await api('POST', `/api/photos/${atHome}/tags`, { name: 'paris' });
  assert.strictEqual(r.status, 200);
  keywords.regenerateFolderTags();
  assert.deepStrictEqual(tagsOf(atHome), ['lyon:automatic', 'paris:manual'], 'manual link kept');

  // Confirming a folder tag by hand upgrades that link; it then outlives a folder rename.
  await api('POST', `/api/photos/${inParis}/tags`, { name: 'paris' });
  db.prepare("UPDATE photos SET folder_name = 'Rome' WHERE id = ?").run(inParis);
  keywords.regenerateFolderTags();
  assert.deepStrictEqual(tagsOf(inParis), ['paris:manual', 'rome:automatic']);
});

test('timeline group cache notices a tag moving between photos', () => {
  const db = getDb();
  const a = addPhoto(db, 3, 'Misc');
  const b = addPhoto(db, 4, 'Misc');
  db.prepare("INSERT INTO tags (name, type) VALUES ('beach', 'manual')").run();
  const tag = db.prepare("SELECT id FROM tags WHERE name = 'beach'").get().id;
  db.prepare('INSERT INTO photo_tags (photo_id, tag_id) VALUES (?, ?)').run(a, tag);

  const ids = () => grouping.buildGroups({ tag: 'beach' }, { mode: 'time', step: 8 })
    .groups.flatMap((g) => g.photos.map((p) => p.id));
  assert.deepStrictEqual(ids(), [a]);
  // Same number of links, different photo: counts alone would serve the stale result.
  db.prepare('UPDATE photo_tags SET photo_id = ? WHERE photo_id = ? AND tag_id = ?').run(b, a, tag);
  assert.deepStrictEqual(ids(), [b]);
});

test('opening a project resets a directory left "scanning" by a crash', () => {
  getDb().prepare("UPDATE directories SET status = 'scanning' WHERE id = 1").run();
  project.openProject(PROJ);
  assert.strictEqual(getDb().prepare('SELECT status FROM directories WHERE id = 1').get().status, 'idle');
});

test('migration seeds per-link tag origin from the old per-tag type', () => {
  const legacy = path.join(TMP, 'legacy');
  fs.mkdirSync(path.join(legacy, '.smartgallery'), { recursive: true });
  const raw = new Database(path.join(legacy, '.smartgallery', 'gallery.db'));
  raw.exec(`
    CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, type TEXT NOT NULL DEFAULT 'manual');
    CREATE TABLE photo_tags (photo_id INTEGER NOT NULL, tag_id INTEGER NOT NULL, PRIMARY KEY (photo_id, tag_id));
    INSERT INTO tags (id, name, type) VALUES (1, 'paris', 'automatic'), (2, 'family', 'manual');
    INSERT INTO photo_tags (photo_id, tag_id) VALUES (7, 1), (7, 2);
  `);
  raw.close();

  project.openProject(legacy);
  const rows = getDb().prepare('SELECT tag_id, source FROM photo_tags ORDER BY tag_id').all();
  assert.deepStrictEqual(rows.map((r) => r.source), ['automatic', 'manual']);
  project.openProject(PROJ);
});
