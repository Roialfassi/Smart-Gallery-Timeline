'use strict';

// Real exports with the real ffmpeg, checked by decoding what came out.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt video ')); // the space is deliberate
process.env.SGT_CACHE_DIR = path.join(TMP, 'cache');

const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const sharp = require('sharp');
const runtimePaths = require('../src/runtime-paths');
const { getDb, closeDb, openCatalog } = require('../src/db/database');
const ffmpeg = require('../src/services/video/ffmpeg');
const video = require('../src/services/exportvideo');

const FF = video.resolveFfmpeg();
const opt = { skip: FF ? false : 'ffmpeg is not installed: real exports not tested' };
const PROJ = path.join(TMP, 'proj');
const EXPORTS = path.join(PROJ, '.smartgallery', 'exports');
const COLORS = { red: '#c03030', green: '#30a030', blue: '#3040c0', yellow: '#c0b030', purple: '#8030a0' };

// Every ffmpeg the exporter starts, so tests can prove it is gone.
const started = [];
const realStart = ffmpeg.start;
ffmpeg.start = (...a) => { const c = realStart(...a); started.push(c.proc.pid); return c; };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };

let seq = 0;
async function photo({ color = COLORS.red, w = 640, h = 480, raw = null, orientation, name, ...row } = {}) {
  const n = ++seq;
  const file = path.join(PROJ, name || `p${n}.jpg`);
  if (raw !== null) fs.writeFileSync(file, raw);
  else {
    let img = sharp({ create: { width: w, height: h, channels: 3, background: color } });
    if (orientation) img = img.withMetadata({ orientation });
    await img.jpeg({ quality: 95 }).toFile(file);
  }
  return insert({ file_path: file, ...row });
}

function insert({ file_path, lat = null, lon = null, country = null, date = '2024-05-03T10:00:00.000Z', status = 'active', format = 'jpg' }) {
  return Number(getDb().prepare(`INSERT INTO photos (directory_id,file_path,file_name,folder_name,file_size,mtime,content_hash,format,
    date_taken,tz_offset,latitude,longitude,country_code,status) VALUES (1,?,?,'f',1,1,?,?,?,'+00:00',?,?,?,?)`)
    .run(file_path, path.basename(file_path), 'h' + file_path, format, date, lat, lon, country, status).lastInsertRowid);
}

function probe(file) {
  const info = spawnSync(FF, ['-hide_banner', '-i', file, '-map', '0:v:0', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  const frames = Number([...info.matchAll(/frame=\s*(\d+)/g)].pop()[1]);
  const [, w, h] = /Video: h264.*?(\d{3,4})x(\d{3,4})/.exec(info);
  return { info, frames, w: Number(w), h: Number(h), duration: ffmpeg.parseDuration(info), audio: /Audio: aac/.test(info) };
}

/** Colour at one spot of every frame. */
function spot(file, x = 'iw/2-8', y = 'ih/2-8') {
  const raw = execFileSync(FF, ['-v', 'error', '-i', file, '-vf', `crop=16:16:${x}:${y},scale=1:1:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1e8 });
  return Array.from({ length: raw.length / 3 }, (_, i) => [...raw.subarray(i * 3, i * 3 + 3)]);
}

function named(rgb) {
  let best = null, dist = Infinity;
  for (const [name, hex] of Object.entries(COLORS)) {
    const n = parseInt(hex.slice(1), 16);
    const d = Math.hypot(rgb[0] - (n >> 16), rgb[1] - ((n >> 8) & 255), rgb[2] - (n & 255));
    if (d < dist) { dist = d; best = name; }
  }
  return dist < 25 ? best : `other(${rgb})`;
}

/** Loudness in dB of a stretch of the soundtrack. */
function volume(file, from, len) {
  const { stderr } = spawnSync(FF, ['-hide_banner', '-ss', String(from), '-t', String(len), '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  return Number(/mean_volume: (-?[\d.]+|-inf)/.exec(stderr)[1]);
}

function tone(name, seconds) {
  const f = path.join(TMP, name);
  execFileSync(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, f]);
  return f;
}

const quick = { secondsPerPhoto: 0.5, title: false, transition: 'cut', motion: 'none' };
const leftovers = () => fs.readdirSync(EXPORTS).filter((f) => /partial/.test(f));

before(() => {
  fs.mkdirSync(path.join(PROJ, '.smartgallery'), { recursive: true });
  runtimePaths.setActive({ id: 't', baseDir: PROJ, sgDir: path.join(PROJ, '.smartgallery'), name: 'T' }); openCatalog(path.join(runtimePaths.paths().cacheDir, 'gallery.db'), { create: true }).close();
  getDb().prepare("INSERT INTO directories (id,path,status) VALUES (1,?,'idle')").run(PROJ);
});
after(async () => {
  await video.killActive();
  closeDb();
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
afterEach(() => {
  assert.strictEqual(video._internals.active.size, 0, 'no job left registered');
  for (const pid of started.splice(0)) assert.strictEqual(alive(pid), false, `ffmpeg ${pid} still running`);
});

test('choosing photos: exact order, repeats, exclusions, thousands of ids', async () => {
  const db = getDb();
  const ids = [];
  db.transaction(() => { for (let i = 0; i < 40000; i++) ids.push(insert({ file_path: `Z:/none/${i}.jpg`, country: 'XX', date: `2001-01-01T00:00:00.${String(i % 1000).padStart(3, '0')}Z` })); })();
  const order = ids.slice().sort((a, b) => ((a * 7919) % 40009) - ((b * 7919) % 40009));
  const pick = (o) => video._internals.selectPhotos({ excludeIds: [], filters: {}, photoIds: null, ...o });
  assert.deepStrictEqual(pick({ photoIds: order }).rows.map((r) => r.id), order);
  assert.deepStrictEqual(pick({ photoIds: [ids[5], ids[1], ids[5]], excludeIds: [] }).rows.map((r) => r.id), [ids[5], ids[1], ids[5]]);
  assert.deepStrictEqual(pick({ photoIds: ids.slice(0, 4), excludeIds: [ids[1]] }).rows.map((r) => r.id), [ids[0], ids[2], ids[3]]);
  const e = video.estimateExport({ filters: { country: 'XX' }, excludeIds: ids.slice(0, 10) });
  assert.strictEqual(e.photos, 39990, 'filters have no cap either');
  assert.strictEqual(e.durationSeconds, 39990 * 2.5 + 5);
  assert.ok(e.bytes > 0);
  db.prepare("DELETE FROM photos WHERE country_code = 'XX'").run();
});

test('the route uses the shared journey rules, in the order shown', () => {
  const at = (id, hour, lat, extra) => ({ id, file_path: `${id}.jpg`, latitude: lat, longitude: 2, date_taken: `2024-05-03T${hour}:00:00.000Z`, date_source: 'exif', ...extra });
  const [a, b, c, guess, far] = [at(1, '08', 48), at(2, '09', 48.1), at(3, '10', 48.2), at(4, '11', 48.3, { date_source: 'file' }), at(5, '12', 52)];
  const links = (...rows) => video._internals.makePlan({ title: null }, rows).links;
  assert.deepStrictEqual(links(a, b, c), [false, true, true]);
  // Only the shared rule knows that a guessed time belongs to no track.
  assert.deepStrictEqual(links(a, b, c, guess), [false, true, true, false]);
  assert.deepStrictEqual(links(c, far), [false, false], 'too far');
  assert.deepStrictEqual(links(c, b, a), [false, true, true], 'shown backwards');
  assert.deepStrictEqual(links(a, c, b), [false, false, true], 'a to c skips a stop, c to b does not');
  assert.deepStrictEqual(links(a, b, a), [false, true, true], 'repeats');
});

test('nothing usable is an error, not an empty video or the whole library', async () => {
  await photo();
  await assert.rejects(video.exportMp4({ photoIds: [] }), { errorCode: 'PATH_NOT_FOUND' });
  await assert.rejects(video.exportMp4({ filters: { country: 'ZZ' } }), { errorCode: 'PATH_NOT_FOUND', message: /No photos match/ });
  await assert.rejects(video.exportMp4({ aspect: 'wide' }), { errorCode: 'VALIDATION_ERROR' });
});

test('the video holds the chosen photos in the chosen order', opt, async () => {
  const names = Object.keys(COLORS);
  const ids = {};
  for (const n of names) ids[n] = await photo({ color: COLORS[n] });
  const order = ['blue', 'red', 'purple', 'green', 'red', 'yellow'];
  const events = [];
  const r = await video.exportMp4({ ...quick, photoIds: order.map((n) => ids[n]), onProgress: (e) => events.push(e) });
  const colors = spot(r.path).map(named);
  assert.strictEqual(colors.length, 90);
  order.forEach((n, i) => assert.deepStrictEqual([...new Set(colors.slice(i * 15, i * 15 + 15))], [n], `photo ${i}`));

  const p = probe(r.path);
  assert.deepStrictEqual([p.w, p.h, p.frames, p.duration, p.audio], [1280, 720, 90, 3, false]);
  assert.match(p.info, /h264 \(High\).*yuv420p\(tv, bt709/);
  assert.deepStrictEqual({ ...r, path: 0, fileName: 0 }, { path: 0, fileName: 0, frames: 90, photos: 6, durationSeconds: 3, width: 1280, height: 720, skipped: [] });
  assert.strictEqual(path.dirname(r.path), EXPORTS);
  assert.strictEqual(r.fileName, 'May-2024_2024-05.mp4');
  const bytes = fs.readFileSync(r.path);
  assert.ok(bytes.indexOf('moov') < bytes.indexOf('mdat'), 'faststart');

  assert.deepStrictEqual(Object.keys(events[0]).sort(), ['etaSeconds', 'percent', 'phase', 'processed', 'total']);
  assert.strictEqual(events[events.length - 1].percent, 100);
  events.reduce((a, b) => { assert.ok(b.percent >= a.percent, 'never goes back'); return b; });

  const again = await video.exportMp4({ ...quick, photoIds: [ids.red] });
  assert.strictEqual(again.fileName, 'May-2024_2024-05 (2).mp4');
  assert.ok(fs.existsSync(r.path), 'the earlier video is kept');
  assert.deepStrictEqual(leftovers(), []);
});

test('crossfade, motion, cards and map: every shape has the promised size and length', opt, async () => {
  const ids = [
    await photo({ color: COLORS.blue, lat: 48.85, lon: 2.35, country: 'FR' }),
    await photo({ color: COLORS.green, w: 480, h: 800, lat: 45.46, lon: 9.19, country: 'IT', date: '2024-05-05T10:00:00Z' }),
    await photo({ color: COLORS.red }),
  ];
  for (const [aspect, w, h] of [['16:9', 1920, 1080], ['9:16', 1080, 1920], ['1:1', 1080, 1080]]) {
    const options = { photoIds: ids, aspect, quality: '1080p', secondsPerPhoto: 1 };
    const r = await video.exportMp4(options);
    const p = probe(r.path);
    assert.deepStrictEqual([p.w, p.h, p.frames, p.duration], [w, h, 90 + 150, 8], aspect);
    assert.strictEqual(r.fileName.replace(/ \(\d\)/, ''), 'France-Italy_2024-05.mp4');
    const e = video.estimateExport(options);
    assert.deepStrictEqual([e.photos, e.durationSeconds, e.width, e.height], [r.photos, r.durationSeconds, r.width, r.height]);
  }
});

test('a crossfade blends the two photos', opt, async () => {
  const ids = [await photo({ color: COLORS.blue }), await photo({ color: COLORS.yellow })];
  const r = await video.exportMp4({ photoIds: ids, secondsPerPhoto: 1, title: false, motion: 'none' });
  const c = spot(r.path);
  assert.strictEqual(named(c[29]), 'blue');
  assert.strictEqual(named(c[59]), 'yellow');
  const reds = c.slice(29, 46).map((x) => x[0]);
  assert.ok(reds[8] > 90 && reds[8] < 150, `halfway: ${reds[8]}`);
  reds.reduce((a, b) => { assert.ok(b >= a - 2, 'steady'); return b; });
});

test('missing, corrupt and unknown photos are reported and the rest are kept', opt, async () => {
  const good = await photo({ color: COLORS.green });
  const corrupt = await photo({ raw: Buffer.from('this is not a picture') });
  const gone = insert({ file_path: path.join(PROJ, 'gone.jpg') });
  const flagged = insert({ file_path: path.join(PROJ, 'flagged.jpg'), status: 'missing' });
  const last = await photo({ color: COLORS.blue });
  const r = await video.exportMp4({ ...quick, photoIds: [corrupt, good, gone, flagged, 987654321, last] });
  assert.strictEqual(r.photos, 2);
  assert.strictEqual(r.durationSeconds, 1);
  assert.strictEqual(probe(r.path).frames, 30);
  assert.deepStrictEqual(spot(r.path).map(named).filter((x, i, a) => x !== a[i - 1]), ['green', 'blue']);
  const reasons = Object.fromEntries(r.skipped.map((s) => [s.id, s.reason]));
  assert.deepStrictEqual(reasons, { [corrupt]: 'undecodable', [gone]: 'missing', [flagged]: 'missing', 987654321: 'not-found' });

  await assert.rejects(video.exportMp4({ ...quick, photoIds: [corrupt, gone] }), (e) => e.errorCode === 'PATH_NOT_FOUND' && e.skipped.length === 2);
  assert.deepStrictEqual(leftovers(), []);
});

test('portrait photos: orientation respected, sides filled or black as asked', opt, async () => {
  // Stored sideways: left half red, right half blue. Orientation 6 puts red on top.
  const file = path.join(PROJ, 'side.jpg');
  await sharp({ create: { width: 800, height: 400, channels: 3, background: COLORS.red } })
    .composite([{ input: { create: { width: 400, height: 400, channels: 3, background: COLORS.blue } }, left: 400, top: 0 }])
    .withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toFile(file);
  const id = insert({ file_path: file });
  for (const background of ['blur', 'black']) {
    const jpg = await video.renderPreviewFrame({ photoIds: [id], background, motion: 'none', title: false }, 0);
    const { data, info } = await sharp(jpg).raw().toBuffer({ resolveWithObject: true });
    const at = (x, y) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
    assert.deepStrictEqual([info.width, info.height], [1280, 720]);
    assert.strictEqual(named(at(640, 100)), 'red');
    assert.strictEqual(named(at(640, 480)), 'blue');
    const side = at(100, 60);
    if (background === 'black') assert.ok(Math.max(...side) < 8, `black: ${side}`);
    else assert.ok(side[0] > 40 && side[0] < 140, `dimmed red: ${side}`);
  }
});

test('camera RAW files use their embedded preview', opt, async () => {
  const jpeg = await sharp({ create: { width: 1200, height: 800, channels: 3, background: COLORS.purple } }).jpeg({ quality: 95 }).toBuffer();
  const file = path.join(PROJ, 'camera.nef');
  fs.writeFileSync(file, Buffer.concat([Buffer.from('II*\0 not really a raw header'), jpeg]));
  const jpg = await video.renderPreviewFrame({ photoIds: [insert({ file_path: file, format: 'nef' })], motion: 'none' }, 0);
  const { data } = await sharp(jpg).extract({ left: 632, top: 200, width: 16, height: 16 }).resize(1, 1).raw().toBuffer({ resolveWithObject: true });
  assert.strictEqual(named([...data]), 'purple');
});

test('the map appears only with GPS, and the date line does not stretch it', opt, async () => {
  const mapIsDark = async (options) => {
    const { data } = await sharp(await video.renderPreviewFrame({ ...options, motion: 'none' }, options.photoIds.length - 1))
      .extract({ left: 840, top: 0, width: 440, height: 720 }).resize(1, 1).raw().toBuffer({ resolveWithObject: true });
    return data[0] < 60;
  };
  const wide = { w: 1600, h: 900, color: COLORS.red };
  assert.strictEqual(await mapIsDark({ photoIds: [await photo(wide)] }), false, 'photo fills the frame');
  const pacific = [await photo({ ...wide, lat: -17.7, lon: 178, country: 'FJ' }), await photo({ ...wide, lat: -13.8, lon: -171.8, country: 'WS' })];
  assert.strictEqual(await mapIsDark({ photoIds: pacific }), true);
  const r = await video.exportMp4({ ...quick, photoIds: pacific });
  assert.strictEqual(probe(r.path).frames, 30);
});

test('a hostile or enormous title stays inside the frame', opt, async () => {
  const id = await photo({ color: '#000000' });
  for (const title of ['</text><image href="file:///c:/x"/>&amp; <b>', 'W'.repeat(200), 'טיול משפחתי ארוך מאוד '.repeat(9), 'a\u0000\u0008b']) {
    for (const aspect of ['16:9', '9:16', '1:1']) {
      const jpg = await video.renderPreviewFrame({ photoIds: [id], title, aspect }, 'title');
      const { data, info } = await sharp(jpg).greyscale().raw().toBuffer({ resolveWithObject: true });
      let edge = 0, ink = 0;
      for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
        const v = data[y * info.width + x];
        if (v < 100) continue;
        ink++;
        if (x < info.width * 0.05 || x > info.width * 0.95 || y < info.height * 0.05 || y > info.height * 0.95) edge++;
      }
      assert.ok(ink > 50, 'title drawn');
      assert.strictEqual(edge, 0, `${aspect}: ${title.slice(0, 20)}`);
    }
  }
});

test('music: short songs loop, long ones are trimmed, both fade out', opt, async () => {
  const ids = [await photo(), await photo({ color: COLORS.blue })];
  for (const music of [tone('short song.wav', 1), tone('long.mp3', 30)]) {
    const r = await video.exportMp4({ ...quick, secondsPerPhoto: 4, photoIds: ids, musicPath: music });
    const p = probe(r.path);
    assert.strictEqual(p.audio, true, music);
    assert.strictEqual(p.frames, 240, 'picture is never cut');
    assert.ok(Math.abs(p.duration - 8) < 0.03, `duration ${p.duration}`);
    const middle = volume(r.path, 4, 1), end = volume(r.path, 7.7, 0.3);
    assert.ok(middle > -35, `sound at 4 s: ${middle}`);
    assert.ok(end < middle - 10, `fades: ${middle} -> ${end}`);
  }
  assert.deepStrictEqual(leftovers(), []);
});

test('music that is not a sound file is refused before rendering', opt, async () => {
  const id = await photo();
  const text = path.join(TMP, 'notes.mp3');
  fs.writeFileSync(text, 'hello');
  const playlist = path.join(TMP, 'list.mp3');
  fs.writeFileSync(playlist, '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nhttp://127.0.0.1:9/a.mp3\n#EXT-X-ENDLIST\n');
  const picture = path.join(TMP, 'pic.jpg');
  fs.copyFileSync(path.join(PROJ, 'p1.jpg'), picture);
  for (const musicPath of [text, playlist, picture, TMP, path.join(TMP, 'none.mp3'), 'relative.mp3', '-i', 'http://127.0.0.1:9/a.mp3']) {
    await assert.rejects(video.exportMp4({ ...quick, photoIds: [id], musicPath }), { errorCode: 'VALIDATION_ERROR' }, musicPath);
  }
  assert.deepStrictEqual(leftovers(), []);
});

test('cancelling stops ffmpeg, removes the partial file and keeps the earlier video', opt, async () => {
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push(await photo({ w: 1600, h: 1200, color: COLORS.green }));
  const first = await video.exportMp4({ ...quick, photoIds: ids.slice(0, 1) });
  const size = fs.statSync(first.path).size;
  const before = fs.readdirSync(EXPORTS).sort();

  for (const when of [0, 1, 150, 600, 1500]) {
    const ac = new AbortController();
    const run = video.exportMp4({ photoIds: ids, quality: '1080p', signal: ac.signal });
    if (when) setTimeout(() => ac.abort(), when); else ac.abort();
    await assert.rejects(run, { errorCode: 'CANCELLED' }, `after ${when} ms`);
    for (const pid of started) assert.strictEqual(alive(pid), false);
    assert.deepStrictEqual(fs.readdirSync(EXPORTS).sort(), before);
  }
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(video.exportMp4({ photoIds: ids, signal: ac.signal }), { errorCode: 'CANCELLED' });
  assert.strictEqual(fs.statSync(first.path).size, size);
});

test('killActive ends everything at shutdown', opt, async () => {
  const ids = [await photo(), await photo()];
  const run = video.exportMp4({ photoIds: ids, quality: '1080p', secondsPerPhoto: 10 });
  const rejected = assert.rejects(run, { errorCode: 'CANCELLED' });
  while (!started.length) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(await video.killActive(), 1);
  await rejected;
  assert.strictEqual(await video.killActive(), 0);
  assert.deepStrictEqual(leftovers(), []);
});

test('sweeping removes only partial files a dead process of ours left', () => {
  const dir = path.join(TMP, 'sweep');
  fs.mkdirSync(dir);
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  const mine = `sgt-export-${dead}-0123456789abcdef.partial.mp4`;
  const other = `sgt-export-${process.ppid}-0123456789abcdef.partial.mp4`; // a live process
  const keep = [other, 'Holiday.partial.mp4', 'Italy_2024-05.mp4', 'sgt-export-notes.txt', `x${mine}`];
  for (const f of [mine, ...keep]) fs.writeFileSync(path.join(dir, f), 'x');
  video._internals.sweepPartials(dir);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), keep.sort());
});

test('previews: cards, bounds and undecodable photos', opt, async () => {
  const id = await photo({ color: COLORS.purple });
  const bad = await photo({ raw: Buffer.from('nope') });
  for (const i of [0, 'title', 'closing']) {
    const m = await sharp(await video.renderPreviewFrame({ photoIds: [id], aspect: '1:1' }, i)).metadata();
    assert.deepStrictEqual([m.format, m.width, m.height], ['jpeg', 720, 720]);
  }
  await assert.rejects(video.renderPreviewFrame({ photoIds: [id] }, 1), { errorCode: 'VALIDATION_ERROR' });
  await assert.rejects(video.renderPreviewFrame({ photoIds: [bad] }, 0), { errorCode: 'PATH_NOT_FOUND', reason: 'undecodable' });
});
