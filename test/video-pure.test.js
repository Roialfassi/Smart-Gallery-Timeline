'use strict';

// Pure parts of the video export: options, timing, layout, text, dates, route
// geometry and ffmpeg arguments. No database, no ffmpeg.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const o = require('../src/services/video/options');
const c = require('../src/services/video/captions');
const ff = require('../src/services/video/ffmpeg');
const route = require('../src/services/video/route');
const px = require('../src/services/video/pixels');
const text = require('../src/services/video/text');

const invalid = { errorCode: 'VALIDATION_ERROR' };

test('options: defaults, clamping and rejection', () => {
  const d = o.normalizeOptions({});
  assert.deepStrictEqual([d.photoIds, d.aspect, d.quality, d.transition, d.motion, d.background, d.secondsPerPhoto, d.title],
    [null, '16:9', '720p', 'crossfade', 'kenburns', 'blur', 2.5, null]);
  assert.strictEqual(o.normalizeOptions({ secondsPerPhoto: 99 }).secondsPerPhoto, 10);
  assert.strictEqual(o.normalizeOptions({ secondsPerPhoto: 0.01 }).secondsPerPhoto, 0.5);
  assert.deepStrictEqual(o.normalizeOptions({ photoIds: [] }).photoIds, [], 'an empty choice is not "everything"');
  assert.deepStrictEqual(o.normalizeOptions({ photoIds: ['3', 1, 3] }).photoIds, [3, 1, 3]);
  for (const bad of [{ aspect: '4:3' }, { quality: '8k' }, { transition: 'constructor' }, { photoIds: 'all' },
    { photoIds: [1.5] }, { photoIds: ['1 OR 1'] }, { secondsPerPhoto: 'x' }, { musicPath: 5 }, { title: {} }]) {
    assert.throws(() => o.normalizeOptions(bad), invalid, JSON.stringify(bad));
  }
});

test('layout: every shape is even, inside the frame, and without overlap', () => {
  const sizes = { '16:9': { '720p': [1280, 720], '1080p': [1920, 1080] }, '9:16': { '720p': [720, 1280], '1080p': [1080, 1920] }, '1:1': { '720p': [720, 720], '1080p': [1080, 1080] } };
  for (const aspect of o.ASPECTS) for (const quality of o.QUALITIES) for (const hasMap of [true, false]) {
    const l = o.layout(aspect, quality, hasMap);
    assert.deepStrictEqual([l.width, l.height], sizes[aspect][quality]);
    assert.strictEqual(!!l.map, hasMap);
    const rects = [l.photo, l.map, l.caption].filter(Boolean);
    for (const r of rects) {
      for (const v of [r.x, r.y, r.w, r.h]) assert.strictEqual(v % 2, 0, `${aspect} ${quality}`);
      assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= l.width && r.y + r.h <= l.height, `${aspect} ${quality} inside`);
    }
    if (hasMap) {
      assert.strictEqual(rects.reduce((a, r) => a + r.w * r.h, 0), l.width * l.height, 'panels tile the frame');
    } else assert.deepStrictEqual(l.photo, { x: 0, y: 0, w: l.width, h: l.height });
  }
});

test('timing: transitions never change the length', () => {
  for (const transition of ['cut', 'crossfade']) {
    const t = o.timing(o.normalizeOptions({ secondsPerPhoto: 2, transition }));
    assert.strictEqual(o.totalFrames(10, t), 10 * 60 + 2 * 75);
  }
  const quick = o.timing(o.normalizeOptions({ secondsPerPhoto: 0.5, title: false }));
  assert.ok(quick.fadeFrames < quick.photoFrames / 2);
  assert.strictEqual(o.totalFrames(3, quick), 45);
  assert.strictEqual(o.totalFrames(0, quick), 0);
});

test('motion: the window stays inside the photo and moves smoothly', () => {
  const pane = { w: 1248, h: 1080 };
  const tex = o.textureSize(pane, 'kenburns');
  for (let i = 0; i < 8; i++) {
    let last = null, lastStep = null;
    for (let f = 0; f <= 90; f++) {
      const w = o.motionWindow(i, f / 90, pane, tex);
      assert.ok(w.x >= -1e-9 && w.y >= -1e-9 && w.x + pane.w * w.s <= tex.w + 1e-6 && w.y + pane.h * w.s <= tex.h + 1e-6);
      if (last !== null) {
        const step = w.x - last;
        assert.ok(Math.abs(step) < 1.5, 'gentle');
        if (lastStep !== null) assert.ok(Math.abs(step - lastStep) < 1e-6, 'constant speed: no jitter');
        lastStep = step;
      }
      last = w.x;
    }
  }
});

test('sampling follows sub-pixel movement instead of jumping by whole pixels', () => {
  const tex = px.makeFrame(64, 32);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 64; x++) tex.planes[0].d[y * 64 + x] = x * 3;
  const out = px.makeFrame(32, 16);
  const seen = [];
  for (const x of [4, 4.34, 4.67, 5]) {
    px.sample(out, { x: 0, y: 0, w: 32, h: 16 }, tex, { x, y: 2, s: 1 });
    seen.push(out.planes[0].d[8 * 32 + 10]);
  }
  assert.deepStrictEqual(seen, [42, 43, 44, 45]);
});

test('dates: local day, not UTC day', () => {
  assert.strictEqual(c.formatDate(c.localDate({ date_taken: '2024-05-02T22:00:00.000Z', tz_offset: '+09:00' })), '3 May 2024');
  assert.strictEqual(c.formatDate(c.localDate({ date_taken: '2024-05-02T02:00:00.000Z', tz_offset: '-07:00' })), '1 May 2024');
  assert.strictEqual(c.formatDate(c.localDate({ date_local: '2024-05-03T07:00:00', date_taken: '2024-05-02T22:00:00Z', tz_offset: null })), '3 May 2024');
  assert.strictEqual(c.localDate({ date_taken: null }), null);
  assert.strictEqual(c.localDate({ date_taken: 'garbage' }), null);
});

test('titles, ranges and file names', () => {
  const d = (y, m, day) => ({ y, m, d: day });
  assert.strictEqual(c.formatRange([d(2024, 5, 14), null, d(2024, 5, 3)]), '3 – 14 May 2024');
  assert.strictEqual(c.formatRange([d(2024, 4, 30), d(2024, 5, 3)]), '30 April – 3 May 2024');
  assert.strictEqual(c.formatRange([d(2023, 12, 30), d(2024, 1, 2)]), '30 December 2023 – 2 January 2024');
  assert.strictEqual(c.formatRange([null]), '');
  assert.strictEqual(c.defaultTitle(['Italy', 'France'], []), 'Italy & France');
  assert.strictEqual(c.defaultTitle(['A', 'B', 'C', 'D'], []), 'A, B & 2 more');
  assert.strictEqual(c.defaultTitle([], []), 'My photos');
  const when = [d(2024, 5, 3)];
  assert.strictEqual(c.videoFileName('Italy & France', when), 'Italy-France_2024-05.mp4');
  assert.strictEqual(c.videoFileName('הטיול שלנו', when), 'הטיול-שלנו_2024-05.mp4');
  assert.strictEqual(c.videoFileName('..\\..\\evil: <a>|?*', []), 'evil-a.mp4');
  assert.strictEqual(c.videoFileName('CON', []), 'Video-CON.mp4');
  assert.strictEqual(c.videoFileName('///', []), 'Video.mp4');
  assert.ok(c.videoFileName('x'.repeat(500), when).length < 80);
  assert.deepStrictEqual(c.closingText(1, 0.4, 1), { heading: '1 photo', sub: '' });
  assert.deepStrictEqual(c.closingText(1200, 1234.4, 2), { heading: '1,200 photos', sub: 'about 1,234 km  ·  2 countries' });
});

test('text: escaped, stripped of characters XML forbids, and fitted', async () => {
  assert.strictEqual(o.cleanText('a\u0000b\u0008\n c\ud800'), 'ab c');
  const block = text.textBlock({ size: 10, lines: ['<script>&"\''] }, { x: 0, y: 0, color: '#fff' });
  assert.ok(block.svg.includes('&lt;script&gt;&amp;&quot;&#39;') && !block.svg.includes('<script>'));
  const mono = async (s) => Array.from(s).length * 0.5;
  assert.deepStrictEqual(await text.fitText('one two', { maxWidth: 1000, size: 20 }, mono), { size: 20, lines: ['one two'] });
  for (const s of ['word '.repeat(80), 'x'.repeat(300), 'שלום '.repeat(60)]) {
    const fit = await text.fitText(s, { maxWidth: 200, size: 40, minSize: 20, maxLines: 3 }, mono);
    assert.ok(fit.lines.length <= 3 && fit.lines[2].endsWith('…'));
    for (const l of fit.lines) assert.ok(await mono(l) * fit.size <= 200, l);
  }
  assert.strictEqual(text.isRtl('2024 טיול'), true);
  assert.strictEqual(text.isRtl('Trip טיול'), false);
});

test('route: crossing the date line is a short hop', () => {
  const [a, b] = route.unwrapLongitudes([179, -179]);
  assert.ok(Math.abs(b - a - 2) < 1e-9, 'two degrees apart, eastwards');
  assert.deepStrictEqual(route.unwrapLongitudes([-10, 10]).map(Math.round), [-10, 10]);
  assert.deepStrictEqual(route.unwrapLongitudes([]), []);
  const p = route.projection([{ lat: -17, lon: 178 }, { lat: -17, lon: -178 }, { lat: -14, lon: -172 }], 600, 400, 40);
  assert.ok(p.view.east - p.view.west < 30, 'zoomed to the islands, not the world');
  assert.ok(p.points[0].x < p.points[1].x && p.points[1].x < p.points[2].x);
  for (const q of p.points) assert.ok(q.x >= 39 && q.x <= 561 && q.y >= 39 && q.y <= 361);
});

test('route: one place, and the poles, still project to finite points', () => {
  for (const pts of [[{ lat: 48, lon: 2 }], [{ lat: 90, lon: 0 }, { lat: -90, lon: 180 }]]) {
    for (const q of route.projection(pts, 600, 400, 40).points) assert.ok(Number.isFinite(q.x) && q.x >= 0 && q.x <= 600 && q.y >= 0 && q.y <= 400);
  }
});

test('ffmpeg arguments: compatible output, and paths that cannot become options or addresses', () => {
  const e = ff.encodeArgs({ width: 1280, height: 720, fps: 30, out: 'out.mp4', threads: 4 });
  const after = (list, flag) => list[list.lastIndexOf(flag) + 1];
  assert.strictEqual(after(e, '-c:v'), 'libx264');
  assert.strictEqual(after(e, '-pix_fmt'), 'yuv420p');
  assert.strictEqual(after(e, '-movflags'), '+faststart');
  assert.strictEqual(after(e, '-s'), '1280x720');

  for (const music of ['-i evil.mp3', 'http://example.com/a.mp3', 'concat:a|b']) {
    const m = ff.musicArgs({ video: 'v.mp4', music, duration: 12.5, loop: true, out: 'o.mp4' });
    assert.ok(!m.includes(music));
    assert.ok(m.includes('file:' + path.resolve(music)));
    assert.strictEqual(m.filter((x) => x === '-protocol_whitelist').length, 2);
  }
  const m = ff.musicArgs({ video: 'v.mp4', music: 'a.mp3', duration: 12.5, loop: true, out: 'o.mp4' });
  assert.ok(!m.includes('-shortest'));
  assert.strictEqual(after(m, '-t'), '12.500');
  assert.match(after(m, '-af'), /atrim=0:12\.500,afade=t=out:st=10\.500:d=2\.000/);
  assert.ok(m.indexOf('-stream_loop') > m.indexOf('-i') && m.indexOf('-stream_loop') < m.lastIndexOf('-i'));
  assert.ok(!ff.musicArgs({ video: 'v', music: 'a', duration: 5, loop: false, out: 'o' }).includes('-stream_loop'));
  assert.strictEqual(ff.parseDuration('  Duration: 01:02:03.50, start'), 3723.5);
  assert.strictEqual(ff.parseDuration('Duration: N/A'), null);
});
