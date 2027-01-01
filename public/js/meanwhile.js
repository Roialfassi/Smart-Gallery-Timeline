'use strict';

/*
 * Something to look at while a library is read: the user's own photos, one after another, as they
 * come in. It lies over the current view, says how far the reading is, and never has to be waited for.
 */
const Meanwhile = (function () {
  const SECONDS = 5;
  const TIPS = [
    ['calendar', 'Calendar shows every day you took photos'],
    ['story', 'Stories turns an event into a one-minute video'],
    ['check', 'Clean up finds doubles and blurry photos'],
    ['home', 'Home brings back this day from other years'],
    ['search', 'Search understands “summer 2019” and “Christmas”'],
    ['heart', 'Photos you heart here are the first in your stories'],
  ];
  let root = null;
  let seen = new Set();
  let ids = [];
  let now = null; // the photo on screen
  let timer = 0;
  let seq = 0;
  let began = 0;
  let front = 0;
  let turn = 0;
  let fetched = 0;
  let done = false;

  function open(count = 0, total = 0) {
    if (root) return;
    done = false;
    seen = new Set(); ids = []; now = null; turn = 0; fetched = 0;
    began = performance.now();
    root = el('section', 'meanwhile', `<div class="mw-screen"><div class="mw-stage"><img class="mw-img" alt="" /><img class="mw-img" alt="" /></div>
      <div class="mw-top"></div>
      <div class="mw-foot"><div class="mw-caption"><strong></strong><span></span></div><p class="mw-tip"></p>
        <div class="mw-line"><span class="mw-text" role="status"></span><span class="bar"><span></span></span><span class="mw-actions"></span></div></div></div>`);
    root.setAttribute('aria-label', 'Your photos, while they are being added');
    open.heart = button('Favorite', { ic: 'heart', cls: 'icon-btn mw-heart', iconOnly: true, title: 'Favorite (F)', run: love });
    open.heart.hidden = true;
    open.next = button('Next photo', { ic: 'right', cls: 'icon-btn', iconOnly: true, run: () => next() });
    open.next.hidden = true;
    $('.mw-top', root).append(open.heart, open.next);
    $('.mw-actions', root).append(button('Look around now', { cls: 'btn', run: close }));
    $('main').append(root);
    document.body.classList.add('has-meanwhile');
    document.addEventListener('keydown', keys, true);
    if (total) progress(count, total);
    tip();
    next();
  }

  function keys(e) {
    if (e.target.closest('input, textarea, select, dialog') || document.querySelector('dialog[open]')) return;
    const act = { f: love, ArrowRight: () => next(), Escape: close }[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (act && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); e.stopPropagation(); act(); }
  }
  const love = attempt(async () => {
    const p = now;
    if (!p) return;
    p.favorite = await Actions.favorite([p.id], !p.favorite) ? 1 : 0;
    if (p === now) open.heart.setAttribute('aria-pressed', String(!!p.favorite));
  });
  function tip() { const [ic, text] = TIPS[turn % TIPS.length]; $('.mw-tip', root).innerHTML = `${icon(ic)}<span>${esc(text)}</span>`; }

  /** Another photo, from anywhere in what has been read so far. */
  async function next() {
    clearTimeout(timer);
    const mine = ++seq;
    const here = root;
    const later = (ms) => { if (mine === seq && root === here) timer = setTimeout(next, ms); };
    let fresh = ids.filter((id) => !seen.has(id));
    if ((fresh.length < 20 && !done) || !ids.length || performance.now() - fetched > 15000) {
      fetched = performance.now();
      try { ({ ids } = await API.post('/api/photos/ids', { q: '' })); } catch (_) { /* keep the ones we have */ }
      fresh = ids.filter((id) => !seen.has(id));
      if (!fresh.length) { seen.clear(); fresh = ids; }
    }
    if (mine !== seq || root !== here) return;
    if (!fresh.length) { later(700); return; } // the first ones are not here yet
    const id = fresh[Math.floor(Math.random() * fresh.length)];
    seen.add(id);
    const img = new Image();
    img.src = API.thumb(id, 'PREVIEW');
    const [[p]] = await Promise.all([API.photos([id]).catch(() => []), img.decode().catch(() => { img.failed = true; })]);
    if (mine !== seq || root !== here) return;
    if (!p || img.failed) { later(200); return; }
    now = p;
    const imgs = root.querySelectorAll('.mw-img');
    imgs[1 - front].src = img.src;
    imgs[1 - front].alt = fmtDay(localDate(p));
    imgs[1 - front].classList.add('active');
    imgs[front].classList.remove('active');
    front = 1 - front;
    const years = new Date().getFullYear() - Number(localDate(p).slice(0, 4));
    $('.mw-caption strong', root).textContent = [p.city, COUNTRY_NAME(p.country_code)].filter(Boolean).join(', ') || fmtDate(localDate(p));
    $('.mw-caption span', root).textContent = [p.city || p.country_code ? fmtDate(localDate(p)) : '', years > 0 ? `${years} year${years === 1 ? '' : 's'} ago` : ''].filter(Boolean).join(', ');
    open.heart.hidden = open.next.hidden = false;
    open.heart.setAttribute('aria-pressed', String(!!p.favorite));
    turn++;
    if (!done) tip();
    later(SECONDS * 1000);
  }

  function progress(count, total) {
    if (!root || done) return;
    const spent = (performance.now() - began) / 1000;
    if (progress.from === undefined || progress.total !== total) { progress.from = count; progress.total = total; progress.at = performance.now(); }
    const rate = (count - progress.from) / Math.max(1, (performance.now() - progress.at) / 1000);
    const left = rate > 0 && spent > 4 ? (total - count) / rate : 0;
    const wait = !left ? '' : left < 60 ? ', less than a minute left' : `, about ${Math.round(left / 60)} minute${Math.round(left / 60) === 1 ? '' : 's'} left`;
    $('.mw-text', root).textContent = `Adding your photos: ${num(count)} of ${num(total)}${wait}`;
    $('.bar span', root).style.width = `${Math.min(100, (100 * count) / total)}%`;
  }

  /** The reading has ended. The show goes on until the user has seen enough. */
  function finish(ok) {
    progress.from = undefined;
    if (!root) return;
    if (!ok || !App.stats || !App.stats.total) { close(); return; }
    done = true;
    const s = App.stats;
    const [a, b] = [s.min_date.slice(0, 4), s.max_date.slice(0, 4)];
    $('.mw-text', root).textContent = `Ready: ${photosText(s.total)}, ${a === b ? a : `${a} to ${b}`}`;
    root.classList.add('ready');
    $('.mw-actions', root).innerHTML = '';
    $('.mw-actions', root).append(button('See what you can do', { cls: 'btn btn-primary', run: () => { close(); App.go('home'); } }));
  }

  function close() {
    if (!root) return;
    clearTimeout(timer);
    seq++;
    root.remove();
    root = null;
    document.body.classList.remove('has-meanwhile');
    document.removeEventListener('keydown', keys, true);
  }
  return { open, close, progress, finish, get isOpen() { return !!root; } };
})();
