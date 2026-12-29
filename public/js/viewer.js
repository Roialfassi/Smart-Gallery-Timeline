'use strict';

/* One photo, as large as the window allows, with everything known about it at the side. */
const Viewer = (function () {
  // How a date without EXIF was estimated (see metadata.fallbackDate).
  const DATE_SOURCE_NOTE = {
    'exif-modified': 'Estimated from when the file was edited',
    filename: 'Estimated from the file name',
    file: 'Estimated from the file date',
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
  let zoom = 1;
  let pan = [0, 0];
  let opener = null;

  function build() {
    if (root) return;
    root = $('#viewer');
    root.innerHTML = `<div class="viewer-stage"><img alt="" draggable="false" /></div><div class="viewer-bar"></div>
      <aside class="viewer-panel" id="viewerPanel" aria-label="Photo details"></aside>`;
    img = $('.viewer-stage img', root);
    const bar = $('.viewer-bar', root);
    const now = () => ids[index];
    build.heart = button('Favorite', { ic: 'heart', cls: 'icon-btn', iconOnly: true, title: 'Favorite (F)', run: () => toggleFavorite() });
    build.info = button('Details', { ic: 'info', cls: 'icon-btn', iconOnly: true, title: 'Details (I)', run: () => toggleInfo() });
    const more = button('More', { ic: 'more', cls: 'icon-btn', iconOnly: true, run: () => menu(more, [
      { label: 'Slideshow from here', ic: 'play', run: () => { const list = ids.slice(index); close(); Actions.play({ ids: list, title: photosText(list.length) }); } },
      detail && detail.latitude != null && { label: 'Show on map', ic: 'map', run: () => { const id = now(); close(); Actions.showOnMap({ ids: [id], title: 'one photo' }); } },
      { label: 'Export a copy…', ic: 'copy', run: () => Actions.exportCopies([now()]) },
      window.sgtNative && detail && { label: 'Show in folder', ic: 'folder', run: attempt(() => window.sgtNative.showItemInFolder(detail.file_path)) },
      '-',
      { label: 'Never show on Home', ic: 'hide', run: attempt(async () => { await API.post('/api/memories/hide', { kind: 'photo', key: now() }); Home.stale(); toast('This photo won’t appear on Home'); }) },
      { label: 'Hide from library', ic: 'hide', note: 'File is untouched', run: () => { const id = now(); close(); Actions.hideFromLibrary([id]); } },
    ]) });
    bar.append(button('Close', { ic: 'close', cls: 'icon-btn', iconOnly: true, title: 'Close (Esc)', run: close }), el('span', 'viewer-count'), el('span', 'spacer'),
      build.heart, button('Add to album', { ic: 'album', cls: 'icon-btn', iconOnly: true, run: () => Actions.addToAlbum([now()]) }), build.info, more);
    build.prev = button('Previous photo', { ic: 'left', cls: 'viewer-nav prev', iconOnly: true, run: () => page(-1) });
    build.next = button('Next photo', { ic: 'right', cls: 'viewer-nav next', iconOnly: true, run: () => page(1) });
    $('.viewer-stage', root).append(build.prev, build.next);
    zooming();
    root.addEventListener('close', () => { keepToast(root); const now = document.activeElement; // this event comes late: the search box may have been clicked
      if (opener && opener.isConnected && (!now || now === document.body || root.contains(now))) opener.focus({ preventScroll: true }); });
    root.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
    root.addEventListener('keydown', (e) => {
      // While typing a tag, arrows move the cursor and Esc leaves the box.
      if (e.target.closest('input, textarea, select')) { if (e.key === 'Escape') { e.preventDefault(); e.target.blur(); } return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const act = { ArrowLeft: () => page(-1), ArrowRight: () => page(1), f: toggleFavorite, i: toggleInfo, Home: () => go(0), End: () => go(ids.length - 1) }[e.key.length === 1 ? e.key.toLowerCase() : e.key];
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

  /** Open `id`; paging follows `list`. `leave(id)` hears which photo was last on screen. */
  function open(id, list = [id], { onLeave: leave } = {}) {
    build();
    opener = document.activeElement;
    ids = list;
    onLeave = leave || null;
    if (!root.open) root.showModal();
    layout();
    go(Math.max(0, list.indexOf(id)));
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

  function drawPanel(d) {
    const panel = $('#viewerPanel');
    if (panel.dataset.photoId === String(d.id) && panel.childElementCount) return;
    panel.dataset.photoId = d.id;
    const row = (ic, main, sub) => (main ? `<div class="fact">${icon(ic)}<div>${main}${sub ? `<small>${sub}</small>` : ''}</div></div>` : '');
    const camera = [d.camera_make, d.camera_model].filter(Boolean).join(' ').replace(/^(\S+) \1/i, '$1');
    const place = [d.city, COUNTRY_NAME(d.country_code)].filter(Boolean).join(', ');
    panel.innerHTML = `
      ${row('calendar', esc(fmtDate(localDate(d))), `${esc(fmtTime(localDate(d)))}${d.tz_offset ? ` (UTC${esc(d.tz_offset)})` : ''}${DATE_SOURCE_NOTE[d.date_source] ? `<br />${DATE_SOURCE_NOTE[d.date_source]}` : ''}`)}
      ${row('pin', esc(place), d.latitude != null ? `${d.latitude.toFixed(5)}, ${d.longitude.toFixed(5)}` : '')}
      ${d.latitude != null ? '<div class="viewer-map"></div>' : ''}
      ${row('image', esc(d.file_name), `${d.width || '?'} × ${d.height || '?'}, ${esc((d.format || '').toUpperCase())}${d.file_size ? `, ${(d.file_size / 1048576).toFixed(1)} MB` : ''}`)}
      ${row('camera', esc(camera))}
      ${row('folder', esc(d.folder_name || ''))}
      <div class="tag-host"></div>`;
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
      map = makeMap(host, { attributionControl: true, scrollWheelZoom: false }).setView([d.latitude, d.longitude], 12);
      L.circleMarker([d.latitude, d.longitude], { radius: 8, color: '#fff', weight: 2.5, fillColor: cssColor('--accent-strong'), fillOpacity: 1 }).addTo(map);
    }, 60);
  }

  function close() {
    if (!root || !root.open) return;
    seq++;
    root.close();
    if (map) { map.remove(); map = null; }
    $('#viewerPanel').innerHTML = '';
    img.removeAttribute('src');
    if (onLeave) onLeave(ids[index]);
  }
  return { open, close, isOpen: () => !!(root && root.open), get id() { return ids[index]; } };
})();
