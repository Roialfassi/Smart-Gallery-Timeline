'use strict';

const fs = require('fs');
const sharp = require('sharp');
const { Renderer } = require('./renderer');
const { FPS } = require('./options');
const px = require('./pixels');
const route = require('./route');
const { esc } = require('./text');

/**
 * Draws a story: a list of scenes that each have their own length, words and way of
 * coming in. Photos fill the frame; the route gets a scene of its own instead of a
 * panel beside every picture.
 */

const FADE = Math.round(0.6 * FPS);
const DIP = Math.round(0.9 * FPS);
const PANEL = '#10151e';

class StoryRenderer extends Renderer {
  constructor(plan) {
    super(plan); // its photos carry no position, so the whole frame is the photo's
    this.black = px.makeFrame(this.layout.width, this.layout.height);
    px.fill(this.black, px.yuvColor('#000000'));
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
    const svg = route.staticMapSvg({ proj, links, countries, geo: points, k });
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
      text += `<text x="${x.toFixed(1)}" y="${(p.y - 12 * k).toFixed(1)}" font-family="Segoe UI, Arial, sans-serif" font-size="${size}" font-weight="600" fill="#fff" stroke="#0f1a27" stroke-width="${7 * k}" paint-order="stroke" stroke-linejoin="round">${esc(l.name)}</text>`;
    }
    const pane = { x: 0, y: 0, w, h };
    // Length along the route, so the line moves at one speed.
    const along = [0];
    proj.points.forEach((p, i) => { if (i) along.push(along[i - 1] + Math.hypot(p.x - proj.points[i - 1].x, p.y - proj.points[i - 1].y)); });
    return { kind: 'map', pane, tex: px.fromRgb(data, w, h), overlay: await this.overlay(pane, text), route: { points: proj.points, along, links } };
  }

  drawScene(frame, scene, f) {
    if (scene.kind !== 'map') { super.drawScene(frame, scene, f); return; }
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
      px.mix(out, this.a, this.b, t);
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
