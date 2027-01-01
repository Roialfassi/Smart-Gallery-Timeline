'use strict';

const fs = require('fs');

/**
 * Turns words into the numbers CLIP models read: byte-pair encoding as published with CLIP.
 * The vocabulary follows from the list of merges, so that one file is all it needs.
 */

const WORD = /'s|'t|'re|'ve|'m|'ll|'d|\p{L}+|\p{N}|[^\s\p{L}\p{N}]+/giu;
const LONGEST = 77;

/** Every byte as a character that can be seen, the order CLIP's vocabulary starts with. */
function byteCharacters() {
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  const bytes = [...range(33, 126), ...range(161, 172), ...range(174, 255)];
  const map = new Map(bytes.map((b) => [b, String.fromCharCode(b)]));
  let extra = 0;
  for (let b = 0; b < 256; b++) if (!map.has(b)) map.set(b, String.fromCharCode(256 + extra++));
  return map;
}

function createTokenizer(mergesFile) {
  const merges = fs.readFileSync(mergesFile, 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#version')).slice(0, 48894);
  const byte = byteCharacters();
  const rank = new Map(merges.map((m, i) => [m, i]));
  const ids = new Map();
  for (const c of byte.values()) ids.set(c, ids.size);
  for (const c of byte.values()) ids.set(`${c}</w>`, ids.size);
  for (const m of merges) ids.set(m.replace(' ', ''), 512 + rank.get(m));
  const start = 512 + merges.length;
  const end = start + 1;

  const split = (word) => {
    let parts = [...Buffer.from(word, 'utf8')].map((b) => byte.get(b));
    parts[parts.length - 1] += '</w>';
    while (parts.length > 1) {
      let best = -1;
      let lowest = Infinity;
      for (let i = 0; i < parts.length - 1; i++) {
        const r = rank.get(`${parts[i]} ${parts[i + 1]}`);
        if (r !== undefined && r < lowest) { lowest = r; best = i; }
      }
      if (best < 0) break;
      const pair = [parts[best], parts[best + 1]];
      const next = [];
      for (let i = 0; i < parts.length; i++) {
        if (parts[i] === pair[0] && parts[i + 1] === pair[1]) { next.push(pair[0] + pair[1]); i++; } else next.push(parts[i]);
      }
      parts = next;
    }
    return parts.map((p) => ids.get(p));
  };
  /** Ids with their start and end marks, cut to what the model can read. */
  return (text) => {
    const words = String(text).normalize('NFC').toLowerCase().match(WORD) || [];
    return [start, ...words.flatMap(split).slice(0, LONGEST - 2), end];
  };
}

module.exports = { createTokenizer };
