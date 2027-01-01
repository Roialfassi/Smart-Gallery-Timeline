'use strict';

/*
 * Two similar shots side by side. Zooming or moving one does the same to the other, so that
 * the same face or leaf can be compared. Positions are parts of the picture, not pixels, which
 * keeps the two in step when their sizes differ.
 */
const Compare = (function () {
  const MOST = 12;

  /** `group` as in Review; `done()` runs after something was decided. */
  function open(group, done) {
    const ids = group.ids;
    const pair = [group.best || ids[0], ids.find((id) => id !== (group.best || ids[0]))];
    let zoom = 1;
    let cx = 0.5;
    let cy = 0.5;
    let best = group.best;
    let changed = false;
    const body = el('div', 'compare', '<div class="compare-panes"></div><div class="compare-strip" role="listbox" aria-label="Shots to compare"></div>');
    const d = dialog({ title: 'Compare', cls: 'compare-dialog', body, onClose: () => { if (changed) done(); } });
    const reset = button('Whole picture', { cls: 'btn btn-small', run: () => { zoom = 1; cx = cy = 0.5; place(); } });
    const level = el('output', 'muted');
    const hint = el('span', 'muted small', 'Scroll to zoom, drag to move. Arrow keys change the right photo.');
    const tools = el('div', 'row compare-tools');
    tools.append(button('Zoom out', { ic: 'minus', cls: 'icon-btn', iconOnly: true, run: () => by(1 / 1.6) }), level, button('Zoom in', { ic: 'plus', cls: 'icon-btn', iconOnly: true, run: () => by(1.6) }), reset, hint);
    body.prepend(tools);
    const panes = pair.map((_, side) => pane(side));
    $('.compare-panes', body).append(...panes.map((p) => p.root));

    function pane(side) {
      const root = el('figure', 'compare-pane', '<div class="compare-view"><img alt="" draggable="false" /></div><figcaption></figcaption>');
      const view = $('.compare-view', root);
      const img = $('img', root);
      view.addEventListener('wheel', (e) => {
        e.preventDefault();
        const box = view.getBoundingClientRect();
        by(Math.exp(-e.deltaY / 400), (e.clientX - box.left) / box.width - 0.5, (e.clientY - box.top) / box.height - 0.5, side);
      }, { passive: false });
      view.addEventListener('dblclick', (e) => { const box = view.getBoundingClientRect(); if (zoom > 1.01) { zoom = 1; cx = cy = 0.5; place(); } else by(4, (e.clientX - box.left) / box.width - 0.5, (e.clientY - box.top) / box.height - 0.5, side); });
      view.addEventListener('pointerdown', (e) => {
        view.setPointerCapture(e.pointerId);
        let last = [e.clientX, e.clientY];
        const move = (m) => { const f = fit(side); cx -= (m.clientX - last[0]) / (f.w * zoom); cy -= (m.clientY - last[1]) / (f.h * zoom); last = [m.clientX, m.clientY]; place(); };
        const up = () => { view.removeEventListener('pointermove', move); view.removeEventListener('pointerup', up); view.removeEventListener('pointercancel', up); };
        view.addEventListener('pointermove', move);
        view.addEventListener('pointerup', up);
        view.addEventListener('pointercancel', up);
      });
      img.addEventListener('load', place);
      return { root, view, img, id: null };
    }
    /** Size of a picture that just fits its pane. */
    function fit(side) {
      const { view, img } = panes[side];
      const r = (img.naturalWidth || 3) / (img.naturalHeight || 2);
      const w = Math.min(view.clientWidth, view.clientHeight * r);
      return { w, h: w / r };
    }
    /** Zoom, keeping the spot at (dx, dy) from the middle of the pane where it is. */
    function by(f, dx = 0, dy = 0, side = 0) {
      const next = Math.max(1, Math.min(MOST, zoom * f));
      const { w, h } = fit(side);
      const { clientWidth: vw, clientHeight: vh } = panes[side].view;
      cx += (dx * vw / w) * (1 / zoom - 1 / next);
      cy += (dy * vh / h) * (1 / zoom - 1 / next);
      zoom = next;
      place();
    }
    function place() {
      if (zoom === 1) cx = cy = 0.5;
      cx = Math.max(0, Math.min(1, cx));
      cy = Math.max(0, Math.min(1, cy));
      panes.forEach((p, side) => {
        const { w, h } = fit(side);
        Object.assign(p.img.style, { width: `${w}px`, height: `${h}px`, transform: `translate(${(p.view.clientWidth - w * zoom) / 2 + (0.5 - cx) * w * zoom}px, ${(p.view.clientHeight - h * zoom) / 2 + (0.5 - cy) * h * zoom}px) scale(${zoom})` });
        p.view.classList.toggle('zoomed', zoom > 1);
      });
      level.textContent = `${Math.round(zoom * 100)}%`;
      reset.disabled = zoom === 1;
    }
    async function draw() {
      panes.forEach((p, side) => {
        const id = pair[side];
        if (p.id !== id) { p.id = id; p.img.src = API.thumb(id, 'PREVIEW'); const full = new Image(); full.onload = () => { if (p.id === id) p.img.src = full.src; }; full.src = API.display(id); }
        const cap = $('figcaption', p.root);
        cap.innerHTML = '';
        cap.append(id === best ? el('strong', 'compare-best', `${icon('check')}Best`) : button('Make this the best', { cls: 'btn btn-small', run: attempt(async () => {
          await API.post('/api/suggestions/pick', { best: id, ids, suggested: group.best, kind: group.kind });
          best = id;
          changed = true;
          draw();
        }) }), el('span', 'muted compare-facts'));
        API.get(`/api/photos/${id}/quality`).then((q) => { if (p.id === id) $('.compare-facts', cap).textContent = [q.quality === null || q.quality === undefined ? '' : `Technical quality ${q.quality} of 100`, q.protected ? 'protected' : ''].filter(Boolean).join(', '); }).catch(() => {});
        if (ids.length > 2) cap.append(button('Doesn’t belong here', { cls: 'link', run: attempt(async () => { await API.post('/api/suggestions/apart', { ids, out: id, kind: group.kind }); changed = true; d.close(); toast('It won’t be put with these again', false, { label: 'Undo', run: attempt(async () => { await API.post('/api/suggestions/apart', { ids, out: id, undo: true }); done(); }) }); }) }));
      });
      const strip = $('.compare-strip', body);
      strip.innerHTML = '';
      if (ids.length > 2) {
        ids.forEach((id, i) => {
          const b = button(`Shot ${i + 1}`, { cls: 'pick', iconOnly: true, run: () => { if (id !== pair[0]) { pair[1] = id; draw(); } } });
          b.setAttribute('role', 'option');
          b.setAttribute('aria-selected', String(pair.includes(id)));
          b.append(picture(API.thumb(id)));
          strip.append(b);
        });
      }
      place();
    }
    d.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (step) {
        e.preventDefault();
        const rest = ids.filter((id) => id !== pair[0]);
        pair[1] = rest[(rest.indexOf(pair[1]) + step + rest.length) % rest.length];
        draw();
      } else if (e.key === '+' || e.key === '=') by(1.6); else if (e.key === '-') by(1 / 1.6);
    });
    new ResizeObserver(place).observe(panes[0].view);
    draw();
    return d;
  }
  return { open };
})();
