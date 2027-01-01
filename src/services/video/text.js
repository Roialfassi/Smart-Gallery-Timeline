'use strict';

const sharp = require('sharp');
const { cleanText } = require('./options');

/** Text for the video: measured with the same font engine that draws it, so it fits. */

const FONT = 'Segoe UI, Arial, DejaVu Sans, sans-serif';

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const widths = new Map();
/** Width of `text` as a multiple of its font size. */
async function measure(text, bold, font = FONT) {
  const key = `${bold ? 'b' : 'n'}${font}|${text}`;
  if (widths.has(key)) return widths.get(key);
  let w;
  try {
    const { info } = await sharp({ text: { text: esc(text), font: `${font} ${bold ? 'bold ' : ''}100`, dpi: 72, wrap: 'none' } })
      .raw().toBuffer({ resolveWithObject: true });
    w = info.width / 100 + 0.04;
  } catch (_) {
    w = Array.from(text).length * 0.7; // nothing to draw, or no font: assume wide letters
  }
  if (widths.size > 2000) widths.clear();
  widths.set(key, w);
  return w;
}

/**
 * Largest size (down to `minSize`) at which `text` fits `maxWidth` in at most
 * `maxLines`; past that it ends with an ellipsis.
 * @returns {Promise<{size:number, lines:string[]}>}
 */
async function fitText(text, { maxWidth, size, minSize = size * 0.6, maxLines = 1, bold = false, font = FONT, spacing = 0 }, using = measure) {
  const measurer = async (t, b) => await using(t, b, font) + spacing * Array.from(t).length;
  const clean = cleanText(text);
  if (!clean) return { size, lines: [] };
  const words = clean.split(' ');
  const wrap = async (sz, breakWords) => {
    const room = maxWidth / sz;
    const lines = [];
    let current = '';
    for (const word of words) {
      const joined = current ? `${current} ${word}` : word;
      if (await measurer(joined, bold) <= room) { current = joined; continue; }
      if (current) lines.push(current);
      current = word;
      if (await measurer(word, bold) <= room) continue;
      if (!breakWords) return null;
      let piece = '';
      for (const ch of Array.from(word)) {
        if (piece && await measurer(piece + ch, bold) > room) { lines.push(piece); piece = ''; }
        piece += ch;
        if (lines.length > maxLines) return lines;
      }
      current = piece;
    }
    if (current) lines.push(current);
    return lines;
  };
  for (let sz = size; sz > minSize; sz *= 0.93) {
    const lines = await wrap(sz, false);
    if (lines && lines.length <= maxLines) return { size: sz, lines };
  }
  const lines = await wrap(minSize, true);
  if (lines.length > maxLines) {
    let last = Array.from(lines[maxLines - 1]);
    while (last.length > 1 && await measurer(last.join('') + '…', bold) > maxWidth / minSize) last.pop();
    lines.length = maxLines;
    lines[maxLines - 1] = last.join('').trimEnd() + '…';
  }
  return { size: minSize, lines };
}

const firstStrong = /[A-Za-z\u00c0-\u024f\u0370-\u058f\u0590-\u08ff]/;
function isRtl(s) {
  const m = firstStrong.exec(s);
  return !!m && /[\u0590-\u08ff]/.test(m[0]);
}

/** SVG for fitted lines; `y` is the top of the block. Returns {svg, height}. */
function textBlock(fit, { x, y, color, bold = false, anchor = 'start', lineHeight = 1.25, font = FONT, spacing = 0 }) {
  const step = fit.size * lineHeight;
  const svg = fit.lines.map((l, i) => {
    const rtl = isRtl(l);
    // In right-to-left text "start" is the right edge, so swap to stay left-aligned.
    const a = anchor === 'start' && rtl ? 'end' : anchor;
    return `<text x="${x.toFixed(1)}" y="${(y + step * i + fit.size).toFixed(1)}" direction="${rtl ? 'rtl' : 'ltr'}" ` +
      `text-anchor="${a}" font-family="${font}"${spacing ? ` letter-spacing="${(fit.size * spacing).toFixed(2)}"` : ''} font-size="${fit.size.toFixed(2)}"${bold ? ' font-weight="bold"' : ''} fill="${color}">${esc(l)}</text>`;
  }).join('');
  return { svg, height: step * fit.lines.length };
}

module.exports = { esc, fitText, textBlock, isRtl, measure };
