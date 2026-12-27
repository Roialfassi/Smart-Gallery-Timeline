'use strict';

/**
 * Keyword editing inside a JPEG, byte-exact everywhere else.
 *
 * Only dc:subject in the standard XMP packet is written. The packet is edited as
 * text at exact offsets, never re-serialised, and every other segment is copied
 * verbatim. Anything that cannot be edited with certainty is refused with
 * METADATA_UNSUPPORTED.
 *
 * Keywords already in the file are kept: tags are merged in, and a keyword only
 * leaves the file when the caller names it in `remove`. If the file has no
 * dc:subject yet but has older IPTC or Windows keywords, those are copied into
 * dc:subject too, because readers that prefer XMP would otherwise stop showing them.
 *
 * Position-dependent data: MPF (Ultra HDR, burst and preview images) stores the
 * primary image's length, and unrecognised data after the image may be located by
 * absolute offset. Such files are only edited when the new packet fits in the old
 * packet's padding, so that no byte moves. Motion-photo video and Samsung trailers
 * are located from the end of the file, so they allow growth once verified.
 */

const XMP_HEADER = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
const XMP_HEADER_BARE = XMP_HEADER.subarray(0, -1);
const EXT_HEADER = Buffer.from('http://ns.adobe.com/xmp/extension/\0', 'latin1');
const EXIF_HEADER = Buffer.from('Exif\0\0', 'latin1');
const PS_HEADER = Buffer.from('Photoshop 3.0\0', 'latin1');
const MAX_PAYLOAD = 65533; // 16-bit length field, which counts its own two bytes
const NEW_PADDING = 2048;  // lets later edits happen in place
const MAX_DEPTH = 200;

const NS = {
  x: 'adobe:ns:meta/',
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  dc: 'http://purl.org/dc/elements/1.1/',
  xml: 'http://www.w3.org/XML/1998/namespace',
  camera: 'http://ns.google.com/photos/1.0/camera/',
  item: 'http://ns.google.com/photos/1.0/container/item/',
};

function unsupported(reason) {
  const e = new Error(`This photo's embedded information can't be updated safely: ${reason}.`);
  e.errorCode = 'METADATA_UNSUPPORTED';
  e.details = { reason };
  return e;
}

/** Identity used to compare keywords: "Beach" in a file is the app's "beach". */
function keywordKey(s) {
  return s.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase().normalize('NFC');
}

function uniqueKeywords(list) {
  const seen = new Set();
  return list.filter((k) => {
    const key = keywordKey(k);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// --- JPEG structure ---------------------------------------------------------

const startsWith = (buf, prefix) => buf.length >= prefix.length && buf.subarray(0, prefix.length).equals(prefix);

/** Segments from SOI up to (not including) the first SOS. */
function parseHeader(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw unsupported('it is not a JPEG file');
  const segments = [];
  let pos = 2;
  let hasFrame = false;
  for (;;) {
    const start = pos;
    if (buf[pos] !== 0xff) throw unsupported('the JPEG structure is damaged');
    while (buf[pos] === 0xff) pos++;
    const marker = buf[pos++];
    if (marker === undefined || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd9)) {
      throw unsupported('the JPEG structure is damaged');
    }
    if (pos + 2 > buf.length) throw unsupported('the JPEG file is cut short');
    const len = buf.readUInt16BE(pos);
    const end = pos + len;
    if (len < 2 || end > buf.length) throw unsupported('the JPEG structure is damaged');
    if (marker === 0xda) {
      if (!hasFrame) throw unsupported('the JPEG structure is damaged');
      return { segments, scanStart: start };
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) hasFrame = true;
    segments.push({ marker, start, end, data: buf.subarray(pos + 2, end) });
    pos = end;
  }
}

/** Offset just past the primary image's EOI. */
function findImageEnd(buf, scanStart) {
  let pos = scanStart;
  for (;;) {
    pos = buf.indexOf(0xff, pos);
    if (pos < 0 || pos + 1 >= buf.length) throw unsupported('the JPEG file is cut short');
    const marker = buf[pos + 1];
    if (marker === 0xff) { pos++; continue; }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; }
    if (marker === 0xd9) return pos + 2;
    if (marker < 0xc0 || marker === 0xd8 || pos + 4 > buf.length) throw unsupported('the JPEG image data is damaged');
    const len = buf.readUInt16BE(pos + 2);
    if (len < 2) throw unsupported('the JPEG image data is damaged');
    pos += 2 + len;
  }
}

const isXmp = (s) => s.marker === 0xe1 && startsWith(s.data, XMP_HEADER);

// --- Minimal strict XML parser that keeps source offsets --------------------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXml(raw) {
  return raw.replace(/&([^;&]*);?/g, (whole, name) => {
    if (whole.endsWith(';')) {
      if (Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
      const m = /^#(?:x([0-9a-f]{1,6})|(\d{1,7}))$/i.exec(name);
      const cp = m && (m[1] ? parseInt(m[1], 16) : Number(m[2]));
      if (cp && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) return String.fromCodePoint(cp);
    }
    throw unsupported('its XMP data is not valid XML');
  });
}

function escapeXml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function parseXml(text) {
  const bad = () => unsupported('its XMP data is not valid XML');
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(text.replace(/\0+$/, ''))) throw bad();

  const resolve = (node, prefix) => {
    if (prefix === 'xml') return NS.xml;
    for (let n = node; n; n = n.parent) if (n.xmlns.has(prefix)) return n.xmlns.get(prefix);
    if (prefix === '') return '';
    throw bad();
  };
  const splitName = (name) => {
    const parts = name.split(':');
    if (parts.length > 2 || parts.some((p) => !p)) throw bad();
    return parts.length === 2 ? parts : ['', parts[0]];
  };

  let root = null;
  let cur = null;
  let depth = 0;
  let pos = 0;
  while (pos < text.length) {
    let lt = text.indexOf('<', pos);
    if (lt < 0) lt = text.length;
    if (lt > pos) {
      const raw = text.slice(pos, lt);
      if (cur) cur.children.push({ text: decodeXml(raw) });
      else if (/[^\s\0\ufeff]/.test(raw)) throw bad();
    }
    if (lt === text.length) break;

    const until = (open, close) => {
      const e = text.indexOf(close, lt + open.length);
      if (e < 0) throw bad();
      pos = e + close.length;
      return text.slice(lt, pos);
    };
    if (text.startsWith('<?', lt)) {
      const raw = until('<?', '?>');
      if (cur) cur.children.push({ other: raw });
    } else if (text.startsWith('<!--', lt)) {
      const raw = until('<!--', '-->');
      if (cur) cur.children.push({ other: raw });
    } else if (text.startsWith('<![CDATA[', lt)) {
      if (!cur) throw bad();
      cur.children.push({ text: until('<![CDATA[', ']]>').slice(9, -3) });
    } else if (text.startsWith('</', lt)) {
      const m = /<\/([^\s<>/]+)\s*>/y;
      m.lastIndex = lt;
      const hit = m.exec(text);
      if (!hit || !cur || cur.name !== hit[1]) throw bad();
      pos = m.lastIndex;
      cur.closeStart = lt;
      cur.end = pos;
      cur = cur.parent;
      depth--;
    } else {
      const open = /<([^\s<>/=!?"'&]+)((?:\s+[^\s<>/=!?"'&]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
      open.lastIndex = lt;
      const hit = open.exec(text);
      if (!hit || (!cur && root) || ++depth > MAX_DEPTH) throw bad();
      pos = open.lastIndex;
      const node = {
        name: hit[1], parent: cur, children: [], attrs: [], xmlns: new Map(),
        start: lt, openEnd: pos, selfClosing: !!hit[3], closeStart: pos, end: pos,
      };
      const rawAttrs = [];
      for (const a of hit[2].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const value = decodeXml(a[2] !== undefined ? a[2] : a[3]);
        if (rawAttrs.some((r) => r.name === a[1])) throw bad();
        rawAttrs.push({ name: a[1], value });
        if (a[1] === 'xmlns') node.xmlns.set('', value);
        else if (a[1].startsWith('xmlns:')) node.xmlns.set(a[1].slice(6), value);
      }
      const [prefix, local] = splitName(node.name);
      node.prefix = prefix;
      node.local = local;
      node.ns = resolve(node, prefix);
      for (const { name, value } of rawAttrs) {
        if (name === 'xmlns' || name.startsWith('xmlns:')) continue;
        const [p, l] = splitName(name);
        node.attrs.push({ ns: p ? resolve(node, p) : '', local: l, value });
      }
      if (cur) cur.children.push(node); else root = node;
      if (node.selfClosing) depth--; else cur = node;
    }
  }
  if (cur || !root) throw bad();
  return root;
}

const is = (n, ns, local) => n.ns === ns && n.local === local;
const elements = (n) => n.children.filter((c) => c.name !== undefined);
const textOf = (n) => n.children.map((c) => c.text || '').join('');

function* walk(node) {
  yield node;
  for (const c of elements(node)) yield* walk(c);
}

// --- XMP packet -------------------------------------------------------------

function parsePacket(bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (_) {
    throw unsupported('its XMP data uses an unusual text encoding');
  }
  if (/^\ufeff?\s*<\?xml[^>]*encoding\s*=\s*["'](?!utf-8["'])/i.test(text)) {
    throw unsupported('its XMP data uses an unusual text encoding');
  }
  const root = parseXml(text);
  const rdf = is(root, NS.rdf, 'RDF') ? root : elements(root).find((n) => is(n, NS.rdf, 'RDF'));
  const count = [...walk(root)].filter((n) => is(n, NS.rdf, 'RDF')).length;
  if (!rdf || count !== 1 || !rdf.prefix || (rdf !== root && !is(root, NS.x, 'xmpmeta'))) {
    throw unsupported('its XMP data has an unusual layout');
  }
  const descriptions = elements(rdf);
  if (descriptions.some((d) => !is(d, NS.rdf, 'Description'))) {
    throw unsupported('its XMP data has an unusual layout');
  }
  return { text, root, rdf, descriptions, ...readSubject(descriptions) };
}

function readSubject(descriptions) {
  const odd = () => unsupported('its existing keywords are stored in an unusual form');
  if (descriptions.some((d) => d.attrs.some((a) => is(a, NS.dc, 'subject')))) throw odd();
  const subjects = descriptions.flatMap((d) => elements(d).filter((n) => is(n, NS.dc, 'subject')));
  if (subjects.length > 1) throw odd();
  const subject = subjects[0];
  if (!subject) return { subject: null, list: null, items: [] };

  const inner = elements(subject);
  if (subject.attrs.length || inner.length > 1 || textOf(subject).trim()) throw odd();
  if (!inner.length) return { subject, list: null, items: [] };
  const list = inner[0];
  if (list.ns !== NS.rdf || !['Bag', 'Seq', 'Alt'].includes(list.local) || !list.prefix
    || list.attrs.length || textOf(list).trim()) throw odd();
  const items = elements(list).map((li) => {
    if (!is(li, NS.rdf, 'li') || elements(li).length || li.attrs.some((a) => a.ns !== NS.xml)) throw odd();
    return { node: li, value: textOf(li).replace(/\s+/gu, ' ').trim() };
  });
  return { subject, list, items };
}

/** Everything in the packet except dc:subject, for before/after comparison. */
function fingerprint(packet) {
  const canon = (n) => {
    if (n.text !== undefined) return n.text.trim() ? JSON.stringify(n.text) : '';
    if (n.other !== undefined) return n.other;
    if (n === packet.subject) return '';
    const attrs = n.attrs.map((a) => `{${a.ns}}${a.local}=${JSON.stringify(a.value)}`).sort();
    const kids = n.children.map(canon).join('');
    // A Description left with nothing but rdf:about is the shell we add around dc:subject.
    if (packet.descriptions.includes(n) && !kids && !n.attrs.some((a) => a.local !== 'about')) return '';
    return `<{${n.ns}}${n.local} ${attrs.join(' ')}>${kids}</>`;
  };
  return JSON.stringify([
    packet.text.slice(0, packet.root.start),
    canon(packet.root),
    packet.text.slice(packet.root.end).trim(),
  ]);
}

function emptyPacketText() {
  return '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n'
    + `<x:xmpmeta xmlns:x="${NS.x}">\n <rdf:RDF xmlns:rdf="${NS.rdf}">\n </rdf:RDF>\n</x:xmpmeta>`
    + `\n${' '.repeat(NEW_PADDING)}\n<?xpacket end="w"?>`;
}

/** Splice keyword changes into the packet text. Offsets outside dc:subject are untouched. */
function spliceKeywords(packet, add, removeKeys) {
  const { text, rdf, descriptions, subject, list, items } = packet;
  const edits = [];
  const insertInside = (node, content) => {
    if (node.selfClosing) {
      edits.push([node.start, node.end, `${text.slice(node.start, node.end).replace(/\s*\/>$/, '')}>${content}</${node.name}>`]);
    } else {
      edits.push([node.closeStart, node.closeStart, content]);
    }
  };
  const lis = (prefix) => add.map((k) => `<${prefix}:li>${escapeXml(k)}</${prefix}:li>`).join('');

  for (const { node, value } of items) {
    if (removeKeys.has(keywordKey(value))) edits.push([node.start, node.end, '']);
  }
  if (add.length) {
    const r = rdf.prefix;
    if (list) insertInside(list, lis(list.prefix));
    else if (subject) insertInside(subject, `<${r}:Bag>${lis(r)}</${r}:Bag>`);
    else {
      const about = descriptions.flatMap((d) => d.attrs)
        .find((a) => a.local === 'about' && (a.ns === NS.rdf || a.ns === ''));
      insertInside(rdf, ` <${r}:Description ${r}:about="${escapeXml(about ? about.value : '')}" xmlns:dc="${NS.dc}">`
        + `<dc:subject><${r}:Bag>${lis(r)}</${r}:Bag></dc:subject></${r}:Description>\n`);
    }
  }
  let out = text;
  for (const [start, end, content] of edits.sort((a, b) => b[0] - a[0] || b[1] - a[1])) {
    out = out.slice(0, start) + content + out.slice(end);
  }
  return out;
}

/** Grow or shrink the whitespace after the XML so the packet hits `target` bytes, if it can. */
function fitPadding(text, target) {
  const diff = target - Buffer.byteLength(text);
  const at = parseXml(text).end;
  if (diff >= 0) return text.slice(0, at) + ' '.repeat(diff) + text.slice(at);
  const pad = /^[ \t\r\n]*/.exec(text.slice(at))[0].length;
  return pad >= -diff ? text.slice(0, at) + text.slice(at - diff) : null;
}

// --- Position-dependent data ------------------------------------------------

/** Samsung's trailer: blocks located backwards from a directory at the very end. */
function isWholeSamsungTrailer(t) {
  if (t.length < 20 || t.toString('latin1', t.length - 4) !== 'SEFT') return false;
  const dirLen = t.readUInt32LE(t.length - 8);
  const dir = t.length - 8 - dirLen;
  if (dirLen < 12 || dir < 0 || t.toString('latin1', dir, dir + 4) !== 'SEFH') return false;
  const count = t.readUInt32LE(dir + 8);
  if (dirLen !== 12 + 12 * count) return false;
  const blocks = [];
  for (let i = 0; i < count; i++) {
    const e = dir + 12 + 12 * i;
    blocks.push({ start: dir - t.readUInt32LE(e + 4), size: t.readUInt32LE(e + 8) });
  }
  blocks.sort((a, b) => a.start - b.start);
  let pos = 0;
  for (const b of blocks) {
    if (b.start !== pos) return false;
    pos += b.size;
  }
  return pos === dir;
}

/** Google motion photo / container items, whose sizes are counted from the file's end. */
function isDeclaredByXmp(trailer, packet) {
  if (!packet) return false;
  let video = 0;
  let items = 0;
  for (const n of walk(packet.root)) {
    const attr = (ns, local) => (n.attrs.find((a) => is(a, ns, local)) || {}).value;
    if (is(n, NS.camera, 'MicroVideoOffset')) video = Number(textOf(n));
    video = Number(attr(NS.camera, 'MicroVideoOffset')) || video;
    const child = (local) => {
      const c = elements(n).find((x) => is(x, NS.item, local));
      return attr(NS.item, local) || (c && textOf(c));
    };
    const semantic = child('Semantic');
    if (semantic) items += (semantic === 'Primary' ? 0 : Number(child('Length')) || 0) + (Number(child('Padding')) || 0);
  }
  if (video === trailer.length) return trailer.toString('latin1', 4, 8) === 'ftyp';
  return items === trailer.length;
}

/** Null when bytes may move, otherwise the reason they may not. */
function whyFixed(segments, trailer, packet) {
  if (segments.some((s) => s.marker === 0xe2 && s.data.toString('latin1', 0, 4) === 'MPF\0')) {
    return 'it contains extra images (such as HDR data) that depend on exact positions';
  }
  if (trailer.every((b) => b === 0) || isWholeSamsungTrailer(trailer) || isDeclaredByXmp(trailer, packet)) return null;
  return 'it has unrecognised data after the picture that may depend on exact positions';
}

// --- Older keyword fields (read only) ---------------------------------------

function readIptcKeywords(segments) {
  const data = Buffer.concat(segments
    .filter((s) => s.marker === 0xed && startsWith(s.data, PS_HEADER))
    .map((s) => s.data.subarray(PS_HEADER.length)));
  const raw = [];
  let pos = 0;
  while (pos + 12 <= data.length && data.toString('latin1', pos, pos + 4) === '8BIM') {
    const id = data.readUInt16BE(pos + 4);
    const nameLen = data[pos + 6] + 1;
    const sizeAt = pos + 6 + nameLen + (nameLen % 2);
    if (sizeAt + 4 > data.length) break;
    const size = data.readUInt32BE(sizeAt);
    const body = data.subarray(sizeAt + 4, sizeAt + 4 + size);
    if (id === 0x0404) {
      for (let p = 0; p + 5 <= body.length && body[p] === 0x1c;) {
        const len = body.readUInt16BE(p + 3);
        if (len & 0x8000) break;
        const value = body.subarray(p + 5, p + 5 + len);
        if (body[p + 1] === 2 && body[p + 2] === 25) raw.push(value);
        p += 5 + len;
      }
    }
    pos = sizeAt + 4 + size + (size % 2);
  }
  let undecodable = false;
  const keywords = [];
  for (const value of raw) {
    try { keywords.push(new TextDecoder('utf-8', { fatal: true }).decode(value).replace(/\0+$/, '').trim()); }
    catch (_) { undecodable = true; }
  }
  return { keywords: keywords.filter(Boolean), undecodable };
}

/** XPKeywords from IFD0. Damaged Exif simply yields nothing. */
function readWindowsKeywords(segments) {
  const seg = segments.find((s) => s.marker === 0xe1 && startsWith(s.data, EXIF_HEADER));
  if (!seg) return [];
  const t = seg.data.subarray(EXIF_HEADER.length);
  try {
    const le = t.toString('latin1', 0, 2) === 'II';
    const u16 = (o) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
    const u32 = (o) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
    const ifd = u32(4);
    for (let i = 0; i < u16(ifd); i++) {
      const e = ifd + 2 + i * 12;
      if (u16(e) !== 0x9c9e) continue;
      const len = u32(e + 4);
      const at = len <= 4 ? e + 8 : u32(e + 8);
      if (u16(e + 2) !== 1 || at + len > t.length) return [];
      return t.toString('utf16le', at, at + len).replace(/\0/g, '').split(';').map((k) => k.trim()).filter(Boolean);
    }
  } catch (_) { /* offsets outside the segment */ }
  return [];
}

// --- Public API -------------------------------------------------------------

/**
 * Keywords embedded in a JPEG: XMP dc:subject, IPTC keywords and Windows
 * XPKeywords combined, original spelling, no duplicates. Never throws;
 * unreadable sources and non-JPEG data contribute nothing.
 * @param {Buffer} buffer
 * @returns {string[]}
 */
function readEmbeddedKeywords(buffer) {
  let segments;
  try { ({ segments } = parseHeader(buffer)); } catch (_) { return []; }
  const xmp = segments.filter(isXmp).flatMap((s) => {
    try { return parsePacket(s.data.subarray(XMP_HEADER.length)).items.map((i) => i.value); } catch (_) { return []; }
  });
  return uniqueKeywords([...xmp, ...readIptcKeywords(segments).keywords, ...readWindowsKeywords(segments)])
    .filter((k) => k.isWellFormed());
}

function analyse(buf) {
  const { segments, scanStart } = parseHeader(buf);
  const trailer = buf.subarray(findImageEnd(buf, scanStart));
  const found = segments.filter(isXmp);
  if (found.length > 1
    || segments.some((s) => s.marker === 0xe1 && startsWith(s.data, XMP_HEADER_BARE) && !isXmp(s))) {
    throw unsupported('its XMP data has an unusual layout');
  }
  const segment = found[0] || null;
  const packet = segment ? parsePacket(segment.data.subarray(XMP_HEADER.length)) : null;
  return { segments, scanStart, trailer, segment, packet };
}

/**
 * Merge keywords into a JPEG held in memory.
 * @param {Buffer} buf
 * @param {{add?:string[], remove?:string[]}} change
 * @returns {{buffer:Buffer, changed:boolean, keywords:string[]}} dc:subject afterwards
 */
function setKeywords(buf, { add = [], remove = [] } = {}) {
  const { segments, trailer, segment, packet } = analyse(buf);

  // Signed content credentials (C2PA) cover the whole file; any edit voids them.
  if (segments.some((s) => s.marker === 0xeb && s.data.includes('jumb'))) {
    throw unsupported('it carries signed content credentials that any edit would invalidate');
  }
  // Extended XMP is split into chunks (GUID, total length, offset, data).
  const extended = segments.filter((s) => s.marker === 0xe1 && startsWith(s.data, EXT_HEADER));
  if (extended.length) {
    const at = EXT_HEADER.length + 36;
    if (extended.some((s) => s.data.length < at + 4)) throw unsupported('its extended XMP data is damaged');
    const joined = Buffer.concat(extended
      .sort((a, b) => a.data.readUInt32BE(at) - b.data.readUInt32BE(at))
      .map((s) => s.data.subarray(at + 4))).toString('latin1');
    if (/:subject[\s=/>]/.test(joined)) throw unsupported('its existing keywords are stored in an unusual form');
  }

  let wanted = add;
  if (!packet || !packet.subject) {
    const iptc = readIptcKeywords(segments);
    if (iptc.undecodable) throw unsupported('its existing keywords use an unknown text encoding');
    wanted = [...add, ...iptc.keywords, ...readWindowsKeywords(segments)];
  }
  if (wanted.some((k) => !k.isWellFormed() || /[\x00-\x1f\x7f-\x9f\ufffe\uffff]/.test(k))) {
    throw unsupported('a keyword contains characters that cannot be stored');
  }
  const addKeys = new Set(add.map(keywordKey));
  const removeKeys = new Set(remove.map(keywordKey).filter((k) => !addKeys.has(k)));
  const present = packet ? packet.items.map((i) => i.value) : [];
  const presentKeys = new Set(present.map(keywordKey));
  const missing = uniqueKeywords(wanted).filter((k) => !presentKeys.has(keywordKey(k)) && !removeKeys.has(keywordKey(k)));
  const keywords = [...present.filter((k) => !removeKeys.has(keywordKey(k))), ...missing];
  if (!missing.length && keywords.length === present.length) return { buffer: buf, changed: false, keywords };

  const fixed = whyFixed(segments, trailer, packet);
  const base = packet || parsePacket(Buffer.from(emptyPacketText()));
  const spliced = spliceKeywords(base, missing, removeKeys);
  // Same size when padding allows; otherwise grow, using padding only to stay under the limit.
  let text = packet ? fitPadding(spliced, Buffer.byteLength(packet.text)) : null;
  if (text === null) {
    if (fixed) throw unsupported(fixed);
    const limit = MAX_PAYLOAD - XMP_HEADER.length;
    text = Buffer.byteLength(spliced) <= limit ? spliced : fitPadding(spliced, limit);
    if (text === null) throw unsupported('its XMP data has no room for more keywords');
  }

  const payload = Buffer.concat([XMP_HEADER, Buffer.from(text)]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  let from;
  let to;
  if (segment) {
    // Keep the original marker and any fill bytes before it.
    from = segment.end - segment.data.length - 2;
    to = segment.end;
  } else {
    const exif = segments.filter((s) => s.marker === 0xe1 && startsWith(s.data, EXIF_HEADER)).pop();
    const firstOther = segments.find((s) => s.marker !== 0xe0);
    from = to = exif ? exif.end : firstOther.start;
  }
  const buffer = Buffer.concat([buf.subarray(0, from), segment ? head.subarray(2) : head, payload, buf.subarray(to)]);
  return { buffer, changed: true, keywords };
}

/**
 * Independently check that two JPEGs differ in dc:subject and nothing else:
 * all other segments, the image data, anything after it, and all other XMP.
 * Throws METADATA_UNSUPPORTED on any difference.
 */
function assertOnlyKeywordsDiffer(before, after) {
  const a = analyse(before);
  const b = analyse(after);
  const others = (buf, x) => x.segments.filter((s) => s !== x.segment).map((s) => buf.subarray(s.start, s.end));
  const sa = others(before, a);
  const sb = others(after, b);
  const bare = (x) => fingerprint(x.packet || parsePacket(Buffer.from(emptyPacketText())));
  const same = sa.length === sb.length && sa.every((s, i) => s.equals(sb[i]))
    && before.subarray(a.scanStart).equals(after.subarray(b.scanStart))
    && bare(a) === bare(b)
    && (before.length === after.length || !whyFixed(a.segments, a.trailer, a.packet));
  if (!same) throw unsupported('something other than keywords would have changed');
}

module.exports = { setKeywords, readEmbeddedKeywords, assertOnlyKeywordsDiffer, keywordKey };
