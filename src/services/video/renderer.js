'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const sharp = require('sharp');
const { renderJpeg } = require('../imagedecode');
const { haversine } = require('../spatial');
const { layout, motionWindow, textureSize, timing } = require('./options');
const { closingText } = require('./captions');
const px = require('./pixels');
const route = require('./route');
const { fitText, textBlock } = require('./text');

/**
 * Builds scenes (title, photos, closing) and draws any frame of them. Used by
 * both the export and the preview, so what you preview is what you get.
 */

const PANEL = '#10151e';
const NEEDS_DECODER = new Set(['heic', 'heif', 'cr2', 'cr3', 'nef', 'arw', 'dng', 'raf', 'orf', 'rw2']);
const ROUTE_SECONDS = 0.9;

async function decode(photo, width, height) {
  let buf;
  try { buf = await fsp.readFile(photo.path); } catch (e) {
    throw Object.assign(new Error(e.message), { reason: e.code === 'ENOENT' ? 'missing' : 'unreadable' });
  }
  try {
    if (NEEDS_DECODER.has(photo.format)) buf = await renderJpeg(buf, photo.format, { width, height, quality: 95 });
    return await rgbOf(sharp(buf, { failOn: 'none' }).rotate()
      .resize(width, height, { fit: 'inside' }).flatten({ background: '#000' }));
  } catch (e) {
    throw Object.assign(new Error(e.message), { reason: 'undecodable' });
  }
}

/** Exactly three channels: compositing and some colour spaces add or drop some. */
async function rgbOf(pipeline) {
  const { data, info } = await pipeline.toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  if (info.channels === 3) return { data, w: info.width, h: info.height };
  const rgb = await sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
    .toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  if (rgb.info.channels !== 3) throw new Error(`unexpected ${rgb.info.channels}-channel image`);
  return { data: rgb.data, w: info.width, h: info.height };
}

const rawInput = (img) => ({ raw: { width: img.w, height: img.h, channels: 3 } });

async function blurred(img, w, h, brightness) {
  // Blurring a small copy looks the same as blurring the full one, far cheaper.
  const sw = Math.max(8, Math.round(w / 12)), sh = Math.max(8, Math.round(h / 12));
  const small = await rgbOf(sharp(img.data, rawInput(img)).resize(sw, sh, { fit: 'cover' }).blur(3)
    .modulate({ brightness, saturation: 0.85 }));
  return (await rgbOf(sharp(small.data, rawInput(small)).resize(w, h, { fit: 'fill', kernel: 'cubic' }).blur(2))).data;
}

class Renderer {
  /** @param {object} plan plain data made by exportvideo.js */
  constructor(plan) {
    this.plan = plan;
    this.opts = plan.opts;
    this.time = timing(plan.opts);
    this.geo = plan.photos.map((p, i) => ({ ...p, i })).filter((p) => p.lat != null);
    this.layout = layout(this.opts.aspect, this.opts.quality, this.geo.length > 0);
    this.texSize = textureSize(this.layout.photo, this.opts.motion);
    const { width, height } = this.layout;
    this.a = px.makeFrame(width, height);
    this.b = px.makeFrame(width, height);
    this.panel = px.yuvColor(PANEL);
    this.map = null;
    this.drawn = null; // geo index of the last point drawn into the route layer
  }

  async init() {
    if (!this.layout.map) return;
    const { w, h } = this.layout.map;
    const k = this.layout.scale;
    let countries = [];
    try { countries = JSON.parse(fs.readFileSync(this.plan.countriesFile, 'utf8')).countries || []; } catch (_) { /* route only */ }
    this.proj = route.projection(this.geo, w, h, Math.min(w, h) * 0.15);
    const svg = route.staticMapSvg({ proj: this.proj, links: this.plan.links, countries, geo: this.geo, k });
    const { data } = await rgbOf(sharp(Buffer.from(svg), { unlimited: true }).flatten({ background: PANEL }));
    this.map = px.fromRgb(data, w, h);
    this.mapScratch = px.makeFrame(w, h);
    this.geoIndex = new Map(this.geo.map((g, i) => [g.i, i]));
  }

  async overlay(rect, svgBody) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${rect.w}" height="${rect.h}">${svgBody}</svg>`;
    const { data } = await sharp(Buffer.from(svg), { unlimited: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { x: rect.x, y: rect.y, ...px.overlayFromRgba(data, rect.w, rect.h) };
  }

  async caption(photo) {
    const { caption: box, captionPad: pad, scale: k, overlay, width } = this.layout;
    const maxWidth = box.w - 2 * pad;
    const tight = !overlay && this.opts.aspect === '1:1';
    const place = await fitText(photo.country || '', { maxWidth, size: 52 * k, minSize: 32 * k, maxLines: 2, bold: true });
    const date = await fitText(photo.date || '', { maxWidth, size: (tight ? 32 : 36) * k, minSize: 22 * k, maxLines: 1 });
    if (!place.lines.length && !date.lines.length) return null;
    const gap = 6 * k;
    const placeH = place.size * 1.25 * place.lines.length;
    const total = placeH + (placeH && date.lines.length ? gap : 0) + date.size * 1.25 * date.lines.length;
    const top = overlay ? box.h - pad * 0.8 - total : (box.h - total) / 2;
    const scrim = overlay
      ? `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.68"/></linearGradient></defs><rect width="${width}" height="${box.h}" fill="url(#g)"/>`
      : '';
    return this.overlay(box, scrim +
      textBlock(place, { x: pad, y: top, color: '#ffffff', bold: true }).svg +
      textBlock(date, { x: pad, y: top + placeH + (placeH ? gap : 0), color: overlay ? '#e3e8f0' : '#a9b4c6' }).svg);
  }

  /** Throws with `.reason` when the photo cannot be used. */
  async photoScene(index) {
    const photo = this.plan.photos[index];
    const { w, h } = this.texSize;
    const img = await decode(photo, w, h);
    const ratio = (img.w / img.h) / (w / h);
    let rgb;
    if (ratio > 0.94 && ratio < 1.064) {
      // Close enough to the pane that bars would be thin slivers: fill it.
      rgb = await rgbOf(sharp(img.data, rawInput(img)).resize(w, h, { fit: 'cover' }));
    } else {
      const back = this.opts.background === 'blur'
        ? await blurred(img, w, h, 0.5) : Buffer.alloc(w * h * 3);
      rgb = await rgbOf(sharp(back, { raw: { width: w, height: h, channels: 3 } })
        .composite([{ input: img.data, ...rawInput(img), left: Math.round((w - img.w) / 2), top: Math.round((h - img.h) / 2) }]));
    }
    return {
      kind: 'photo', index, pane: this.layout.photo, frames: this.time.photoFrames,
      tex: px.fromRgb(rgb.data, w, h), overlay: await this.caption(photo),
    };
  }

  async card(kind, photoIndex, { heading, sub }) {
    const { width, height, scale: k } = this.layout;
    const pane = { x: 0, y: 0, w: width, h: height };
    const { w, h } = textureSize(pane, this.opts.motion);
    let tex;
    try {
      tex = px.fromRgb(await blurred(await decode(this.plan.photos[photoIndex], 480, 480), w, h, 0.42), w, h);
    } catch (_) {
      tex = px.makeFrame(w, h);
      px.fill(tex, this.panel);
    }
    const maxWidth = width * 0.84;
    const wide = this.opts.aspect === '16:9';
    const h1 = await fitText(heading, { maxWidth, size: (wide ? 112 : 96) * k, minSize: 46 * k, maxLines: 3, bold: true });
    const h2 = await fitText(sub, { maxWidth, size: 42 * k, minSize: 28 * k, maxLines: 2 });
    const gap = h2.lines.length ? 30 * k : 0;
    const h1H = h1.size * 1.2 * h1.lines.length;
    const total = h1H + gap + h2.size * 1.3 * h2.lines.length;
    const top = (height - total) / 2;
    const body = textBlock(h1, { x: width / 2, y: top, color: '#ffffff', bold: true, anchor: 'middle', lineHeight: 1.2 }).svg +
      textBlock(h2, { x: width / 2, y: top + h1H + gap, color: '#dfe6f0', anchor: 'middle', lineHeight: 1.3 }).svg;
    return { kind, index: kind === 'title' ? 0 : 1, pane, frames: this.time.cardFrames, tex, overlay: await this.overlay(pane, body) };
  }

  titleScene(photoIndex) {
    return this.card('title', photoIndex, { heading: this.plan.title, sub: this.plan.range === this.plan.title ? '' : this.plan.range });
  }

  /** `used` lists the photo indexes that really are in the video. */
  closingScene(photoIndex, used) {
    let km = 0;
    let prev = null;
    const countries = new Set();
    for (const i of used) {
      const p = this.plan.photos[i];
      if (p.country) countries.add(p.country);
      if (p.lat == null) continue;
      if (prev) km += haversine(prev.lat, prev.lon, p.lat, p.lon) / 1000;
      prev = p;
    }
    return this.card('closing', photoIndex, closingText(used.length, km, countries.size));
  }

  drawScene(frame, scene, f) {
    const { pane, tex } = scene;
    if (pane.w !== frame.w || pane.h !== frame.h) px.fill(frame, this.panel);
    const still = this.opts.motion !== 'kenburns';
    const span = scene.frames + this.time.fadeFrames;
    px.sample(frame, pane, tex, still ? { x: 0, y: 0, s: 1 } : motionWindow(scene.index, f / span, pane, tex));
    if (scene.overlay) px.blit(frame, scene.overlay.frame, scene.overlay.x, scene.overlay.y, { alpha: scene.overlay.alpha });
  }

  /** Extend the permanent route layer up to geo point `to`. */
  advanceRoute(to) {
    const k = this.layout.scale;
    const pts = this.proj.points;
    for (let i = this.drawn == null ? 0 : this.drawn + 1; i <= to; i++) {
      if (i > 0) route.drawLink(this.map, pts[i - 1], pts[i], this.plan.links[i], 1, k);
      route.drawStop(this.map, pts[i], k);
      this.drawn = i;
    }
  }

  drawMap(frame, scene, f, opacity) {
    const k = this.layout.scale;
    const pts = this.proj.points;
    const here = scene.kind === 'photo' ? this.geoIndex.get(scene.index) : undefined;
    const m = this.mapScratch;
    const steps = Math.min(Math.round(ROUTE_SECONDS * this.time.fps), Math.ceil(scene.frames * 0.6));
    const moving = here !== undefined && here > 0 && f < steps;
    if (here !== undefined) this.advanceRoute(moving ? here - 1 : here);
    m.data.set(this.map.data);
    if (moving) {
      const q = (f + 1) / steps;
      const t = q * q * (3 - 2 * q);
      const a = pts[here - 1], b = pts[here];
      route.drawLink(m, a, b, this.plan.links[here], t, k);
      route.drawMarker(m, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, k, false);
    } else if (this.drawn != null) {
      route.drawMarker(m, pts[this.drawn].x, pts[this.drawn].y, k, here === undefined);
    }
    px.blit(frame, m, this.layout.map.x, this.layout.map.y, { opacity });
  }

  /** Draw frame `f` of `scene` into `out`, crossfading from `prev` where due. */
  render(out, scene, f, prev) {
    const fade = this.time.fadeFrames;
    const t = prev && f < fade ? (f + 1) / (fade + 1) : 1;
    if (t < 1) {
      this.drawScene(this.a, prev, prev.frames + f);
      this.drawScene(this.b, scene, f);
      px.mix(out, this.a, this.b, t);
    } else this.drawScene(out, scene, f);
    if (!this.map) return;
    const isPhoto = scene.kind === 'photo';
    if (isPhoto) this.drawMap(out, scene, f, prev && prev.kind !== 'photo' ? t : 1);
    else if (t < 1 && prev.kind === 'photo') this.drawMap(out, prev, prev.frames + f, 1 - t);
  }

  /** First frame after which the picture stops changing (no motion). */
  settledAt(scene) {
    if (this.opts.motion === 'kenburns') return Infinity;
    const steps = this.map && scene.kind === 'photo' ? Math.min(Math.round(ROUTE_SECONDS * this.time.fps), Math.ceil(scene.frames * 0.6)) : 0;
    return Math.max(this.time.fadeFrames, steps);
  }
}

module.exports = { Renderer, decode, blurred, rgbOf, rawInput };
