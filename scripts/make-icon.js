'use strict';

/*
 * Makes build/icon.ico, the icon of the program, Setup and the shortcuts, from the logo in
 * public/index.html. Run it again when the logo changes.
 *
 *   node scripts/make-icon.js
 */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const root = path.join(__dirname, '..');
const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];

async function main() {
  const inside = /<svg class="logo"[^>]*>([\s\S]*?)<\/svg>/.exec(fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8'))[1];
  // The logo leaves an edge of 3 of 24; an icon uses nearly all of its square.
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="2.5 2.5 19 19" width="1024" height="1024">${inside}</svg>`);
  const images = await Promise.all(SIZES.map((n) => sharp(svg).resize(n, n).png().toBuffer()));
  const head = Buffer.alloc(6 + 16 * SIZES.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(SIZES.length, 4);
  let at = head.length;
  images.forEach((png, i) => {
    const e = 6 + 16 * i;
    head[e] = SIZES[i] % 256; // 0 stands for 256
    head[e + 1] = SIZES[i] % 256;
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(png.length, e + 8);
    head.writeUInt32LE(at, e + 12);
    at += png.length;
  });
  fs.writeFileSync(path.join(root, 'build', 'icon.ico'), Buffer.concat([head, ...images]));
}
main().catch((e) => { console.error(e); process.exit(1); });
