'use strict';

const fs = require('fs');
const sharp = require('sharp');
const { Renderer, decode, blurred, rgbOf, rawInput } = require('./renderer');
const { FPS, motionWindow, textureSize } = require('./options');
const { themeOf } = require('./themes');
const px = require('./pixels');
const route = require('./route');
const { esc, fitText, textBlock } = require('./text');

/**
 * Draws a story: a list of scenes that each have their own length, words and way of
 * coming in. Photos fill the frame; the route gets a scene of its own instead of a
 * panel beside every picture. How it all looks comes from themes.js.
 */

const even = (n) => Math.round(n / 2) * 2;
const PAPER_MAP = { land: '#f7f2e7', sea: '#dfe6e4', border: '#c3b9a4' };

const FADE = Math.round(0.6 * FPS);
const DIP = Math.round(0.9 * FPS);
const PANEL = '#10151e';

class StoryRenderer extends Renderer {
  constructor(plan) {
    super(plan); // its photos carry no position, so the whole frame is the photo's
    this.black = px.makeFrame(this.layout.width, this.layout.height);
    px.fill(this.black, px.yuvColor('#000000'));
    this.blackColor = px.yuvColor('#000000');
    this.theme = plan.theme || themeOf();
    const { width, height, scale: k } = this.layout;
    // Bars suit a wide picture; on a tall or square one they would only take room away.
    const bar = this.opts.aspect === '16:9' ? even(height * this.theme.bars) : 0;
    this.pane = { x: 0, y: bar, w: width, h: height - 2 * bar };
    this.margin = Math.min(width, height) * this.theme.frame;
    this.below = this.theme.caption === 'below' ? 84 * k : 0; // room for words under each photo, used or not, so that photos don't jump
    this.zoomed = (pane) => textureSize(pane, this.theme.zoom > 1 ? this.opts.motion : 'none', this.theme.zoom);
  }

  font(kind) { return { font: this.theme[kind], ...(kind === 'title' ? { bold: this.theme.bold, spacing: this.theme.spacing || 0 } : {}) }; }

  /** The slight change of colour a theme makes, over a finished picture. */
  async graded(data, w, h) {
    if (!this.theme.grade) return data;
    const [saturation, contrast] = this.theme.grade;
    return (await rgbOf(sharp(data, { raw: { width: w, height: h, channels: 3 } }).modulate({ saturation }).linear(contrast, 128 * (1 - contrast)))).data;
  }

  /** A photo laid on the page inside `box`, with its border. The result covers w × h. */
  async print(photo, w, h, box) {
    const edge = Math.round(Math.min(w, h) * this.theme.border);
    const img = await decode(photo, Math.max(8, Math.round(box.w - 2 * edge)), Math.max(8, Math.round(box.h - 2 * edge)));
    const left = Math.round(box.x + (box.w - img.w) / 2);
    const top = Math.round(box.y + (box.h - img.h) / 2);
    const soft = edge ? `<rect x="${left - edge}" y="${top - edge * 0.6}" width="${img.w + 2 * edge}" height="${img.h + 2 * edge}" fill="#000" opacity=".22" filter="url(#s)"/><rect x="${left - edge}" y="${top - edge}" width="${img.w + 2 * edge}" height="${img.h + 2 * edge}" fill="#fff"/>` : '';
    const under = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><filter id="s" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="${Math.max(1, edge * 0.5)}"/></filter></defs><rect width="${w}" height="${h}" fill="${this.theme.page}"/>${soft}</svg>`);
    const data = await this.graded(img.data, img.w, img.h);
    return (await rgbOf(sharp(under).flatten({ background: this.theme.page }).composite([{ input: data, ...rawInput(img), left, top }]))).data;
  }

  async photoScene(index) {
    const photo = this.plan.photos[index];
    const { w, h } = this.zoomed(this.pane);
    let data;
    if (this.theme.page) {
      const grow = w / this.pane.w;
      const m = this.margin * grow;
      data = await this.print(photo, w, h, { x: m, y: m, w: w - 2 * m, h: h - 2 * m - this.below * grow });
    } else {
      const img = await decode(photo, w, h);
      const ratio = (img.w / img.h) / (w / h);
      if (ratio > 0.94 && ratio < 1.064) data = (await rgbOf(sharp(img.data, rawInput(img)).resize(w, h, { fit: 'cover' }))).data; // bars would be slivers
      else {
        const back = this.opts.background === 'blur' ? await blurred(img, w, h, 0.5) : Buffer.alloc(w * h * 3);
        data = (await rgbOf(sharp(back, { raw: { width: w, height: h, channels: 3 } }).composite([{ input: img.data, ...rawInput(img), left: Math.round((w - img.w) / 2), top: Math.round((h - img.h) / 2) }]))).data;
      }
      data = await this.graded(data, w, h);
    }
    return { kind: 'photo', index, pane: this.pane, tex: px.fromRgb(data, w, h), overlay: await this.caption(photo) };
  }

  async caption(photo) {
    const { width, scale: k } = this.layout;
    const t = this.theme;
    const [place, date] = [photo.country || '', photo.date || ''];
    if (!place && !date) return null;
    const pad = 56 * k;
    if (t.caption === 'below') {
      const line = await fitText([place, date].filter(Boolean).join(',  '), { maxWidth: width - 2 * this.margin, size: 36 * k, minSize: 22 * k, ...this.font('text') });
      const box = { x: 0, y: even(this.layout.height - this.margin * 0.72 - this.below), w: width, h: even(this.below) };
      return this.overlay(box, textBlock(line, { x: width / 2, y: (box.h - line.size * 1.25) / 2, color: t.ink, anchor: 'middle', ...this.font('text') }).svg);
    }
    const box = { x: 0, y: even(this.pane.y + this.pane.h - 240 * k), w: width, h: even(240 * k) };
    const a = await fitText(place, { maxWidth: width - 2 * pad, size: 50 * k, minSize: 32 * k, maxLines: 2, ...this.font('title'), spacing: 0 });
    const b = await fitText(date, { maxWidth: width - 2 * pad, size: 35 * k, minSize: 22 * k, ...this.font('text') });
    const aH = a.size * 1.25 * a.lines.length;
    const total = aH + (aH && b.lines.length ? 6 * k : 0) + b.size * 1.25 * b.lines.length;
    const top = box.h - pad * 0.8 - total;
    const bar = t.caption === 'bar' ? `<rect x="${pad}" y="${top + 6 * k}" width="${6 * k}" height="${total - 6 * k}" fill="${t.accent}"/>` : '';
    const x = pad + (bar ? 24 * k : 0);
    return this.overlay(box, `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.68"/></linearGradient></defs><rect width="${width}" height="${box.h}" fill="url(#g)"/>${bar}` +
      textBlock(a, { x, y: top, color: t.ink, ...this.font('title'), spacing: 0 }).svg + textBlock(b, { x, y: top + total - b.size * 1.25 * b.lines.length, color: t.soft, ...this.font('text') }).svg);
  }

  /** Title, chapter or closing. Chapters are quieter than the title. */
  async card(kind, photoIndex, { heading, sub }) {
    const { width, height, scale: k } = this.layout;
    const t = this.theme;
    const wide = this.opts.aspect === '16:9';
    const low = t.card === 'low';
    const page = t.card === 'page';
    const print = page && t.border > 0 && kind !== 'closing';
    const pane = this.pane;
    const { w, h } = this.zoomed(pane);
    let tex;
    try {
      const photo = this.plan.photos[photoIndex];
      let data;
      if (print) data = await this.print(photo, w, h, { x: w * 0.14, y: h * 0.1, w: w * 0.72, h: h * (wide ? 0.5 : 0.46) });
      else if (page) throw new Error('no photo');
      else if (low) {
        const img = await decode(photo, 1920, 1920);
        data = (await rgbOf(sharp(img.data, rawInput(img)).resize(w, h, { fit: 'cover', position: 'attention' }).modulate({ brightness: 0.82 }))).data;
      } else data = await blurred(await decode(photo, 480, 480), w, h, 0.42);
      tex = px.fromRgb(data, w, h);
    } catch (_) {
      tex = px.makeFrame(w, h);
      px.fill(tex, px.yuvColor(t.page || PANEL));
    }
    const maxWidth = width * (low ? 0.8 : 0.84);
    const big = (kind === 'chapter' ? 0.8 : 1) * (print ? 0.74 : page || low ? 0.86 : 1) * (wide ? 112 : 96) * k;
    const a = await fitText(heading, { maxWidth, size: big, minSize: 40 * k, maxLines: print ? 2 : 3, ...this.font('title') });
    const b = await fitText(sub, { maxWidth, size: (print ? 36 : 42) * k, minSize: 26 * k, maxLines: 2, ...this.font('text') });
    const gap = b.lines.length ? (print ? 14 : 30) * k : 0;
    const aH = a.size * 1.2 * a.lines.length;
    const total = aH + gap + b.size * 1.3 * b.lines.length;
    const top = low ? pane.y + pane.h - 90 * k - total : print ? height * (wide ? 0.8 : 0.76) - total / 2 : (height - total) / 2;
    const x = low ? 96 * k : width / 2;
    const anchor = low ? 'start' : 'middle';
    const shade = low ? `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0.35" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.78"/></linearGradient></defs><rect width="${width}" height="${height}" fill="url(#g)"/><rect x="${64 * k}" y="${top + 12 * k}" width="${8 * k}" height="${total - 12 * k}" fill="${t.accent}"/>` : '';
    const body = textBlock(a, { x, y: top, color: t.ink, anchor, lineHeight: 1.2, ...this.font('title') }).svg + textBlock(b, { x, y: top + aH + gap, color: t.soft, anchor, lineHeight: 1.3, ...this.font('text') }).svg;
    return { kind, index: 0, pane, tex, overlay: await this.overlay({ x: 0, y: 0, w: width, h: height }, shade + body) };
  }

  /** Scene `i` of the plan, ready to draw. Throws with `.reason` when its photo can't be used. */
  async sceneAt(i) {
    const s = this.plan.scenes[i];
    const frames = s.frames;
    let scene;
    if (s.type === 'photo') scene = await this.photoScene(s.photo);
    else if (s.type === 'map') scene = await this.mapScene();
    else scene = await this.card(s.type, s.photo, { heading: s.heading || '', sub: s.sub || '' });
    const limit = Math.floor(frames * 0.4);
    return { ...scene, index: i, frames, enter: i === 0 ? 'dip' : s.enter, fade: s.enter === 'cut' && i ? 0 : Math.min(s.enter === 'dip' || !i ? DIP : FADE, limit) };
  }

  /** The whole route on one page; the line grows while the scene runs. */
  async mapScene() {
    const { points, links, labels, countriesFile } = this.plan.route;
    const { width: w, height: h, scale: k } = this.layout;
    let countries = [];
    try { countries = JSON.parse(fs.readFileSync(countriesFile, 'utf8')).countries || []; } catch (_) { /* route only */ }
    const proj = route.projection(points, w, h, Math.min(w, h) * 0.17);
    const svg = route.staticMapSvg({ proj, links, countries, geo: points, k, colours: this.theme.page ? { ...PAPER_MAP, line: this.theme.accent } : {} });
    const { data } = await sharp(Buffer.from(svg), { unlimited: true }).flatten({ background: PANEL }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    // Names of the places, left out where they would cover one another.
    const taken = [];
    let text = '';
    for (const l of labels) {
      const p = proj.points[l.at];
      const size = 40 * k;
      const wide = l.name.length * size * 0.56;
      const x = Math.max(24 * k, Math.min(w - wide - 24 * k, p.x + 22 * k));
      const box = [x, p.y - size, x + wide, p.y + size * 0.6];
      if (taken.some((t) => t[0] < box[2] && t[2] > box[0] && t[1] < box[3] && t[3] > box[1])) continue;
      taken.push(box);
      text += `<text x="${x.toFixed(1)}" y="${(p.y - 12 * k).toFixed(1)}" font-family="${this.theme.text}" font-size="${size}" font-weight="600" fill="${this.theme.page ? this.theme.ink : '#fff'}" stroke="${this.theme.page ? '#fff' : '#0f1a27'}" stroke-width="${7 * k}" paint-order="stroke" stroke-linejoin="round">${esc(l.name)}</text>`;
    }
    const pane = { x: 0, y: 0, w, h };
    // Length along the route, so the line moves at one speed.
    const along = [0];
    proj.points.forEach((p, i) => { if (i) along.push(along[i - 1] + Math.hypot(p.x - proj.points[i - 1].x, p.y - proj.points[i - 1].y)); });
    return { kind: 'map', pane, tex: px.fromRgb(data, w, h), overlay: await this.overlay(pane, text), route: { points: proj.points, along, links } };
  }

  drawScene(frame, scene, f) {
    if (scene.kind !== 'map') {
      const { pane, tex } = scene;
      if (pane.h !== frame.h) px.fill(frame, this.blackColor);
      const still = tex.w === pane.w && tex.h === pane.h;
      px.sample(frame, pane, tex, still ? { x: 0, y: 0, s: 1 } : motionWindow(scene.index, f / (scene.frames + DIP), pane, tex));
      if (scene.overlay) px.blit(frame, scene.overlay.frame, scene.overlay.x, scene.overlay.y, { alpha: scene.overlay.alpha });
      return;
    }
    const { points, along, links } = scene.route;
    const k = this.layout.scale;
    frame.data.set(scene.tex.data);
    const q = Math.min(1, Math.max(0, (f - scene.fade * 0.5) / Math.max(1, scene.frames * 0.72)));
    const far = along[along.length - 1] * q * q * (3 - 2 * q);
    let end = points[0];
    for (let i = 1; i < points.length; i++) {
      const step = along[i] - along[i - 1];
      if (along[i - 1] >= far && step) break;
      const t = step ? Math.min(1, (far - along[i - 1]) / step) : 1;
      route.drawLink(frame, points[i - 1], points[i], links[i], t, k);
      end = { x: points[i - 1].x + (points[i].x - points[i - 1].x) * t, y: points[i - 1].y + (points[i].y - points[i - 1].y) * t };
      route.drawStop(frame, points[i - 1], k);
    }
    route.drawMarker(frame, end.x, end.y, k, false);
    px.blit(frame, scene.overlay.frame, 0, 0, { alpha: scene.overlay.alpha });
  }

  render(out, scene, f, prev) {
    if (f < scene.fade) {
      const t = (f + 1) / (scene.fade + 1);
      if (scene.enter === 'dip') { // out to black, then in
        if (t < 0.5 && prev) { this.drawScene(this.a, prev, prev.frames + f); px.mix(out, this.a, this.black, t * 2); return; }
        const up = prev ? t * 2 - 1 : t;
        this.drawScene(this.b, scene, f);
        px.mix(out, this.black, this.b, up);
        return;
      }
      this.drawScene(this.a, prev, prev.frames + f);
      this.drawScene(this.b, scene, f);
      if (scene.enter === 'slide') px.slide(out, this.a, this.b, t * t * (3 - 2 * t)); else px.mix(out, this.a, this.b, t);
      return;
    }
    this.drawScene(out, scene, f);
    // The last scene leaves the way the first one came.
    const left = scene.frames - f;
    if (!scene.still && scene.index === this.plan.scenes.length - 1 && left <= DIP) { px.mix(this.a, this.black, out, (left - 1) / DIP); out.data.set(this.a.data); }
  }

  settledAt(scene) {
    if (scene.kind === 'map' || this.opts.motion === 'kenburns' || scene.index === this.plan.scenes.length - 1) return Infinity;
    return scene.fade;
  }
}

module.exports = { StoryRenderer };
