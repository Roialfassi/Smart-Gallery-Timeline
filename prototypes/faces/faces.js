'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { lane } = require('../../src/services/lane');
const { openStore } = require('./store');

const CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist';
const HUB = 'https://huggingface.co/opencv';
const FILES = [
  ['ort.wasm.bundle.min.mjs', `${CDN}/ort.wasm.bundle.min.mjs`, '51bd7168175767324ab0acfcfc4ca94a096a3826e3ebac9ccc4f195eb865f8dd'],
  ['ort-wasm-simd-threaded.wasm', `${CDN}/ort-wasm-simd-threaded.wasm`, '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d'],
  ['yunet.onnx', `${HUB}/face_detection_yunet/resolve/3cc26e7f1014a5ee5d74a42acee58bafc9d0a310/face_detection_yunet_2023mar.onnx`, '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'],
  ['sface.onnx', `${HUB}/face_recognition_sface/resolve/3d7082438a6e4551e840c9b2bb60b71e8da4b524/face_recognition_sface_2021dec.onnx`, '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79'],
];
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const agreed = process.argv.includes('--agree');
const [command, ...args] = process.argv.slice(2).filter((a) => a !== '--agree');
const needAgreement = (what) => { if (!agreed) throw new Error(`${what} Add --agree if you want that.`); };

const commands = {
  async download(dir) {
    needAgreement('This downloads 54 MB from huggingface.co and cdn.jsdelivr.net.');
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, url, want] of FILES) {
      const file = path.join(dir, name);
      if (fs.existsSync(file) && sha(fs.readFileSync(file)) === want) continue;
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${name}: ${r.status}`);
      const b = Buffer.from(await r.arrayBuffer());
      if (sha(b) !== want) throw new Error(`${name} is not the expected file. Nothing was kept.`);
      fs.writeFileSync(file, b);
    }
    console.log('The models are ready.');
  },
  async index(photos, dir, models) {
    needAgreement('This measures the faces in your photos and keeps the measurements in the store folder.');
    for (const [name, , want] of FILES) if (!fs.existsSync(path.join(models, name)) || sha(fs.readFileSync(path.join(models, name))) !== want) throw new Error(`${name} is missing or damaged. Run download first.`);
    const store = openStore(dir);
    const files = fs.readdirSync(photos, { recursive: true }).filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
    let failed = 0;
    const work = async () => {
      const l = lane(path.join(__dirname, 'engine.js'), [models]);
      while (files.length) {
        const name = files.pop();
        const hash = sha(fs.readFileSync(path.join(photos, name)));
        if (store.has(hash)) continue;
        const r = await l.ask({ file: path.join(photos, name) });
        if (r.error) failed++; else store.add(hash, name, r.faces);
      }
      l.stop();
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(3, Math.floor(os.cpus().length / 4))) }, work));
    store.save();
    console.log(`${store.data.faces.length} faces in ${Object.keys(store.data.photos).length} photos${failed ? `, ${failed} photos could not be read` : ''}.`);
  },
  groups(dir) {
    const { groups, data } = openStore(dir);
    const photo = (id) => Object.entries(data.photos).find(([h]) => h.startsWith(id.split('-')[0]))[1];
    groups().filter((g) => g.length > 1).forEach((g, i) => console.log(`Group ${i + 1}, ${g.length} faces\n${g.map((id) => `  ${id}  ${photo(id)}`).join('\n')}`));
  },
  merge(dir, a, b) { openStore(dir).merge(a, b); console.log('They are in one group from now on.'); },
  split(dir, a, b) { openStore(dir).split(a, b); console.log('They won’t share a group again.'); },
  forget(dir, id) { console.log(`Deleted ${openStore(dir).forget(id)} faces.`); },
  delete(dir) { openStore(dir).remove(); console.log('Everything about faces is deleted.'); },
};

(async () => {
  if (!Object.hasOwn(commands, command || '') || args.length < commands[command].length) throw new Error('See prototypes/faces/README.md for the commands.');
  await commands[command](...args);
})().catch((e) => { console.error(e.message); process.exit(1); });
