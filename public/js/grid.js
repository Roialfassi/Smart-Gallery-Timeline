'use strict';

/*
 * Virtualized views. Only what is on screen, plus a little around it, exists in the
 * page; everything else is arithmetic. That keeps 100,000 photos as light as 100.
 */

const GAP = 4;
const OVERSCAN = 500;

/** Index of the last element of ascending `list` that is <= value. */
function lastAtMost(list, value, length = list.length) {
  let lo = 0;
  let hi = length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (list[mid] <= value) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/**
 * How far below the top edge "here" is. Near the end the last photos can't reach the
 * top any more, so the line moves down to them.
 */
function hereLine(scroller) {
  const view = scroller.clientHeight;
  const left = scroller.scrollHeight - scroller.scrollTop - view;
  return scroller.scrollTop < 1 ? 40 : 40 + Math.max(0, 1 - left / view) * (view - 160);
}

/**
 * Justified photo rows, optionally in sections with a header.
 *
 *   new PhotoGrid(scroller, { onOpen(id, ids), header(section), onScroll(), onReorder(id, beforeId) })
 *   grid.setData({ ids, shapes, favorites, sections: [{ count, days, … }] })
 *
 * `shapes` are aspect ratios × 100. The grid only does work while it is attached and visible.
 */
class PhotoGrid {
  constructor(scroller, options = {}) {
    this.scroller = scroller;
    this.options = options;
    this.canvas = el('div', 'grid-canvas');
    this.canvas.setAttribute('role', 'group');
    this.canvas.setAttribute('aria-label', 'Photos');
    scroller.append(this.canvas);
    this.live = new Map(); // index -> tile
    this.headers = new Map(); // section -> element
    this.data = { ids: [], shapes: [], sections: [], favorites: new Set() };
    this.width = 0;
    this.focusIndex = 0;
    this.lastPicked = null;
    this.rowHeight = Prefs.get('rowHeight');
    this.frame = 0;
    this.lastTop = 0;

    this.onScroll = () => { if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.update(); }); };
    scroller.addEventListener('scroll', this.onScroll, { passive: true });
    this.resize = new ResizeObserver(() => {
      const w = this.canvas.clientWidth;
      if (!w) return; // hidden
      if (w !== this.width) this.relayout(); else this.update();
    });
    this.resize.observe(this.canvas);
    this.resize.observe(scroller);
    this.canvas.addEventListener('click', (e) => this.clicked(e));
    this.canvas.addEventListener('keydown', (e) => this.key(e));
    if (options.onReorder) this.enableDrag();
    Selection.onChange(() => this.paintSelection());
  }

  setData({ ids, shapes, favorites = [], sections }, { anchor = null } = {}) {
    this.data = { ids, shapes, favorites: new Set(favorites), sections: sections || [{ count: ids.length }] };
    this.indexes = null;
    this.lastPicked = null;
    this.focusIndex = 0;
    this.clear();
    this.relayout(anchor);
  }

  clear() {
    for (const t of this.live.values()) this.drop(t);
    for (const h of this.headers.values()) h.remove();
    this.live.clear();
    this.headers.clear();
  }

  indexOf(id) {
    if (!this.indexes) this.indexes = new Map(this.data.ids.map((v, i) => [v, i]));
    const i = this.indexes.get(id);
    return i === undefined ? -1 : i;
  }

  /* ------------------------------- arithmetic ------------------------------ */

  relayout(anchor = this.anchor()) {
    const width = this.canvas.clientWidth;
    if (!width) return;
    this.width = width;
    const { ids, shapes, sections } = this.data;
    const target = this.rowHeight;
    const headerH = this.options.header ? 68 : 0;
    const max = ids.length + sections.length + 1;
    this.rowFrom = new Int32Array(max);
    this.rowTop = new Float64Array(max);
    this.rowH = new Float32Array(max);
    this.sectionTop = new Float64Array(sections.length + 1);
    this.sectionFrom = new Int32Array(sections.length + 1);
    let row = 0;
    let y = 0;
    let at = 0;
    sections.forEach((s, si) => {
      this.sectionTop[si] = y;
      this.sectionFrom[si] = at;
      y += headerH;
      const end = at + s.count;
      while (at < end) {
        // Take photos until the row would come out lower than wanted, then keep
        // whichever of the two endings is closer to the wanted height.
        let sum = 0;
        let i = at;
        let h = Infinity;
        while (i < end) {
          sum += shapes[i] / 100;
          i++;
          h = (width - GAP * (i - at - 1)) / sum;
          if (h <= target) break;
        }
        if (h <= target && i - at > 1) {
          const without = (width - GAP * (i - at - 2)) / (sum - shapes[i - 1] / 100);
          if (without - target < target - h && without <= target * 1.5) { i--; h = without; }
        }
        // A last row that isn't full keeps the normal height and ends early.
        if (i === end && h > target * 1.25) h = target;
        this.rowFrom[row] = at;
        this.rowTop[row] = y;
        this.rowH[row] = h;
        row++;
        y += h + GAP;
        at = i;
      }
      y += headerH ? 20 : 0;
    });
    this.rows = row;
    this.rowFrom[row] = ids.length;
    this.sectionTop[sections.length] = y;
    this.sectionFrom[sections.length] = ids.length;
    this.height = y;
    this.canvas.style.height = `${Math.ceil(y)}px`;
    if (anchor) this.restore(anchor);
    this.placed = null; // every tile moves
    this.update();
  }

  offset() { return this.canvas.offsetTop; }
  rowOf(index) { return lastAtMost(this.rowFrom, index, this.rows); }
  /** The photo at a height on screen, and how far its row is from that height. */
  anchor(clientY) {
    if (!this.rows || !this.data.ids.length) return null;
    const box = this.scroller.getBoundingClientRect();
    const at = clientY === undefined ? 0 : clientY - box.top;
    if (clientY === undefined && this.scroller.scrollTop < this.offset()) return null; // still at the very top
    const y = this.scroller.scrollTop - this.offset() + at;
    const row = lastAtMost(this.rowTop, Math.max(0, y), this.rows);
    return { id: this.data.ids[this.rowFrom[row]], from: y - this.rowTop[row], at };
  }
  restore({ id, from = 0, at = 0 }) {
    const i = this.indexOf(id);
    if (i < 0) { this.scroller.scrollTop = 0; return; }
    const row = this.rowOf(i);
    this.scroller.scrollTop = this.rowTop[row] + Math.min(from, this.rowH[row]) + this.offset() - at;
  }
  /** First photo at the top edge of the view. */
  topIndex() {
    if (!this.rows) return 0;
    return this.rowFrom[lastAtMost(this.rowTop, Math.max(0, this.scroller.scrollTop - this.offset() + hereLine(this.scroller)), this.rows)];
  }
  yOf(index) { return this.rows ? this.rowTop[this.rowOf(index)] : 0; }
  scrollToIndex(index, { center = false } = {}) {
    if (!this.rows) return;
    const row = this.rowOf(index);
    const section = lastAtMost(this.sectionFrom, index, this.data.sections.length);
    const first = this.sectionFrom[section] === this.rowFrom[row];
    const y = first && !center ? this.sectionTop[section] : this.rowTop[row] - (center ? (this.scroller.clientHeight - this.rowH[row]) / 2 : 0);
    this.scroller.scrollTop = y + this.offset();
  }

  /** Change the photo size while the photo under the pointer stays where it is. */
  setRowHeight(h, clientY) {
    const next = Math.round(Math.max(90, Math.min(360, h)));
    if (next === this.rowHeight) return;
    const anchor = this.anchor(clientY);
    this.rowHeight = next;
    this.relayout(anchor);
  }

  /* -------------------------------- drawing -------------------------------- */

  update() {
    if (!this.rows || !this.canvas.clientWidth) { if (!this.rows) this.clear(); return; }
    const top = this.scroller.scrollTop - this.offset();
    const view = this.scroller.clientHeight;
    const first = lastAtMost(this.rowTop, Math.max(0, top - OVERSCAN), this.rows);
    const last = lastAtMost(this.rowTop, Math.max(0, top + view + OVERSCAN), this.rows);
    const from = this.rowFrom[first];
    const to = this.rowFrom[last + 1];
    // Racing past: draw the frames now and fetch pictures once the view settles.
    const racing = Math.abs(top - this.lastTop) > view * 1.5;
    this.lastTop = top;
    clearTimeout(this.settle);

    const moved = this.placed === null;
    for (const [i, t] of this.live) if (i < from || i >= to) { this.drop(t); this.live.delete(i); }
    const upwards = this.live.size > 0 && from < Math.min(...this.live.keys());
    const fresh = document.createDocumentFragment();
    for (let row = first; row <= last; row++) {
      let x = 0;
      const h = this.rowH[row];
      for (let i = this.rowFrom[row]; i < this.rowFrom[row + 1]; i++) {
        const w = (this.data.shapes[i] / 100) * h;
        let t = this.live.get(i);
        if (!t) { t = this.tile(i); this.live.set(i, t); fresh.append(t); t.w = 0; }
        if (moved || !t.w) {
          t.style.cssText = `width:${w.toFixed(2)}px;height:${h.toFixed(2)}px;transform:translate(${x.toFixed(2)}px,${this.rowTop[row].toFixed(2)}px)`;
          t.w = w;
        }
        x += w + GAP;
      }
    }
    if (this.options.header) this.updateHeaders(top, view, moved, fresh);
    // Keep the page in reading order, for screen readers and the Tab key.
    if (upwards) this.canvas.prepend(fresh); else this.canvas.append(fresh);
    this.placed = true;
    if (racing) this.settle = setTimeout(() => this.load(), 90); else this.load();
    if (this.options.onScroll) this.options.onScroll(this);
  }

  updateHeaders(top, view, moved, fresh) {
    const n = this.data.sections.length;
    const a = lastAtMost(this.sectionTop, Math.max(0, top - OVERSCAN), n);
    const b = lastAtMost(this.sectionTop, Math.max(0, top + view + OVERSCAN), n);
    for (const [s, h] of this.headers) if (s < a || s > b) { h.remove(); this.headers.delete(s); }
    for (let s = a; s <= b; s++) {
      let h = this.headers.get(s);
      const isNew = !h;
      if (isNew) {
        h = el('div', 'section-head');
        h.append(...[].concat(this.options.header(this.data.sections[s], s)));
        const pick = button('Select all of these', { ic: 'check', cls: 'tile-check', iconOnly: true });
        pick.dataset.section = s;
        h.prepend(pick);
        this.headers.set(s, h);
        fresh.append(h);
        this.paintHeader(s, h);
      }
      if (isNew || moved) h.style.transform = `translateY(${this.sectionTop[s]}px)`;
    }
  }

  tile(i) {
    const id = this.data.ids[i];
    const t = el('div', 'tile');
    t.dataset.id = id;
    t.index = i;
    t.tabIndex = i === this.focusIndex ? 0 : -1;
    t.setAttribute('role', 'button');
    t.setAttribute('aria-label', `Photo${this.dayOf(i) ? `, ${fmtDay(this.dayOf(i))}` : ` ${i + 1}`}`);
    const img = el('img');
    img.decoding = 'async';
    img.alt = '';
    img.draggable = false;
    img.onload = () => t.classList.add('loaded');
    img.onerror = () => { if (img.getAttribute('src')) t.classList.add('failed'); };
    const check = el('span', 'tile-check', icon('check'));
    t.append(img, check);
    if (this.data.favorites.has(id)) t.append(el('span', 'tile-heart', icon('heart')));
    if (this.options.onReorder) t.draggable = true;
    this.paintTile(t, id);
    return t;
  }

  load() {
    for (const t of this.live.values()) {
      const img = t.firstChild;
      if (img.getAttribute('src')) continue;
      img.src = API.thumb(t.dataset.id, t.w * devicePixelRatio > 560 ? 'PREVIEW' : 'GRID');
    }
  }
  /** Remove a tile and stop its picture if it is still loading. */
  drop(t) { const img = t.firstChild; if (!t.classList.contains('loaded')) img.removeAttribute('src'); t.remove(); }

  sectionOf(index) { return lastAtMost(this.sectionFrom, index, this.data.sections.length); }
  /** The day a photo was taken, "2024-03-05", or null in lists without dates. */
  dayOf(index) {
    const s = this.sectionOf(index);
    const { days } = this.data.sections[s] || {};
    if (!days) return null;
    let left = index - this.sectionFrom[s];
    for (const [day, n] of days) { if (left < n) return day; left -= n; }
    return days.length ? days[days.length - 1][0] : null;
  }

  /* ------------------------------- interaction ------------------------------ */

  paintTile(t, id) {
    const on = Selection.has(id);
    t.classList.toggle('selected', on);
    if (Selection.size) t.setAttribute('aria-pressed', String(on)); else t.removeAttribute('aria-pressed');
  }
  paintHeader(s, h) {
    const on = Selection.size > 0 && Selection.hasAll(this.idsOfSection(s));
    h.classList.toggle('selected', on);
    h.firstChild.setAttribute('aria-pressed', String(on));
  }
  paintSelection() {
    this.canvas.classList.toggle('selecting', Selection.size > 0);
    for (const t of this.live.values()) this.paintTile(t, Number(t.dataset.id));
    for (const [s, h] of this.headers) this.paintHeader(s, h);
    if (!Selection.size) this.lastPicked = null;
  }
  setFavorite(ids, on) {
    for (const id of ids) {
      if (on) this.data.favorites.add(id); else this.data.favorites.delete(id);
      const t = this.live.get(this.indexOf(id));
      if (!t) continue;
      const heart = $('.tile-heart', t);
      if (heart && !on) heart.remove();
      if (!heart && on) t.append(el('span', 'tile-heart', icon('heart')));
    }
  }
  idsOfSection(s) { return this.data.ids.slice(this.sectionFrom[s], this.sectionFrom[s + 1]); }

  pick(index, range) {
    if (range && this.lastPicked !== null) {
      const [a, b] = [this.lastPicked, index].sort((x, y) => x - y);
      Selection.set(this.data.ids.slice(a, b + 1), true);
    } else Selection.toggle(this.data.ids[index]);
    this.lastPicked = index;
  }

  clicked(e) {
    const headCheck = e.target.closest('.section-head > .tile-check');
    if (headCheck) {
      const list = this.idsOfSection(Number(headCheck.dataset.section));
      Selection.set(list, !Selection.hasAll(list));
      return;
    }
    const t = e.target.closest('.tile');
    if (!t) return;
    this.setFocus(t.index, false);
    if (e.shiftKey || e.ctrlKey || e.metaKey || Selection.size || e.target.closest('.tile-check')) this.pick(t.index, e.shiftKey);
    else this.options.onOpen(this.data.ids[t.index], this.data.ids);
  }

  setFocus(index, focus = true) {
    const old = this.live.get(this.focusIndex);
    if (old) old.tabIndex = -1;
    this.focusIndex = index;
    const row = this.rowOf(index);
    const y = this.rowTop[row] + this.offset();
    if (focus) {
      if (y < this.scroller.scrollTop + 8) this.scroller.scrollTop = y - 80;
      else if (y + this.rowH[row] > this.scroller.scrollTop + this.scroller.clientHeight) this.scroller.scrollTop = y + this.rowH[row] - this.scroller.clientHeight + 80;
      this.update();
    }
    const t = this.live.get(index);
    if (t) { t.tabIndex = 0; if (focus) t.focus({ preventScroll: true }); }
  }

  key(e) {
    const t = e.target.closest('.tile');
    if (!t) return;
    const i = t.index;
    const row = this.rowOf(i);
    const across = (r) => { // the photo in another row closest to straight above or below
      if (r < 0 || r >= this.rows) return i;
      const middle = (n, rr) => { let x = 0; for (let k = this.rowFrom[rr]; k < n; k++) x += this.data.shapes[k] * this.rowH[rr] / 100 + GAP; return x + this.data.shapes[n] * this.rowH[rr] / 200; };
      const want = middle(i, row);
      let best = this.rowFrom[r];
      for (let k = best; k < this.rowFrom[r + 1]; k++) if (Math.abs(middle(k, r) - want) < Math.abs(middle(best, r) - want)) best = k;
      return best;
    };
    const to = { ArrowLeft: i - 1, ArrowRight: i + 1, ArrowUp: across(row - 1), ArrowDown: across(row + 1), Home: 0, End: this.data.ids.length - 1 }[e.key];
    if (to !== undefined) {
      e.preventDefault();
      if (to < 0 || to >= this.data.ids.length) return;
      if (e.shiftKey && this.lastPicked === null) this.lastPicked = i;
      this.setFocus(to);
      if (e.shiftKey) { const from = this.lastPicked; this.pick(to, true); this.lastPicked = from; }
    } else if (e.key === 'Enter') { e.preventDefault(); this.options.onOpen(this.data.ids[i], this.data.ids); }
    else if (e.key === ' ') { e.preventDefault(); this.pick(i, e.shiftKey); }
  }

  enableDrag() {
    let dragged = null;
    const mark = (t) => { for (const x of this.canvas.querySelectorAll('.drop-before')) if (x !== t) x.classList.remove('drop-before'); if (t) t.classList.add('drop-before'); };
    this.canvas.addEventListener('dragstart', (e) => {
      const t = e.target.closest('.tile');
      if (!t) return;
      dragged = Number(t.dataset.id);
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(dragged));
    });
    this.canvas.addEventListener('dragover', (e) => { const t = e.target.closest('.tile'); if (dragged && t) { e.preventDefault(); mark(t); } });
    this.canvas.addEventListener('dragend', () => { dragged = null; mark(null); });
    this.canvas.addEventListener('drop', (e) => {
      const t = e.target.closest('.tile');
      mark(null);
      if (!dragged || !t) return;
      e.preventDefault();
      if (Number(t.dataset.id) !== dragged) this.options.onReorder(dragged, Number(t.dataset.id));
      dragged = null;
    });
  }
}

/** Equal cards in columns, virtualized the same way. new CardGrid(scroller, { render(item) }) */
class CardGrid {
  constructor(scroller, { render, onScroll, minWidth = 270, below = 74 }) {
    Object.assign(this, { scroller, render, onScroll, minWidth, below, items: [], live: new Map(), frame: 0 });
    this.canvas = el('div', 'card-canvas');
    scroller.append(this.canvas);
    scroller.addEventListener('scroll', () => { if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.update(); }); }, { passive: true });
    this.resize = new ResizeObserver(() => this.relayout());
    this.resize.observe(this.canvas);
    this.resize.observe(scroller);
  }
  setItems(items) {
    this.items = items;
    this.clear();
    this.relayout();
  }
  clear() { for (const c of this.live.values()) c.remove(); this.live.clear(); }
  relayout() {
    const width = this.canvas.clientWidth;
    if (!width) return;
    const gap = 20;
    this.columns = Math.max(1, Math.floor((width + gap) / (this.minWidth + gap)));
    this.cardW = (width - gap * (this.columns - 1)) / this.columns;
    this.rowH = this.cardW * 0.7 + this.below;
    this.gap = gap;
    this.canvas.style.height = `${Math.ceil(this.items.length / this.columns) * this.rowH}px`;
    for (const [i, c] of this.live) this.place(i, c);
    this.update();
  }
  place(i, c) {
    c.style.cssText = `width:${this.cardW}px;transform:translate(${(i % this.columns) * (this.cardW + this.gap)}px,${Math.floor(i / this.columns) * this.rowH}px)`;
  }
  offset() { return this.canvas.offsetTop; }
  topIndex() { return Math.min(this.items.length - 1, Math.max(0, Math.floor((this.scroller.scrollTop - this.offset() + hereLine(this.scroller) + 20) / this.rowH)) * this.columns); }
  yOf(i) { return Math.floor(i / this.columns) * this.rowH; }
  scrollToIndex(i) { this.scroller.scrollTop = this.yOf(i) + this.offset(); }
  update() {
    if (!this.canvas.clientWidth || !this.columns) return;
    const top = this.scroller.scrollTop - this.offset();
    const from = Math.max(0, Math.floor((top - OVERSCAN) / this.rowH)) * this.columns;
    const to = Math.min(this.items.length, (Math.floor((top + this.scroller.clientHeight + OVERSCAN) / this.rowH) + 1) * this.columns);
    for (const [i, c] of this.live) if (i < from || i >= to) { c.remove(); this.live.delete(i); }
    for (let i = from; i < to; i++) {
      if (this.live.has(i)) continue;
      const c = this.render(this.items[i], i);
      c.classList.add('card-slot');
      this.place(i, c);
      this.live.set(i, c);
      this.canvas.append(c);
    }
    if (this.onScroll) this.onScroll(this);
  }
}

/**
 * The time ruler: one mark per month, longer where more photos were taken, with the
 * years beside it. Dragging it moves through the library.
 *
 *   ruler.set([{ month: '2024-03', count, y }], height)   y, height in grid pixels
 */
class TimeRuler {
  constructor(host, { onSeek }) {
    this.host = host;
    this.marks = [];
    host.innerHTML = '<canvas aria-hidden="true"></canvas><div class="ruler-years"></div><div class="ruler-here"></div><div class="ruler-tip"></div>';
    host.setAttribute('aria-hidden', 'true'); // the date menu does the same for the keyboard
    const at = (e) => { const b = host.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientY - b.top - 10) / (b.height - 20))); };
    const tip = (f) => {
      const m = this.monthAt(f);
      const t = $('.ruler-tip', host);
      if (!m) return;
      t.textContent = fmtMonth(`${m.month}-01`);
      t.style.top = `${10 + f * (host.clientHeight - 20)}px`;
    };
    let dragging = false;
    host.addEventListener('pointerdown', (e) => { dragging = true; host.setPointerCapture(e.pointerId); host.classList.add('active'); tip(at(e)); onSeek(at(e)); });
    host.addEventListener('pointermove', (e) => { tip(at(e)); if (dragging) onSeek(at(e)); });
    const end = () => { dragging = false; host.classList.remove('active'); };
    host.addEventListener('pointerup', end);
    host.addEventListener('pointercancel', end);
    new ResizeObserver(() => this.draw()).observe(host);
  }
  monthAt(f) { return this.marks.length ? this.marks[lastAtMost(this.marks.map((m) => m.y), f * this.height)] : null; }
  set(marks, height) { this.marks = marks; this.height = Math.max(1, height); this.draw(); }
  here(f) { $('.ruler-here', this.host).style.transform = `translateY(${10 + Math.max(0, Math.min(1, f)) * (this.host.clientHeight - 20)}px)`; }
  draw() {
    const h = this.host.clientHeight;
    const w = this.host.clientWidth;
    if (!h) return;
    const c = $('canvas', this.host);
    c.width = w * devicePixelRatio;
    c.height = h * devicePixelRatio;
    const g = c.getContext('2d');
    g.scale(devicePixelRatio, devicePixelRatio);
    g.fillStyle = getComputedStyle(this.host).color;
    const most = Math.max(1, ...this.marks.map((m) => m.count));
    const years = $('.ruler-years', this.host);
    years.innerHTML = '';
    let lastLabel = -100;
    let lastYear = null;
    let lastMark = -10;
    for (const m of this.marks) {
      const y = 10 + (m.y / this.height) * (h - 20);
      if (y - lastMark >= 2) { // closer marks would only blur together
        const len = 4 + 16 * Math.sqrt(m.count / most);
        g.fillRect(w - len, Math.round(y), len, 1);
        lastMark = y;
      }
      const year = m.month.slice(0, 4);
      if (year !== lastYear && y - lastLabel >= 18) {
        const label = el('span', '', year);
        label.style.top = `${y}px`;
        years.append(label);
        lastLabel = y;
      }
      lastYear = year;
    }
  }
}
