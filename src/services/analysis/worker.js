'use strict';

/*
 * The process that looks at pixels, so that the app itself never waits for it. It gets
 * file paths, sends back numbers, writes nothing and knows nothing about the catalog.
 * Its priority is below normal: anything the user does comes first.
 */
const os = require('os');
const sharp = require('sharp');
const { analyse } = require('./features');

sharp.concurrency(1);
sharp.cache(false);
try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (_) { /* not allowed: carry on */ }

process.on('message', async ({ id, files, format }) => {
  let error = 'No file';
  for (const { path, source } of files) { // the photo itself, then its small picture
    try {
      const r = await analyse(path, source === 'preview' ? 'jpg' : format);
      // 400 pixels say what a photo shows, not how sharp it is.
      process.send({ id, source, ...r, sharpness: source === 'preview' ? null : r.sharpness, look: r.look.toString('base64') });
      return;
    } catch (e) { error = e.message; }
  }
  process.send({ id, error });
});
process.on('disconnect', () => process.exit(0));
