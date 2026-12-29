'use strict';

// Drawn "photographs": each scene has its own composition, colours and texture, and can
// be seen from slightly different places, blurred, darkened, resized or saved again.
const sharp = require('sharp');

function random(seed) {
  let x = (seed * 2654435761) % 4294967296 || 1;
  return () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296; };
}

/** @returns {Promise<Buffer>} a JPEG of scene `scene`; `shift` moves the camera a little */
async function scene(n, { shift = 0, width = 1200, height = 800, blur = 0, gain = 1, lift = 0, quality = 90, noise = shift } = {}) {
  const r = random(n + 1);
  const hue = Math.floor(r() * 360);
  const shapes = [];
  for (let i = 0; i < 26; i++) {
    const x = r() * 1200 + shift * 14;
    const y = r() * 800 + shift * 6;
    const s = 40 + r() * 190;
    const fill = `hsl(${(hue + r() * 90) % 360},${30 + r() * 60}%,${15 + r() * 65}%)`;
    shapes.push(r() < 0.5 ? `<rect x="${x}" y="${y}" width="${s}" height="${s * (0.4 + r())}" fill="${fill}"/>` : `<circle cx="${x}" cy="${y}" r="${s / 2}" fill="${fill}"/>`);
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 1200 800"><rect width="1200" height="800" fill="hsl(${hue},45%,${35 + r() * 35}%)"/>${shapes.join('')}</svg>`;
  let img = sharp(Buffer.from(svg)).removeAlpha();
  if (blur) img = sharp(await img.png().toBuffer()).blur(blur);
  if (gain !== 1 || lift) img = sharp(await img.png().toBuffer()).linear(gain, lift);
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  const grain = random(noise + 77);
  for (let i = 0; i < data.length; i += 7) data[i] = Math.max(0, Math.min(255, data[i] + Math.round((grain() - 0.5) * 6)));
  return sharp(data, { raw: info }).jpeg({ quality }).toBuffer();
}

module.exports = { scene };
