'use strict';

/*
 * The slideshow. It starts from a plain list of ids, so it begins at once however many
 * photos there are; captions and places are fetched a few dozen photos ahead.
 */
const Slideshow = (function () {
  const WINDOW = 60;
  let root;
  let ids = [];
  let details = new Map();
  let at = 0;
  let playing = false;
  let timer = 0;
  let seq = 0;
  let front = 0;
  let dirty = true;
  let map = null;
  let dot = null;
  let line = null;
  let idle = 0;

  function build() {
    if (root) return;
    root = $('#view-slideshow');
    root.innerHTML = `<div class="ss-stage"><img class="ss-img" alt="" /><img class="ss-img" alt="" /><div class="ss-caption"></div><div class="ss-map"></div></div>
      <div class="ss-bar"><input type="range" class="ss-seek" min="0" value="0" aria-label="Position in the slideshow" /><div class="ss-controls"></div></div>`;
    const c = $('.ss-controls', root);
    build.play = button('Play', { ic: 'play', cls: 'icon-btn ss-play', iconOnly: true, title: 'Play or pause (Space)', run: toggle });
    build.play.id = 'ssPlay';
    const count = el('span', 'ss-count');
    count.id = 'ssCount';
    const speed = el('label', 'ss-speed', '<span></span><input type="range" min="1.5" max="8" step="0.5" aria-label="Seconds for each photo" />');
    const s = $('input', speed);
    const label = () => { $('span', speed).textContent = `${s.value} s each`; };
    s.value = Prefs.get('seconds');
    label();
    s.addEventListener('input', () => { Prefs.set('seconds', Number(s.value)); label(); if (playing) schedule(); });
    build.mapBtn = button('Map', { ic: 'map', cls: 'icon-btn needs-place', iconOnly: true, title: 'Show or hide the map', run: () => { Prefs.set('slideMap', !Prefs.get('slideMap')); drawMap(); } });
    c.append(button('Previous photo', { ic: 'left', cls: 'icon-btn', iconOnly: true, run: () => { pause(); go(at - 1); } }), build.play, button('Next photo', { ic: 'right', cls: 'icon-btn', iconOnly: true, run: () => { pause(); go(at + 1); } }),
      count, el('span', 'spacer'), speed, build.mapBtn, button('Full screen', { ic: 'full', cls: 'icon-btn', iconOnly: true, run: () => (document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen()) }));
    const video = button('Create video', { ic: 'video', cls: 'btn btn-primary', run: async () => { pause(); if (document.fullscreenElement) await document.exitFullscreen(); VideoMaker.open(scope()); } });
    video.id = 'ssVideo';
    c.append(video);
    $('.ss-seek', root).addEventListener('input', (e) => { pause(); go(Number(e.target.value), true); });
    $('.ss-stage', root).addEventListener('click', (e) => { if (!e.target.closest('.ss-map')) toggle(); });
    // Controls fade while playing and come back with the pointer.
    const wake = () => { root.classList.remove('quiet'); clearTimeout(idle); idle = setTimeout(() => { if (playing) root.classList.add('quiet'); }, 2500); };
    root.addEventListener('pointermove', wake);
    root.addEventListener('focusin', wake);
    document.addEventListener('keydown', (e) => {
      if (App.view !== 'slideshow' || Viewer.isOpen() || document.querySelector('dialog[open]') || e.target.closest('input, button')) return;
      const act = { ' ': toggle, ArrowLeft: () => { pause(); go(at - 1); }, ArrowRight: () => { pause(); go(at + 1); } }[e.key];
      if (act) { e.preventDefault(); wake(); act(); }
    });
  }
  const scope = () => ({ ids, title: App.scope ? App.scope.title : Search.q || App.project.name });

  async function load() {
    dirty = false;
    const mine = ++seq;
    pause();
    let list;
    try { list = App.scope ? App.scope.ids : (await API.post('/api/photos/ids', { q: Search.q })).ids; } catch (e) { dirty = true; toast(e.message, true); return; }
    if (mine !== seq) return;
    ids = list;
    details = new Map();
    at = 0;
    const none = $('.empty', root);
    if (none) none.remove();
    root.classList.toggle('no-photos', !ids.length);
    if (!ids.length) { root.append(emptyState({ ic: 'slideshow', title: 'No photos to show', text: Search.q ? 'Nothing matches this search. Remove a word and try again.' : 'Add some photos first.' })); return; }
    $('.ss-seek', root).max = ids.length - 1;
    for (const i of root.querySelectorAll('.ss-img')) { i.classList.remove('active'); i.removeAttribute('src'); }
    await go(0, true);
    if (mine === seq && App.scope && App.scope.play) { App.scope.play = false; play(); }
  }

  /** Fetch captions around `i`, if they are not here yet. */
  async function around(i) {
    const want = [];
    for (let k = Math.max(0, i - 5); k < Math.min(ids.length, i + WINDOW); k++) if (!details.has(ids[k])) want.push(ids[k]);
    if (!want.length || (details.has(ids[i]) && want.length < WINDOW / 2)) return;
    const mine = seq;
    const rows = await API.photos(want).catch(() => []);
    if (mine === seq) for (const p of rows) details.set(p.id, p);
  }

  async function go(i, instant) {
    if (!ids.length) return;
    at = (i + ids.length) % ids.length;
    const index = at;
    const mine = seq;
    const id = ids[index];
    const next = new Image();
    next.src = API.thumb(id, 'PREVIEW');
    // Change over only once the photo is ready, so nothing half-drawn is ever shown.
    await Promise.all([around(index), next.decode().catch(() => {})]);
    if (mine !== seq || index !== at) return;
    const imgs = root.querySelectorAll('.ss-img');
    const incoming = imgs[1 - front];
    incoming.src = next.src;
    root.classList.toggle('instant', !!instant);
    incoming.classList.add('active');
    imgs[front].classList.remove('active');
    front = 1 - front;
    const p = details.get(id);
    $('.ss-caption', root).innerHTML = p ? `<strong>${esc([...new Set([p.city, COUNTRY_NAME(p.country_code)])].filter(Boolean).join(', ') || dateText(p))}</strong>${p.country_code ? `<span>${esc(dateText(p))}</span>` : ''}` : '';
    incoming.alt = p ? dateText(p) : '';
    $('.ss-seek', root).value = at;
    $('#ssCount').textContent = `${num(at + 1)} of ${num(ids.length)}`;
    drawMap();
    if (ids[at + 1]) new Image().src = API.thumb(ids[at + 1], 'PREVIEW');
    if (playing) schedule();
  }

  function drawMap() {
    const p = details.get(ids[at]);
    const host = $('.ss-map', root);
    const on = Prefs.get('slideMap') && !!p && p.latitude != null;
    host.classList.toggle('on', on);
    build.mapBtn.setAttribute('aria-pressed', String(Prefs.get('slideMap')));
    if (!on) return;
    const here = [p.latitude, p.longitude];
    if (!map) {
      map = makeMap(host, { attributionControl: true, dragging: false, scrollWheelZoom: false, doubleClickZoom: false, keyboard: false });
      line = L.polyline([], { color: cssColor('--accent-strong'), weight: 3, opacity: 0.8 }).addTo(map);
      dot = L.circleMarker(here, { radius: 8, color: '#fff', weight: 2.5, fillColor: cssColor('--accent-strong'), fillOpacity: 1 }).addTo(map);
      map.setView(here, Streets.zoom(11));
    }
    const far = map.distance(map.getCenter(), here) > 500000;
    dot.setLatLng(here);
    line.setLatLngs(ids.slice(Math.max(0, at - 30), at + 1).map((id) => details.get(id)).filter((d) => d && d.latitude != null).map((d) => [d.latitude, d.longitude]));
    if (far || matchMedia('(prefers-reduced-motion: reduce)').matches) map.setView(here, Streets.zoom(11), { animate: false }); else map.panTo(here, { duration: 0.9 });
  }

  function schedule() { clearTimeout(timer); timer = setTimeout(() => go(at + 1), Prefs.get('seconds') * 1000); }
  function play() { if (!ids.length) return; playing = true; paint(); schedule(); }
  function pause() { playing = false; clearTimeout(timer); if (root) { root.classList.remove('quiet'); paint(); } }
  function toggle() { if (playing) pause(); else play(); }
  function paint() { build.play.innerHTML = icon(playing ? 'pause' : 'play'); build.play.setAttribute('aria-label', playing ? 'Pause' : 'Play'); }

  return {
    show() { build(); if (map) map.invalidateSize(); if (dirty) load(); else if (App.scope && App.scope.play) { App.scope.play = false; play(); } },
    hide() { if (root) pause(); if (document.fullscreenElement) document.exitFullscreen(); },
    refresh() { dirty = true; if (App.view === 'slideshow') load(); },
    scopeChanged() { dirty = true; },
  };
})();
