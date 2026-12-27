'use strict';

// Tag write-back must change dc:subject and nothing else, or leave the file alone.
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-writeback-'));
// The writer keeps its locks in the system temp folder; point that at ours.
const LOCK_TMP = path.join(TMP, 'systemp');
fs.mkdirSync(LOCK_TMP);
process.env.TMPDIR = process.env.TMP = process.env.TEMP = LOCK_TMP;

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const sharp = require('sharp');
const exifr = require('exifr');
const { computeContentHash } = require('../src/services/hashing');
const { setKeywords, readEmbeddedKeywords, assertOnlyKeywordsDiffer } = require('../src/services/xmp');
const { writeTagsToJpeg, restoreOriginal } = require('../src/services/exifwriter');

const XMP = 'http://ns.adobe.com/xap/1.0/\0';
let plain; // baseline JPEG from sharp
let progressive;
let n = 0;

const seg = (marker, ...parts) => {
  const data = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p, 'latin1'))));
  const h = Buffer.from([0xff, marker, 0, 0]);
  h.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([h, data]);
};
const withSegs = (jpeg, ...segs) => Buffer.concat([jpeg.subarray(0, 2), ...segs, jpeg.subarray(2)]);
const xmpSeg = (text) => seg(0xe1, XMP, Buffer.from(text));
const save = (buf, name = `p${++n}.jpg`) => {
  const dir = fs.mkdtempSync(path.join(TMP, 'd-'));
  const p = path.join(dir, name);
  fs.writeFileSync(p, buf);
  return p;
};
const hashOf = (buf) => computeContentHash('', 'jpg', buf);
const code = (c) => (e) => { assert.strictEqual(e.errorCode, c, e.stack); return true; };

/** Little-endian TIFF with camera, caption, OffsetTime, MakerNote, unknown tag, GPS. */
function buildExif({ extra = [] } = {}) {
  const blocks = [];
  const A = (tag, s) => ({ tag, type: 2, count: s.length + 1, data: Buffer.from(s + '\0', 'utf8') });
  const U = (tag, b) => ({ tag, type: 7, count: b.length, data: b });
  const S = (tag, v) => { const d = Buffer.alloc(4); d.writeUInt16LE(v); return { tag, type: 3, count: 1, data: d }; };
  const L = (tag, v) => { const d = Buffer.alloc(4); d.writeUInt32LE(v); return { tag, type: 4, count: 1, data: d }; };
  const R = (tag, vals) => {
    const d = Buffer.alloc(vals.length * 8);
    vals.forEach(([a, b], i) => { d.writeUInt32LE(a, i * 8); d.writeUInt32LE(b, i * 8 + 4); });
    return { tag, type: 5, count: vals.length, data: d };
  };
  let pos = 8;
  const ifd = (entries) => { // values are written before the IFD that uses them
    for (const e of entries) {
      if (e.data.length > 4) {
        e.at = pos;
        const d = e.data.length % 2 ? Buffer.concat([e.data, Buffer.alloc(1)]) : e.data;
        blocks.push(d); pos += d.length;
      }
    }
    const at = pos;
    const b = Buffer.alloc(2 + entries.length * 12 + 4);
    b.writeUInt16LE(entries.length, 0);
    entries.sort((x, y) => x.tag - y.tag).forEach((e, i) => {
      const o = 2 + i * 12;
      b.writeUInt16LE(e.tag, o); b.writeUInt16LE(e.type, o + 2); b.writeUInt32LE(e.count, o + 4);
      if (e.at) b.writeUInt32LE(e.at, o + 8); else e.data.copy(b, o + 8);
    });
    blocks.push(b); pos += b.length;
    return at;
  };
  const exif = ifd([
    A(0x9003, '2024:05:01 10:20:30'), A(0x9010, '+03:00'), A(0x9011, '+03:00'),
    U(0x927c, crypto.createHash('sha512').update('maker').digest()), A(0xbeef, 'vendor private'),
  ]);
  const gps = ifd([
    A(1, 'N'), R(2, [[32, 1], [5, 1], [0, 1]]), A(3, 'E'), R(4, [[34, 1], [46, 1], [0, 1]]),
  ]);
  const ifd0 = ifd([A(0x010e, 'Grandma at the lake'), A(0x010f, 'Canon'), A(0x0110, 'EOS R5'),
    S(0x0112, 6), L(0x8769, exif), L(0x8825, gps), ...extra]);
  const head = Buffer.from('II*\0\0\0\0\0', 'latin1');
  head.writeUInt32LE(ifd0, 4);
  return Buffer.concat([head, ...blocks]);
}
const exifSeg = (tiff) => seg(0xe1, 'Exif\0\0', tiff);

const LIGHTROOM = `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 7.0">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:lr="http://ns.adobe.com/lightroom/1.0/" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    xmp:Rating="4" crs:Exposure2012="+0.35">
   <!-- edited -->
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">A &amp; B</rdf:li></rdf:Alt></dc:title>
   <dc:subject>
    <rdf:Bag>
     <rdf:li>Beach</rdf:li>
     <rdf:li>Family &amp; friends</rdf:li>
    </rdf:Bag>
   </dc:subject>
   <lr:hierarchicalSubject><rdf:Bag><rdf:li>Places|Beach</rdf:li></rdf:Bag></lr:hierarchicalSubject>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
PADDING<?xpacket end="w"?>`;
const packetWith = (body, pad = 0) => LIGHTROOM
  .replace(/<dc:subject>[\s\S]*<\/dc:subject>/, () => body).replace('PADDING', ' '.repeat(pad));

function iptcSeg(values) {
  const recs = values.map((v) => {
    const b = Buffer.isBuffer(v) ? v : Buffer.from(v);
    return Buffer.concat([Buffer.from([0x1c, 2, 25, b.length >> 8, b.length & 255]), b]);
  });
  const body = Buffer.concat(recs);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return seg(0xed, 'Photoshop 3.0\0', '8BIM\x04\x04\0\0', size, body, Buffer.alloc(body.length % 2));
}
const xpKeywords = (s) => {
  const data = Buffer.from(s + '\0', 'utf16le');
  return { tag: 0x9c9e, type: 1, count: data.length, data };
};

// exifr returns XMP text without decoding XML entities.
const subjects = async (buf) => [].concat((await exifr.parse(buf, { xmp: true, mergeOutput: false })).dc?.subject ?? [])
  .map((s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
const allMeta = (buf) => exifr.parse(buf, {
  tiff: true, exif: true, gps: true, makerNote: true, userComment: true, icc: true, iptc: true, jfif: true,
  mergeOutput: false, sanitize: false, translateKeys: false, translateValues: false, reviveValues: false,
});

/** Splits a JPEG without using the code under test: [non-XMP header bytes, SOS onward]. */
function split(buf) {
  const parts = [];
  let p = 2;
  while (buf[p + 1] !== 0xda) {
    const end = p + 2 + buf.readUInt16BE(p + 2);
    const s = buf.subarray(p, end);
    if (!s.subarray(4).toString('latin1').startsWith(XMP)) parts.push(s);
    p = end;
  }
  return [Buffer.concat(parts), buf.subarray(p)];
}
function assertRestIdentical(a, b) {
  const [ha, ia] = split(a);
  const [hb, ib] = split(b);
  assert.ok(ha.equals(hb), 'all non-XMP segments identical');
  assert.ok(ia.equals(ib), 'image data and everything after it identical');
}
function assertUntouched(p, original) {
  assert.ok(fs.readFileSync(p).equals(original), 'original byte-identical');
  assert.deepStrictEqual(fs.readdirSync(path.dirname(p)), [path.basename(p)], 'no leftovers beside the photo');
  const locks = path.join(LOCK_TMP, 'smart-gallery-locks');
  assert.deepStrictEqual(fs.existsSync(locks) ? fs.readdirSync(locks) : [], [], 'no leftover locks');
}

before(async () => {
  const img = sharp({ create: { width: 64, height: 48, channels: 3, background: '#a63', noise: { type: 'gaussian', mean: 120, sigma: 40 } } });
  plain = await img.clone().withIccProfile('srgb').jpeg({ quality: 90 }).toBuffer();
  progressive = await img.clone().jpeg({ progressive: true }).toBuffer();
});
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('adds keywords and leaves Exif, ICC, IPTC, MakerNote, caption and pixels identical', async () => {
  const original = withSegs(plain, exifSeg(buildExif()), iptcSeg(['lake']));
  const p = save(original);
  const when = new Date('2021-03-04T05:06:07.123Z');
  fs.utimesSync(p, when, when);
  const mtime = Math.floor(fs.statSync(p).mtimeMs);

  const r = writeTagsToJpeg(p, ['beach'], { expectedHash: hashOf(original) });
  const now = fs.readFileSync(p);
  assertRestIdentical(original, now);
  assert.strictEqual(hashOf(now), hashOf(original));
  assert.deepStrictEqual(await allMeta(now), await allMeta(original));
  const m = await exifr.parse(now, { xmp: true });
  assert.strictEqual(m.ImageDescription, 'Grandma at the lake');
  assert.strictEqual(m.OffsetTimeOriginal, '+03:00');
  assert.strictEqual(m.Make, 'Canon');
  assert.ok(Math.abs(m.latitude - 32.0833) < 0.001);
  assert.deepStrictEqual((await subjects(now)).sort(), ['beach', 'lake'], 'older IPTC keyword carried into dc:subject');
  assert.deepStrictEqual({ size: r.file_size, mtime: r.mtime }, { size: now.length, mtime });
  assert.strictEqual(Math.floor(fs.statSync(p).mtimeMs), mtime, 'modified time kept');
  assert.strictEqual((await sharp(now).metadata()).width, 64);
});

test('works on progressive JPEGs and JPEGs with no metadata', async () => {
  for (const original of [plain, progressive]) {
    const p = save(original);
    writeTagsToJpeg(p, ['sea']);
    const now = fs.readFileSync(p);
    assertRestIdentical(original, now);
    assert.deepStrictEqual(await subjects(now), ['sea']);
    assert.ok((await sharp(now).raw().toBuffer()).equals(await sharp(original).raw().toBuffer()));
  }
});

test('damaged Exif stays exactly as it was', async () => {
  const tiffs = [buildExif(), buildExif(), buildExif()];
  tiffs[0].writeUInt32LE(0xfffffff0, 4);                       // IFD0 offset out of range
  const ifd0 = tiffs[1].readUInt32LE(4);
  tiffs[1].writeUInt32LE(0x7fffffff, ifd0 + 2 + 4);            // caption with an absurd length
  tiffs[2].writeUInt16LE(99, ifd0 + 2 + 12 + 2);               // Make with an unknown value type
  for (const t of tiffs) {
    const original = withSegs(plain, exifSeg(t));
    const p = save(original);
    writeTagsToJpeg(p, ['beach']);
    assertRestIdentical(original, fs.readFileSync(p));
    assert.deepStrictEqual(readEmbeddedKeywords(fs.readFileSync(p)), ['beach']);
  }
});

test('merges into another app\'s XMP: its keywords and other properties stay', async () => {
  const original = withSegs(plain, xmpSeg(LIGHTROOM.replace('PADDING', '')));
  const p = save(original);
  const r = writeTagsToJpeg(p, ['beach', 'sunset']);
  const now = fs.readFileSync(p);
  assert.deepStrictEqual(await subjects(now), ['Beach', 'Family & friends', 'sunset'], 'no "beach" duplicate, spelling kept');
  assert.deepStrictEqual(r.keywords, ['Beach', 'Family & friends', 'sunset']);
  const text = now.toString('utf8');
  assert.strictEqual(text.replace('<rdf:li>sunset</rdf:li>', '').includes(LIGHTROOM.split('PADDING')[0]), true,
    'removing our one insertion gives back the original packet text');

  writeTagsToJpeg(p, ['sunset'], { removeTags: ['beach'] });
  assert.deepStrictEqual(await subjects(fs.readFileSync(p)), ['Family & friends', 'sunset']);
  assertRestIdentical(original, fs.readFileSync(p));
});

test('writing the same tags again does not touch the file', () => {
  const p = save(plain);
  writeTagsToJpeg(p, ['beach']);
  const once = fs.readFileSync(p);
  const ino = fs.statSync(p, { bigint: true }).ino;
  assert.strictEqual(writeTagsToJpeg(p, ['beach']).changed, false);
  assert.strictEqual(fs.statSync(p, { bigint: true }).ino, ino);
  assert.ok(fs.readFileSync(p).equals(once));
});

test('handles empty, self-closing and absent keyword containers', async () => {
  const empties = ['<dc:subject/>', '<dc:subject></dc:subject>', '<dc:subject><rdf:Bag/></dc:subject>', ''];
  for (const body of empties) {
    const now = setKeywords(withSegs(plain, xmpSeg(packetWith(body))), { add: ['a', 'b'] }).buffer;
    assert.deepStrictEqual(await subjects(now), ['a', 'b'], body);
    assertOnlyKeywordsDiffer(withSegs(plain, xmpSeg(packetWith(body))), now);
  }
  const bare = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>';
  assert.deepStrictEqual(readEmbeddedKeywords(setKeywords(withSegs(plain, xmpSeg(bare)), { add: ['a'] }).buffer), ['a']);
});

test('escapes XML and keeps Hebrew, accents and emoji', async () => {
  const tags = ['חוף הים', 'zürich', '👨‍👩‍👧 family', 'a<b & "c"', "d'e]]>"];
  const p = save(withSegs(plain, exifSeg(buildExif())));
  writeTagsToJpeg(p, tags);
  assert.deepStrictEqual(readEmbeddedKeywords(fs.readFileSync(p)), tags);
  assert.deepStrictEqual((await subjects(fs.readFileSync(p))).slice(0, 3), tags.slice(0, 3));
  assert.throws(() => writeTagsToJpeg(p, ['a\u0001b']), code('VALIDATION_ERROR'));
  assert.throws(() => writeTagsToJpeg(p, ['\ud800']), code('VALIDATION_ERROR'));
});

test('readEmbeddedKeywords combines XMP, IPTC and Windows keywords and never throws', () => {
  const buf = withSegs(plain, exifSeg(buildExif({ extra: [xpKeywords('Beach; חיפה')] })),
    xmpSeg(LIGHTROOM.replace('PADDING', '')), iptcSeg(['lake', 'beach']));
  assert.deepStrictEqual(readEmbeddedKeywords(buf), ['Beach', 'Family & friends', 'lake', 'חיפה']);
  assert.deepStrictEqual(readEmbeddedKeywords(Buffer.from('not a jpeg')), []);
  assert.deepStrictEqual(readEmbeddedKeywords(Buffer.alloc(0)), []);
  assert.deepStrictEqual(readEmbeddedKeywords(withSegs(plain, xmpSeg('<broken'))), []);
  for (let i = 0; i < buf.length; i += 7) readEmbeddedKeywords(buf.subarray(0, i));
});

test('refuses everything it cannot edit with certainty, leaving the file alone', () => {
  const li = (s) => `<dc:subject><rdf:Bag>${s}</rdf:Bag></dc:subject>`;
  const ext = seg(0xe1, 'http://ns.adobe.com/xmp/extension/\0', 'A'.repeat(32), Buffer.alloc(8), '<dc:subject><rdf:Bag/></dc:subject>');
  const nearlyFull = 65533 - XMP.length - Buffer.byteLength(packetWith('<xmp:Label></xmp:Label>')) - 100;
  const cases = {
    'not a JPEG': Buffer.from('\x89PNG\r\n\x1a\n0000', 'latin1'),
    'empty file': Buffer.alloc(0),
    'cut short': plain.subarray(0, plain.length - 40),
    'segment overruns the file': Buffer.concat([plain.subarray(0, 2), Buffer.from([0xff, 0xe1, 0xff, 0xff]), Buffer.alloc(9)]),
    'segment length below two': withSegs(plain, Buffer.from([0xff, 0xe1, 0, 1])),
    'invalid XML': withSegs(plain, xmpSeg(LIGHTROOM.replace('</dc:title>', ''))),
    'undefined prefix': withSegs(plain, xmpSeg(packetWith('<foo:bar/>'))),
    'DOCTYPE': withSegs(plain, xmpSeg('<!DOCTYPE x [<!ENTITY a "b">]>' + packetWith(''))),
    'unknown entity': withSegs(plain, xmpSeg(packetWith(li('<rdf:li>&nbsp;</rdf:li>')))),
    'UTF-16 XMP': withSegs(plain, seg(0xe1, XMP, Buffer.from(packetWith(''), 'utf16le'))),
    'invalid UTF-8': withSegs(plain, seg(0xe1, XMP, Buffer.from(packetWith('').replace('A &amp; B', '\xff'), 'latin1'))),
    'two XMP packets': withSegs(plain, xmpSeg(packetWith('')), xmpSeg(packetWith(''))),
    'two dc:subject': withSegs(plain, xmpSeg(packetWith(li('') + li('')))),
    'qualified keyword': withSegs(plain, xmpSeg(packetWith(li('<rdf:li rdf:parseType="Resource"><rdf:value>a</rdf:value></rdf:li>')))),
    'keyword as plain text': withSegs(plain, xmpSeg(packetWith('<dc:subject>a</dc:subject>'))),
    'keywords in extended XMP': withSegs(plain, xmpSeg(packetWith('')), ext),
    'signed content credentials': withSegs(plain, seg(0xeb, 'JP\0\x01\0\0\0\x01\0\0\0\x20jumb', 'c2pa')),
    'IPTC in unknown encoding': withSegs(plain, iptcSeg([Buffer.from([0xe7, 0xe9, 0xf4])])),
    'full XMP segment': withSegs(plain, xmpSeg(packetWith(`<xmp:Label>${'x'.repeat(nearlyFull)}</xmp:Label>`))),
    'unknown data after the picture': Buffer.concat([plain, Buffer.from('proprietary block')]),
  };
  for (const [name, buf] of Object.entries(cases)) {
    const p = save(buf);
    const tag = 'k'.repeat(300); // more than the 100 bytes free in the "full" case
    assert.throws(() => writeTagsToJpeg(p, [tag]), code('METADATA_UNSUPPORTED'), name);
    assertUntouched(p, buf);
  }
  const png = save(plain, 'x.png');
  assert.throws(() => writeTagsToJpeg(png, ['a']), code('INVALID_IMAGE_FORMAT'));
  assert.throws(() => writeTagsToJpeg(path.join(TMP, 'none.jpg'), ['a']), code('PATH_NOT_FOUND'));
});

test('MPF / Ultra HDR: edits only inside existing padding, so every offset stays true', () => {
  const mpf = seg(0xe2, 'MPF\0', 'II*\0', crypto.randomBytes(60));
  const gainMap = progressive;
  const tight = Buffer.concat([withSegs(plain, xmpSeg(packetWith('')), mpf), gainMap]);
  const roomy = Buffer.concat([withSegs(plain, xmpSeg(packetWith('', 400)), mpf), gainMap]);
  const none = Buffer.concat([withSegs(plain, mpf), gainMap]);

  for (const buf of [tight, none]) {
    const p = save(buf);
    assert.throws(() => writeTagsToJpeg(p, ['beach']), code('METADATA_UNSUPPORTED'));
    assertUntouched(p, buf);
  }
  const p = save(roomy);
  writeTagsToJpeg(p, ['beach']);
  const now = fs.readFileSync(p);
  assert.strictEqual(now.length, roomy.length);
  assert.strictEqual(now.indexOf('MPF\0'), roomy.indexOf('MPF\0'));
  assert.ok(now.subarray(-gainMap.length).equals(gainMap));
  assertRestIdentical(roomy, now);
  assert.deepStrictEqual(readEmbeddedKeywords(now), ['beach']);
});

test('motion photos and Samsung trailers keep their from-the-end offsets', () => {
  const video = Buffer.concat([Buffer.from('\0\0\0\x18ftypmp42', 'latin1'), crypto.randomBytes(500)]);
  const micro = (len) => packetWith('').replace('xmp:Rating',
    `xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" GCamera:MicroVideoOffset="${len}" xmp:Rating`);
  const container = (len) => packetWith(`<C:Directory xmlns:C="http://ns.google.com/photos/1.0/container/"
    xmlns:Item="http://ns.google.com/photos/1.0/container/item/"><rdf:Seq>
    <rdf:li rdf:parseType="Resource"><C:Item Item:Semantic="Primary" Item:Length="0" Item:Padding="0"/></rdf:li>
    <rdf:li rdf:parseType="Resource"><C:Item Item:Semantic="MotionPhoto" Item:Length="${len}"/></rdf:li></rdf:Seq></C:Directory>`);
  const block = crypto.randomBytes(40);
  const dir = Buffer.alloc(32);
  dir.write('SEFH', 0); dir.writeUInt32LE(1, 8); dir.writeUInt32LE(40, 16); dir.writeUInt32LE(40, 20);
  dir.writeUInt32LE(24, 24); dir.write('SEFT', 28);
  const sef = Buffer.concat([block, dir]);
  const badSef = Buffer.concat([Buffer.from('surprise'), sef]);

  const accepted = [
    [micro(video.length), video], [container(video.length), video], [packetWith(''), sef], [packetWith(''), Buffer.alloc(64)],
  ];
  for (const [xmp, trailer] of accepted) {
    const original = Buffer.concat([withSegs(plain, xmpSeg(xmp)), trailer]);
    const p = save(original);
    writeTagsToJpeg(p, ['beach']);
    const now = fs.readFileSync(p);
    assert.ok(now.length > original.length);
    assert.ok(now.subarray(now.length - trailer.length).equals(trailer));
    assertRestIdentical(original, now);
  }
  for (const [xmp, trailer] of [[micro(video.length - 1), video], [container(9), video], [packetWith(''), badSef]]) {
    const original = Buffer.concat([withSegs(plain, xmpSeg(xmp)), trailer]);
    const p = save(original);
    assert.throws(() => writeTagsToJpeg(p, ['beach']), code('METADATA_UNSUPPORTED'));
    assertUntouched(p, original);
  }
});

test('the verifier itself notices any change outside dc:subject', () => {
  const original = withSegs(plain, exifSeg(buildExif()), xmpSeg(LIGHTROOM.replace('PADDING', '')));
  const good = setKeywords(original, { add: ['new'] }).buffer;
  assertOnlyKeywordsDiffer(original, good);
  const swap = (from, to) => {
    const b = Buffer.from(good);
    const at = b.indexOf(from);
    assert.ok(at > 0);
    b.write(to, at, 'latin1');
    return b;
  };
  const flipped = Buffer.from(good);
  flipped[flipped.length - 20] ^= 1;
  for (const b of [swap('Grandma', 'Grandpa'), swap('Rating="4"', 'Rating="5"'), swap('A &amp; B', 'A &amp; C'),
    swap('Places|Beach', 'Places|Reach'), swap('edited', 'EDITED'), flipped]) {
    assert.throws(() => assertOnlyKeywordsDiffer(original, b), code('METADATA_UNSUPPORTED'));
  }
});

// --- Locks and failures -----------------------------------------------------

const lockFor = (p) => {
  const real = fs.realpathSync(p);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const dir = path.join(LOCK_TMP, 'smart-gallery-locks');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)}.lock`);
};
/** Replace fs functions for the duration of fn. */
function withFs(patches, fn) {
  const saved = {};
  for (const k of Object.keys(patches)) { saved[k] = fs[k]; fs[k] = patches[k](saved[k]); }
  try { return fn(); } finally { Object.assign(fs, saved); }
}
const fail = (c) => { throw Object.assign(new Error(c), { code: c }); };

test('a live lock is a conflict; dead-owner, old and legacy locks are not', () => {
  const p = save(plain);
  const lock = lockFor(p);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  assert.throws(() => writeTagsToJpeg(p, ['a']), code('WRITE_LOCK_FAILED'));
  assert.ok(fs.existsSync(lock), 'someone else\'s lock is left in place');

  const old = new Date(Date.now() - 5 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  assert.strictEqual(writeTagsToJpeg(p, ['a']).changed, true);

  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const orphan = path.join(path.dirname(p), '.sgt-0123456789ab.tmp');
  fs.writeFileSync(orphan, 'half written');
  fs.writeFileSync(lock, JSON.stringify({ pid: deadPid, tmp: path.basename(orphan) }));
  assert.strictEqual(writeTagsToJpeg(p, ['b']).changed, true);
  assert.strictEqual(fs.existsSync(orphan), false, 'the crashed writer\'s temp file is removed');

  fs.writeFileSync(lock, JSON.stringify({ pid: deadPid, tmp: `../${path.basename(path.dirname(p))}/${path.basename(p)}` }));
  assert.strictEqual(writeTagsToJpeg(p, ['c']).changed, true, 'a tampered lock cannot name another file for deletion');

  fs.writeFileSync(`${p}.lock`, ''); // left by older versions of the app
  assert.strictEqual(writeTagsToJpeg(p, ['d']).changed, true);
  assert.strictEqual(fs.existsSync(lock), false);
});

test('a failure at any step leaves the original byte-identical and nothing behind', () => {
  const isTmp = (f) => typeof f === 'string' && path.basename(f).startsWith('.sgt-');
  const steps = {
    'create temp: denied': [{ openSync: (o) => (f, ...a) => (isTmp(f) ? fail('EACCES') : o(f, ...a)) }, 'PERMISSION_DENIED'],
    'write temp: disk full': [{ writeFileSync: (o) => (f, d, ...a) => {
      if (typeof f !== 'number') return o(f, d, ...a);
      o(f, d.subarray(0, 100)); return fail('ENOSPC');
    } }, 'DISK_FULL'],
    'set times': [{ futimesSync: () => () => fail('EPERM') }, 'PERMISSION_DENIED'],
    'fsync': [{ fsyncSync: () => () => fail('ENOSPC') }, 'DISK_FULL'],
    'temp corrupted on disk': [{ readFileSync: (o) => (f, ...a) => {
      const b = o(f, ...a);
      if (isTmp(f)) b[b.length - 9] ^= 1;
      return b;
    } }, 'INVALID_IMAGE_FORMAT'],
    'rename: always busy': [{ renameSync: () => () => fail('EPERM') }, 'BUSY'],
    'rename: vanished': [{ renameSync: () => () => fail('ENOENT') }, 'PATH_NOT_FOUND'],
  };
  for (const [name, [patch, expected]] of Object.entries(steps)) {
    const original = withSegs(plain, exifSeg(buildExif()));
    const p = save(original);
    const started = Date.now();
    withFs(patch, () => assert.throws(() => writeTagsToJpeg(p, ['a']), code(expected), name));
    assert.ok(Date.now() - started < 2000, 'retry stays short');
    assertUntouched(p, original);
  }
});

test('a briefly held file is retried; a file changed meanwhile is not overwritten', () => {
  const p = save(plain);
  let calls = 0;
  withFs({ renameSync: (o) => (...a) => (++calls < 3 ? fail('EBUSY') : o(...a)) }, () => writeTagsToJpeg(p, ['a']));
  assert.strictEqual(calls, 3);
  assert.deepStrictEqual(readEmbeddedKeywords(fs.readFileSync(p)), ['a']);

  const q = save(plain);
  const edited = withSegs(plain, seg(0xfe, 'edited elsewhere'));
  withFs({ renameSync: () => () => { fs.writeFileSync(q, edited); fail('EBUSY'); } },
    () => assert.throws(() => writeTagsToJpeg(q, ['a']), code('WRITE_LOCK_FAILED')));
  assertUntouched(q, edited);

  assert.throws(() => writeTagsToJpeg(q, ['a'], { expectedHash: 'f'.repeat(64) }), code('WRITE_LOCK_FAILED'));
  assertUntouched(q, edited);
});

test('a read-only photo is reported as such and left alone', () => {
  const p = save(plain);
  fs.chmodSync(p, 0o444);
  assert.throws(() => writeTagsToJpeg(p, ['a']), code('PERMISSION_DENIED'));
  assertUntouched(p, plain);
  fs.chmodSync(p, 0o644);
});

// --- Backups ----------------------------------------------------------------

test('backup keeps the first original only, and restoreOriginal brings it back', () => {
  const original = withSegs(plain, exifSeg(buildExif()));
  const p = save(original);
  const when = new Date('2020-01-02T03:04:05.678Z');
  fs.utimesSync(p, when, when);
  const backupDir = path.join(TMP, 'backups');
  const first = writeTagsToJpeg(p, ['a'], { backupDir, backupKey: 7 });
  writeTagsToJpeg(p, ['b'], { backupDir, backupKey: 7 });
  assert.deepStrictEqual(fs.readdirSync(backupDir), [path.basename(first.backupPath)]);
  assert.ok(fs.readFileSync(first.backupPath).equals(original));

  // The key, not the path, ties the backup to the photo.
  const moved = path.join(path.dirname(p), 'moved.jpg');
  fs.renameSync(p, moved);
  assert.throws(() => restoreOriginal(moved, { backupDir }), code('PATH_NOT_FOUND'));
  const r = restoreOriginal(moved, { backupDir, backupKey: 7 });
  assert.ok(fs.readFileSync(moved).equals(original));
  assert.strictEqual(r.file_size, original.length);
  assert.strictEqual(Math.floor(fs.statSync(moved).mtimeMs), when.getTime());
  assert.ok(fs.existsSync(first.backupPath), 'backup kept');
});

test('restore does not silently discard edits made by other programs', () => {
  const p = save(plain);
  const backupDir = path.join(TMP, 'backups2');
  writeTagsToJpeg(p, ['a'], { backupDir });
  const captioned = withSegs(fs.readFileSync(p), seg(0xfe, 'a caption'));
  fs.writeFileSync(p, captioned);
  assert.throws(() => restoreOriginal(p, { backupDir }), code('VALIDATION_ERROR'));
  assertUntouched(p, captioned);
  restoreOriginal(p, { backupDir, discardOtherChanges: true });
  assert.ok(fs.readFileSync(p).equals(plain));
});

test('a failed write leaves no backup; a damaged backup is never overwritten', () => {
  const p = save(plain);
  const backupDir = path.join(TMP, 'backups3');
  const target = (f) => path.basename(f) === path.basename(p);
  withFs({ renameSync: (o) => (a, b) => (target(b) ? fail('EIO') : o(a, b)) },
    () => assert.throws(() => writeTagsToJpeg(p, ['a'], { backupDir })));
  assertUntouched(p, plain);
  assert.deepStrictEqual(fs.readdirSync(backupDir), []);

  const { backupPath } = writeTagsToJpeg(p, ['a'], { backupDir });
  const tagged = fs.readFileSync(p);
  fs.writeFileSync(backupPath, 'damaged');
  assert.throws(() => writeTagsToJpeg(p, ['b'], { backupDir }), code('VALIDATION_ERROR'));
  assert.throws(() => restoreOriginal(p, { backupDir }), code('VALIDATION_ERROR'));
  assertUntouched(p, tagged);
  assert.strictEqual(fs.readFileSync(backupPath, 'utf8'), 'damaged');
});
