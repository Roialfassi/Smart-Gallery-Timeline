'use strict';

/* The map at the top and the two sides of the map further down. Without this file the page still says everything. */
(function () {
  document.documentElement.classList.add('js');
  const $ = (s, from = document) => from.querySelector(s);
  const $$ = (s, from = document) => [...from.querySelectorAll(s)];
  const still = matchMedia('(prefers-reduced-motion: reduce)');

  /* --- two sides --- */
  const sides = $$('.switch button');
  const turn = (side) => {
    for (const b of sides) b.setAttribute('aria-pressed', String(b.dataset.side === side));
    for (const e of $$('[data-words], [data-picture]')) e.classList.toggle('off', (e.dataset.words || e.dataset.picture) !== side);
  };
  for (const b of sides) b.addEventListener('click', () => turn(b.dataset.side));
  turn('show');

  /* --- the map --- */
  const hero = $('.hero');
  const chart = $('.chart');
  const world = $('.world');
  const stage = $('.stage');
  const play = $('.play');
  const buttons = $$('.strip li button');
  const trips = buttons.map((b) => { const [x, y] = b.dataset.at.split(',').map(Number); return { b, x, y, zoom: Number(b.dataset.zoom) }; });
  $('.land').setAttribute('d', window.LAND || '');
  // One bent line from each trip to the next.
  $('.way').setAttribute('d', trips.slice(1).map((t, i) => { const f = trips[i]; const bend = Math.hypot(t.x - f.x, t.y - f.y) * 0.16; return `M${f.x} ${f.y}Q${(f.x + t.x) / 2} ${(f.y + t.y) / 2 - bend} ${t.x} ${t.y}`; }).join(''));
  const put = (cls) => { const e = document.createElement('div'); e.className = cls; hero.insertBefore(e, $('.top')); return e; };
  for (const t of trips) t.pin = put('pin');
  const found = new Image();
  found.className = 'found';
  found.alt = '';
  hero.insertBefore(found, $('.top'));

  let active = -1;
  let now = null; // { x, y, k }: the spot in the middle of the free part, and pixels for each unit
  let frame = 0;
  let timer = 0;

  /** The part of the map that no text covers, in pixels of the hero. */
  function room() {
    const h = hero.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    const c = chart.getBoundingClientRect();
    return { left: s.left - h.left, top: s.top - h.top, width: s.width, height: s.height, dy: c.top - h.top };
  }
  function goal() {
    const r = room();
    if (active < 0) return { x: 525, y: 366, k: Math.max(r.width / 830, 0.42) };
    const t = trips[active];
    return { x: t.x, y: t.y, k: t.zoom * Math.max(0.6, Math.min(1.25, r.width / 720)) };
  }
  function draw() {
    const r = room();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height * (active < 0 ? 0.5 : 0.68); // lower with a photo above the pin
    world.setAttribute('transform', `translate(${cx - now.x * now.k} ${cy - r.dy - now.y * now.k}) scale(${now.k})`);
    for (const [i, t] of trips.entries()) {
      const x = cx + (t.x - now.x) * now.k;
      const y = cy + (t.y - now.y) * now.k;
      t.pin.style.transform = `translate(${x}px, ${y}px)`;
      t.pin.classList.toggle('here', i === active);
      t.pin.classList.toggle('faint', x < r.left || y < r.top || y > r.top + r.height);
    }
    if (active >= 0) found.style.transform = `translate(${cx}px, ${cy}px)`;
  }
  function fly() {
    cancelAnimationFrame(frame);
    const to = goal();
    if (!now || still.matches) { now = to; draw(); found.classList.toggle('on', active >= 0); return; }
    const from = now;
    const apart = Math.hypot(to.x - from.x, to.y - from.y);
    const high = Math.min(from.k, to.k, active < 0 ? Infinity : Math.max(1.1, 330 / Math.max(apart, 1))); // up, across, and down again
    const length = 900 + Math.min(900, apart * 2);
    const start = performance.now();
    const tick = (time) => {
      const p = Math.min(1, Math.max(0, (time - start) / length));
      const e = p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2;
      const straight = Math.log(from.k) * (1 - e) + Math.log(to.k) * e;
      const dip = Math.sin(Math.PI * e) * Math.max(0, (Math.log(from.k) + Math.log(to.k)) / 2 - Math.log(high));
      now = { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, k: Math.exp(straight - dip) };
      draw();
      if (p < 1) frame = requestAnimationFrame(tick); else found.classList.toggle('on', active >= 0);
    };
    found.classList.remove('on');
    frame = requestAnimationFrame(tick);
  }
  function choose(i) {
    active = i;
    for (const [n, t] of trips.entries()) t.b.setAttribute('aria-pressed', String(n === i));
    if (i >= 0) {
      found.src = $('img', trips[i].b).src;
      const list = $('.strip ol');
      if (list.scrollWidth > list.clientWidth) list.scrollTo({ left: trips[i].b.parentElement.offsetLeft - 20, behavior: still.matches ? 'auto' : 'smooth' });
    }
    fly();
  }
  function stop() { clearTimeout(timer); timer = 0; play.textContent = 'Play'; }
  function next(i) {
    if (i >= trips.length) { stop(); choose(-1); return; }
    choose(i);
    timer = setTimeout(() => next(i + 1), 3600);
  }
  for (const [i, t] of trips.entries()) t.b.addEventListener('click', () => { stop(); choose(i === active ? -1 : i); });
  play.addEventListener('click', () => { if (timer) { stop(); return; } play.textContent = 'Pause'; next(active < 0 || active === trips.length - 1 ? 0 : active + 1); });
  play.hidden = false;
  new ResizeObserver(() => { cancelAnimationFrame(frame); now = goal(); draw(); found.classList.toggle('on', active >= 0); }).observe(hero);
}());
