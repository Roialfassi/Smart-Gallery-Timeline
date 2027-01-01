'use strict';

/*
 * Stands in for the downloaded model in tests: a picture is described by its colour and words
 * by the colours they name. The rest of the process is the real one.
 */
const sharp = require('sharp');
const { unit } = require('../src/services/discovery/encoder');

const COLOURS = { red: [1, 0, 0], green: [0, 1, 0], blue: [0, 0, 1], white: [1, 1, 1] };
const bankLike = (rgb) => { const v = new Float32Array(512); const at = rgb.indexOf(Math.max(...rgb)); v[at] = 1; v[3] = 0.02; return unit(v); };
let seen = 0;

if (require.main === module) {
  require('../src/services/discovery/worker').serve(async () => ({
    async image(file) {
      const { channels } = await sharp(file).stats();
      if (process.env.SGT_TEST_CRASH && ++seen > Number(process.env.SGT_TEST_CRASH)) process.exit(1);
      if (process.env.SGT_TEST_SLOW) await new Promise((r) => setTimeout(r, Number(process.env.SGT_TEST_SLOW)));
      return bankLike(channels.slice(0, 3).map((c) => c.mean));
    },
    async text(words) {
      const name = Object.keys(COLOURS).find((c) => words.includes(c));
      return name ? bankLike(COLOURS[name]) : unit(Float32Array.from({ length: 512 }, (_, i) => (i === 400 ? 1 : 0)));
    },
  }));
}
