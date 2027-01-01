'use strict';

/* One photo, as large as the window allows, with everything known about it at the side. */
const Viewer = (function () {
  // How a date without EXIF was estimated (see metadata.fallbackDate).
  const DATE_SOURCE_NOTE = {
    'exif-modified': 'Estimated from when the file was edited',
    filename: 'Estimated from the file name',
    file: 'Estimated from the file date',
    user: 'Said by you',
    'user-day': 'Said by you',
    'user-month': 'Said by you',
    'user-year': 'Said by you',
    'user-none': 'You said this date is wrong',
  };
  let root;
  let img;
  let ids = [];
  let index = 0;
  let seq = 0; // bumped on every open/page/close; late answers are dropped
  let map = null;
  let detail = null;
  let loading = null; // the request for it
  let onLeave = null;
  let shown = false;
  let byKey = false; // opened from the keyboard, so the focus is worth showing afterwards
  let zoom = 1;
  let pan = [0, 0];
  let opener = null;
  let leaving = null; // finishes a closing that is still on its way

  function build() {
    if (root) return;
    root = $('#viewer');
    root.tabIndex = -1;
    root.innerHTML = `<div class="viewer-stage"><img alt="" draggable="false" /></div><div class="viewer-bar"></div>
      <aside class="viewer-panel" id="viewerPanel" aria-label="Photo details"></aside>`;
    img = $('.viewer-stage img', root);
    const bar = $('.viewer-bar', root);
    const now = () => ids[index];
    build.heart = button('Favorite', { ic: 'heart', cls: 'icon-btn', iconOnly: true, title: 'Favorite (F)', run: () => toggleFavorite() });
    build.info = button('Details', { ic: 'info', cls: 'icon-btn', iconOnly: true, title: 'Details (I)', run: () => toggleInfo() });
    const more = button('More', { ic: 'more', cls: 'icon-btn', iconOnly: true, run: () => menu(more, [
      { label: 'Slideshow from here', ic: 'play', run: () => { const list = ids.slice(index); close(true); Actions.play({ ids: list, title: photosText(list.length) }); } },
      detail && detail.latitude != null && { label: 'Show on map', ic: 'map', run: () => { const id = now(); close(true); Actions.showOnMap({ ids: [id], title: 'one photo' }); } },
      { label: 'Say where or when it was taken…', ic: 'pin', run: () => sayWhere() },
      { label: 'Export a copy…', ic: 'copy', run: () => Actions.exportCopies([now()]) },
      window.sgtNative && detail && { label: 'Show in folder', ic: 'folder', run: attempt(() => window.sgtNative.showItemInFolder(detail.file_path)) },
      '-',
      { label: 'Never show on Home', ic: 'hide', run: attempt(async () => { await API.post('/api/memories/hide', { kind: 'photo', key: now() }); Home.stale(); toast('This photo won’t appear on Home'); }) },
      { label: 'Hide from library', ic: 'hide', note: 'File is untouched', run: () => { const id = now(); close(true); Actions.hideFromLibrary([id]); } },
    ]) });
    bar.append(button('Close', { ic: 'close', cls: 'icon-btn', iconOnly: true, title: 'Close (Esc)', run: () => close() }), el('span', 'viewer-count'), el('span', 'spacer'),
      build.heart, button('Add to album', { ic: 'album', cls: 'icon-btn', iconOnly: true, run: () => Actions.addToAlbum([now()]) }), build.info, more);
    build.prev = button('Previous photo', { ic: 'left', cls: 'viewer-nav prev', iconOnly: true, run: () => page(-1) });
    build.next = button('Next photo', { ic: 'right', cls: 'viewer-nav next', iconOnly: true, run: () => page(1) });
    $('.viewer-stage', root).append(build.prev, build.next);
    zooming();
    root.addEventListener('close', () => { if (root.open) return; keepToast(root); if (shown) { shown = false; clean(); } const now = document.activeElement; // this event comes late: the search box may have been clicked
      if (opener && opener.isConnected && (!now || now === document.body || root.contains(now))) opener.focus({ preventScroll: true }); });
    root.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
    // The back button of a mouse, and Alt+Left, close the photo rather than leave the page under it.
    for (const type of ['mousedown', 'mouseup']) window.addEventListener(type, (e) => { if (e.button !== 3 || !shown) return; e.preventDefault(); e.stopPropagation(); if (type === 'mouseup') close(); }, true);
    root.addEventListener('keydown', (e) => {
      if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); close(); return; }
      // While typing a tag, arrows move the cursor and Esc leaves the box.
      if (e.target.closest('input, textarea, select')) { if (e.key === 'Escape') { e.preventDefault(); e.target.blur(); } return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const act = { ArrowLeft: () => page(-1), ArrowRight: () => page(1), f: toggleFavorite, i: toggleInfo, Home: () => go(0), End: () => go(ids.length - 1), Escape: () => close() }[e.key.length === 1 ? e.key.toLowerCase() : e.key];
      if (act) { e.preventDefault(); act(); }
    });
  }

  function transform() { img.style.transform = zoom === 1 ? '' : `translate(${pan[0]}px,${pan[1]}px) scale(${zoom})`; img.classList.toggle('zoomed', zoom > 1); }
  function zooming() {
    const stage = $('.viewer-stage', root);
    const to = (z, x, y) => { // keep the point under the pointer in place
      const next = Math.max(1, Math.min(8, z));
      const b = stage.getBoundingClientRect();
      const [cx, cy] = [x - b.left - b.width / 2, y - b.top - b.height / 2];
      pan = next === 1 ? [0, 0] : [cx - ((cx - pan[0]) * next) / zoom, cy - ((cy - pan[1]) * next) / zoom];
      zoom = next;
      transform();
    };
    stage.addEventListener('wheel', (e) => { e.preventDefault(); to(zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2), e.clientX, e.clientY); }, { passive: false });
    img.addEventListener('dblclick', (e) => to(zoom > 1 ? 1 : 2.5, e.clientX, e.clientY));
    img.addEventListener('pointerdown', (e) => { if (zoom === 1) return; const from = [e.clientX - pan[0], e.clientY - pan[1]]; img.setPointerCapture(e.pointerId); img.onpointermove = (m) => { pan = [m.clientX - from[0], m.clientY - from[1]]; transform(); }; });
    img.addEventListener('pointerup', () => { img.onpointermove = null; });
    stage.addEventListener('click', (e) => { if (e.target === stage) close(); });
  }

  function toggleInfo() { Prefs.set('viewerInfo', !Prefs.get('viewerInfo')); layout(); }
  function layout() { const on = Prefs.get('viewerInfo'); root.classList.toggle('with-info', on); build.info.setAttribute('aria-pressed', String(on)); if (on && detail) drawPanel(detail); }
  const toggleFavorite = attempt(async () => { const d = detail || await loading; if (!d) return; const on = await Actions.favorite([d.id], !d.favorite); d.favorite = on ? 1 : 0; if (d === detail) drawHeart(); });
  function drawHeart() { build.heart.setAttribute('aria-pressed', String(!!(detail && detail.favorite))); }

  const sayWhere = () => { const id = ids[index]; close(true); Actions.tag({ ids: [id], title: 'one photo' }); };

  /* -------------------------------- To and from the thumbnail ------------------------------- */

  const MS = 260;
  const EASE = 'cubic-bezier(.2, .8, .2, 1)';
  const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  /** The thumbnail of a photo on the page behind, if it can be seen. */
  function thumbOf(id) {
    const all = [...document.querySelectorAll(`.view:not([hidden]) .tile[data-id="${id}"], .view:not([hidden]) [data-photo="${id}"]`)];
    if (opener && all.includes(opener)) all.unshift(opener);
    else if (opener && opener.matches('.cal-day')) all.push(opener); // a day stands for all its photos
    const page = $('main').getBoundingClientRect();
    return all.find((t) => { const b = t.getBoundingClientRect(); return b.width && b.bottom > page.top + 30 && b.top < page.bottom - 30 && b.right > page.left && b.left < page.right; }) || null;
  }
  /** How the large picture has to be moved, scaled and cut to lie exactly on a thumbnail. */
  function lying(thumb) {
    const stage = $('.viewer-stage', root).getBoundingClientRect();
    const t = thumb.getBoundingClientRect();
    const f = Math.min(stage.width / img.naturalWidth, stage.height / img.naturalHeight);
    const [w, h] = [img.naturalWidth * f, img.naturalHeight * f];
    const s = Math.max(t.width / w, t.height / h);
    const cut = (x, y, r) => `inset(${y}px ${x}px round ${r}px)`;
    return {
      small: { transform: `translate(${t.left + t.width / 2 - stage.left - stage.width / 2}px, ${t.top + t.height / 2 - stage.top - stage.height / 2}px) scale(${s})`,
        clipPath: cut((stage.width - t.width / s) / 2, (stage.height - t.height / s) / 2, 4 / s) },
      large: { transform: 'translate(0px, 0px) scale(1)', clipPath: cut((stage.width - w) / 2, (stage.height - h) / 2, 0) },
    };
  }

  async function arrive(id, mine) {
    if (still()) return;
    root.classList.add('moving');
    root.animate([{ backgroundColor: 'transparent' }, {}], { duration: MS, easing: 'ease-out' });
    for (const part of [$('.viewer-bar', root), $('#viewerPanel')]) part.animate([{ opacity: 0 }, {}], { duration: MS });
    const thumb = thumbOf(id);
    if (thumb) {
      img.style.opacity = 0;
      await img.decode().catch(() => {});
      img.style.opacity = '';
      if (mine === seq && !leaving && img.naturalWidth) { const at = lying(thumb); await img.animate([at.small, at.large], { duration: MS, easing: EASE }).finished.catch(() => {}); }
    } else await img.animate([{ opacity: 0, transform: 'scale(.96)' }, {}], { duration: MS, easing: EASE }).finished.catch(() => {});
    if (!leaving) root.classList.remove('moving');
  }

  /**
   * Put the picture back on its thumbnail while the page behind reappears. The dialog is closed
   * already, so that page can be used at once; what still moves is only a picture on top of it.
   */
  function depart(thumb) {
    keepToast(root);
    root.close();
    root.classList.add('moving', 'leaving'); // drawn, though not open: messages and keys belong to the page
    const options = { duration: MS, easing: EASE, fill: 'forwards' };
    const moves = [root.animate([{}, { backgroundColor: 'transparent' }], options)];
    for (const part of [$('.viewer-bar', root), $('#viewerPanel'), build.prev, build.next]) moves.push(part.animate([{}, { opacity: 0 }], { ...options, duration: MS / 2 }));
    if (thumb && img.naturalWidth) {
      const at = lying(thumb);
      const from = zoom > 1 ? { ...at.large, transform: img.style.transform } : at.large;
      moves.push(img.animate([from, at.small], options));
      thumb.classList.add('landing'); // empty until the picture is back in it
    } else moves.push(img.animate([{}, { opacity: 0, transform: 'scale(.96)' }], options));
    const finish = () => { if (leaving !== finish) return; leaving = null; clearTimeout(late); clean(); for (const m of moves) m.cancel(); if (thumb) thumb.classList.remove('landing'); };
    leaving = finish;
    const late = setTimeout(finish, 1200); // in case the window isn't being drawn
    Promise.all(moves.map((m) => m.finished)).then(finish, () => {});
  }

  /** Open `id`; paging follows `list`. `leave(id)` hears which photo was last on screen. */
  function open(id, list = [id], { onLeave: leave } = {}) {
    build();
    if (leaving) leaving();
    opener = document.activeElement;
    byKey = opener.matches(':focus-visible');
    shown = true;
    ids = list;
    onLeave = leave || null;
    const first = !root.open;
    if (first) { root.showModal(); root.focus(); }
    layout();
    go(Math.max(0, list.indexOf(id)));
    if (first) arrive(id, seq);
  }
  const page = (d) => go(index + d);

  async function go(i) {
    if (i < 0 || i >= ids.length) return;
    index = i;
    const id = ids[i];
    const mine = ++seq;
    zoom = 1; pan = [0, 0]; transform();
    detail = null;
    drawHeart();
    build.prev.hidden = i === 0;
    build.next.hidden = i === ids.length - 1;
    $('.viewer-count', root).textContent = ids.length > 1 ? `${num(i + 1)} of ${num(ids.length)}` : '';
    root.dataset.photoId = id;
    // The small picture is already here; the sharp one replaces it when decoded.
    img.classList.remove('failed');
    img.src = API.thumb(id);
    const sharp = new Image();
    sharp.src = API.display(id);
    sharp.decode().then(() => { if (mine === seq) img.src = sharp.src; }, () => { if (mine === seq) API.img && (img.src = API.thumb(id, 'PREVIEW')); });
    let d;
    loading = API.photo(id); // F may be pressed before it is here
    loading.catch(() => {});
    try { d = await loading; } catch (e) { if (mine === seq) toast(e.message, true); return; }
    if (mine !== seq) return;
    detail = d;
    img.alt = `${d.file_name}, ${fmtDay(localDate(d))}`;
    drawHeart();
    if (Prefs.get('viewerInfo')) drawPanel(d);
    for (const n of [i + 1, i - 1]) if (ids[n]) new Image().src = API.display(ids[n]);
  }

  const timeKnown = (d) => !['user-day', 'user-month', 'user-year'].includes(d.date_source);
  function drawPanel(d) {
    const panel = $('#viewerPanel');
    if (panel.dataset.photoId === String(d.id) && panel.childElementCount) return;
    panel.dataset.photoId = d.id;
    const row = (ic, main, sub) => (main ? `<div class="fact">${icon(ic)}<div>${main}${sub ? `<small>${sub}</small>` : ''}</div></div>` : '');
    const camera = [d.camera_make, d.camera_model].filter(Boolean).join(' ')
      .replace(/\b(OPTICAL CO\.?, ?LTD\.?|IMAGING CORP\.?|CORPORATION|COMPANY|CO\.?, ?LTD\.?)(?= |$)/gi, '').replace(/\s+/g, ' ').replace(/^(\S+) \1/i, '$1').trim();
    const place = [...new Set([d.city, COUNTRY_NAME(d.country_code)])].filter(Boolean).join(', ');
    panel.innerHTML = `
      ${row('calendar', esc(dateText(d)), `${timeKnown(d) ? `${esc(fmtTime(localDate(d)))}${d.tz_offset ? ` (UTC${esc(d.tz_offset)})` : ''}` : ''}${DATE_SOURCE_NOTE[d.date_source] ? `${timeKnown(d) ? '<br />' : ''}${DATE_SOURCE_NOTE[d.date_source]}` : ''}`)}
      ${row('pin', esc(place), d.placed && d.latitude != null ? 'Said by you' : d.latitude != null ? `${d.latitude.toFixed(5)}, ${d.longitude.toFixed(5)}` : '')}
      ${d.latitude == null || d.placed ? `<div class="fact place-fact">${d.latitude != null ? '<span class="ic"></span>' : icon('pin')}<div></div></div>` : ''}
      ${d.latitude != null ? '<div class="viewer-map"></div>' : ''}
      ${row('image', esc(d.file_name), `${d.width || '?'} × ${d.height || '?'}, ${esc((d.format || '').toUpperCase())}${d.file_size ? `, ${(d.file_size / 1048576).toFixed(1)} MB` : ''}`)}
      ${row('camera', esc(camera))}
      ${row('folder', esc(d.folder_name || ''))}
      <div class="tag-host"></div>`;
    if ($('.place-fact', panel)) $('.place-fact > div', panel).append(button(d.latitude != null ? 'Change the place' : 'Say where it was taken', { cls: 'link', run: sayWhere }));
    API.get(`/api/photos/${d.id}/quality`).then((q) => { // what the analysis thinks, and how to overrule it
      if (panel.dataset.photoId !== String(d.id)) return;
      const says = { blurry: 'Looks blurry', dark: 'Very dark', bright: 'Too bright', small: 'Small' };
      const words = q.protected ? 'Protected: never suggested as one to sort out' : (q.issues || []).map((k) => says[k]).join(', ');
      if (!words) return;
      const f = el('div', 'fact', `${icon('shield')}<div>${words}</div>`);
      f.lastElementChild.append(el('br'), button(q.protected ? 'Stop protecting' : 'It’s fine, protect it', { cls: 'link', run: () => Actions.protect([d.id], !q.protected).then(() => f.remove()) }));
      $('.tag-host', panel).before(f);
    }).catch(() => {});
    Tagging.render(d, $('.tag-host', panel));
    if (map) { map.remove(); map = null; }
    if (d.latitude == null) return;
    const mine = seq;
    setTimeout(() => {
      const host = $('.viewer-map', panel);
      if (mine !== seq || !host || !host.isConnected) return; // closed or moved on
      map = makeMap(host, { attributionControl: true, scrollWheelZoom: false }).setView([d.latitude, d.longitude], Streets.zoom(12));
      L.circleMarker([d.latitude, d.longitude], { radius: 8, color: '#fff', weight: 2.5, fillColor: cssColor('--accent-strong'), fillOpacity: 1 }).addTo(map);
    }, 60);
  }

  /** Close the photo. `at once` when something else takes the page over. */
  function close(atOnce = false) {
    if (!shown) { if (atOnce && leaving) leaving(); return; }
    seq++;
    shown = false;
    const id = ids[index];
    if (onLeave) onLeave(id); // the page behind scrolls to this photo
    const thumb = thumbOf(id);
    if (atOnce || still()) { root.close(); clean(); } else {
      for (const a of [root, img].flatMap((x) => x.getAnimations())) a.cancel();
      depart(thumb);
    }
    if (!thumb) return;
    if (!byKey) { thumb.classList.add('quiet-focus'); thumb.addEventListener('blur', () => thumb.classList.remove('quiet-focus'), { once: true }); }
    thumb.focus({ preventScroll: true });
  }
  function clean() {
    if (map) { map.remove(); map = null; }
    root.classList.remove('moving', 'leaving');
    $('#viewerPanel').innerHTML = '';
    img.style.opacity = '';
    img.removeAttribute('src');
  }
  return { open, close, isOpen: () => shown, get id() { return ids[index]; } };
})();
