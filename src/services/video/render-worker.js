'use strict';

const { parentPort, workerData } = require('worker_threads');
const sharp = require('sharp');
const { Renderer } = require('./renderer');
const { StoryRenderer } = require('./story-renderer');
const px = require('./pixels');

/**
 * Worker thread that turns a plan into frames. Mixing a 1080p frame takes tens
 * of milliseconds of plain JS, and HEIC decoding seconds, so neither may run on
 * the thread that serves the app.
 *
 * Frames travel in a small fixed pool of buffers which the main thread hands
 * back once ffmpeg has taken them. That is the backpressure: no free buffer, no
 * new frame, so memory does not depend on the number of photos.
 */

const POOL = 4;
const LOOKAHEAD = 2;
const { plan, mode, cancel } = workerData;
const flag = new Int32Array(cancel);
const nextTick = () => new Promise((r) => setImmediate(r));

class Cancelled extends Error {}
const check = () => { if (Atomics.load(flag, 0)) throw new Cancelled(); };

async function renderVideo() {
  const r = plan.scenes ? new StoryRenderer(plan) : new Renderer(plan);
  await r.init();
  const size = (r.layout.width * r.layout.height * 3) / 2;
  const free = Array.from({ length: POOL }, () => new ArrayBuffer(size));
  let wake = null;
  parentPort.on('message', (m) => {
    if (m.free) free.push(m.free);
    if (wake) { wake(); wake = null; }
  });
  const buffer = async () => {
    await nextTick(); // lets decoding of the next photos make progress
    while (!free.length) { check(); await new Promise((res) => { wake = res; }); }
    check();
    return free.pop();
  };

  const n = plan.scenes ? plan.scenes.length : plan.photos.length;
  const make = (index) => (plan.scenes ? r.sceneAt(index) : r.photoScene(index));
  const ahead = [];
  let nextIndex = 0;
  const refill = () => {
    while (ahead.length < LOOKAHEAD && nextIndex < n) {
      const index = nextIndex++;
      ahead.push(make(index).catch((e) => ({ skipped: true, index, reason: e.reason || 'undecodable', message: e.message })));
    }
  };
  const nextPhoto = async () => {
    for (;;) {
      check();
      refill();
      if (!ahead.length) return null;
      const scene = await ahead.shift();
      if (!scene.skipped) return scene;
      parentPort.postMessage({ type: 'skipped', index: scene.index, reason: scene.reason });
    }
  };

  let prev = null;
  const play = async (scene) => {
    const settled = r.settledAt(scene);
    for (let f = 0; f < scene.frames; f++) {
      const ab = await buffer();
      r.render(px.makeFrame(r.layout.width, r.layout.height, ab), scene, f, prev);
      const repeat = f >= settled ? scene.frames - f : 1;
      parentPort.postMessage({ type: 'frame', data: ab, repeat }, [ab]);
      f += repeat - 1;
    }
    prev = scene;
  };

  const used = [];
  let scene = await nextPhoto();
  if (scene && r.time.cardFrames) await play(await r.titleScene(scene.index));
  while (scene) {
    await play(scene);
    used.push(scene.index);
    if (!plan.scenes || plan.scenes[scene.index].type === 'photo') parentPort.postMessage({ type: 'photo' });
    scene = await nextPhoto();
  }
  if (used.length && r.time.cardFrames) await play(await r.closingScene(used[used.length - 1], used));
  parentPort.postMessage({ type: 'done' });
}

async function renderStill() {
  const r = plan.scenes ? new StoryRenderer(plan) : new Renderer(plan);
  await r.init();
  const { index } = workerData;
  let scene;
  if (plan.scenes) scene = { ...await r.sceneAt(index), still: true }; // the last one ends in black, which says nothing
  else if (index === 'title') scene = await r.titleScene(0);
  else if (index === 'closing') scene = await r.closingScene(plan.photos.length - 1, plan.photos.map((_, i) => i));
  else {
    scene = await r.photoScene(index);
    // Photos before this one have already drawn their part of the route.
    if (r.map) {
      const before = r.geo.filter((g) => g.i <= index).length - 1;
      if (before >= 0) r.advanceRoute(before);
    }
  }
  const out = px.makeFrame(r.layout.width, r.layout.height);
  r.render(out, scene, Math.floor(scene.frames * 0.75), null);
  const jpeg = await sharp(px.toRgb(out), { raw: { width: out.w, height: out.h, channels: 3 } }).jpeg({ quality: 85 }).toBuffer();
  parentPort.postMessage({ type: 'done', jpeg });
}

(mode === 'still' ? renderStill() : renderVideo())
  .catch((e) => {
    parentPort.postMessage(e instanceof Cancelled ? { type: 'cancelled' } : { type: 'error', message: e.message, reason: e.reason });
  })
  .finally(() => parentPort.close());
