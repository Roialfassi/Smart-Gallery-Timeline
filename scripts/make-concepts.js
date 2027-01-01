'use strict';

/* Writes src/services/discovery/concepts-<model>.bin after the list of everyday words or the
 * model changed. Needs the downloaded model:  node scripts/make-concepts.js <folder with the model> */
const fs = require('fs');
const path = require('path');
const { createEncoder, pack } = require('../src/services/discovery/encoder');
const { KEY } = require('../src/services/discovery/model');
const concepts = require('../src/services/discovery/concepts');

(async () => {
  const encoder = await createEncoder(path.resolve(process.argv[2]));
  const out = [];
  for (const c of concepts) out.push(pack(await encoder.text(`a photo of ${c}`)));
  fs.writeFileSync(path.join(__dirname, `../src/services/discovery/concepts-${KEY}.bin`), Buffer.concat(out));
  console.log(`${concepts.length} concepts`);
  process.exit();
})();
