'use strict';

/* Every day with photos, month by month. Needs nothing but dates, so it works for every library. */
const Calendar = (function () {
  let root;
  let dirty = true;
  let seq = 0;
  // The first day of the week where the user lives: 1 is Monday, 7 is Sunday.
  const first = (() => { try { const l = new Intl.Locale(navigator.language); return (l.getWeekInfo ? l.getWeekInfo() : l.weekInfo).firstDay; } catch (_) { return 1; } })();
  const monthName = formatter({ month: 'long' });
  const weekday = formatter({ weekday: 'narrow' });
  const week = Array.from({ length: 7 }, (_, i) => `<span>${esc(weekday(`2024-01-0${((first + i - 1) % 7) + 1}`))}</span>`).join(''); // January 1, 2024 was a Monday
  const pad = (n) => String(n).padStart(2, '0');

  function month(key, days) {
    const [y, m] = key.split('-').map(Number);
    const box = el('section', 'cal-month', `<h3>${esc(monthName(`${key}-01`))}</h3><div class="cal-week" aria-hidden="true">${week}</div>`);
    const total = [...days.values()].reduce((n, d) => n + d.ids.length, 0);
    const see = button(photosText(total), { cls: 'link', title: `See ${fmtMonth(`${key}-01`)} in the timeline`, run: () => attempt(Search.apply)([Search.q, key].filter(Boolean).join(' ')) });
    $('h3', box).append(see);
    const g = el('div', 'cal-days');
    const lead = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 7 - (first % 7)) % 7;
    for (let i = 0; i < lead; i++) g.append(el('span'));
    for (let d = 1; d <= new Date(Date.UTC(y, m, 0)).getUTCDate(); d++) {
      const at = `${key}-${pad(d)}`;
      const has = days.get(at);
      if (!has) { g.append(el('span', 'cal-day', String(d))); continue; }
      const b = button(`${fmtDate(at)}, ${photosText(has.ids.length)}`, { cls: 'cal-day has', iconOnly: true, run: () => Viewer.open(has.cover, has.ids) });
      const img = picture('', '');
      img.loading = 'lazy';
      img.src = API.thumb(has.cover);
      b.dataset.photo = has.cover;
      b.append(img, el('b', '', String(d)));
      if (has.ids.length > 1) b.append(el('small', '', num(has.ids.length)));
      g.append(b);
    }
    box.append(g);
    return box;
  }

  async function load() {
    dirty = false;
    const mine = ++seq;
    let d;
    try { d = await API.layout({ q: Search.q, mode: 'time', step: 16, order: 'oldest' }); } catch (e) { dirty = true; toast(e.message, true); return; }
    if (mine !== seq) return;
    const loved = new Set(d.favorites);
    const years = new Map(); // year -> month -> day -> { ids, cover }
    let i = 0;
    for (const g of d.groups) {
      for (const [day, n] of g.days) {
        const ids = d.ids.slice(i, i + n);
        i += n;
        const y = day.slice(0, 4);
        const mo = day.slice(0, 7);
        if (!years.has(y)) years.set(y, new Map());
        if (!years.get(y).has(mo)) years.get(y).set(mo, new Map());
        const old = years.get(y).get(mo).get(day);
        years.get(y).get(mo).set(day, { ids: old ? [...old.ids, ...ids] : ids });
      }
    }
    for (const y of years.values()) for (const mo of y.values()) for (const day of mo.values()) day.cover = day.ids.find((id) => loved.has(id)) || day.ids[day.ids.length >> 1];
    root.innerHTML = '';
    if (!d.total) { root.append(emptyState({ ic: 'calendar', title: 'No days to show', text: Search.q ? 'Nothing matches this search. Remove a word and try again.' : 'Every day with photos appears here once the library has some.' })); return; }
    const count = [...years.values()].reduce((n, y) => n + [...y.values()].reduce((k, m) => k + m.size, 0), 0);
    const head = el('header', 'cal-head', `<h1>${num(count)} day${count === 1 ? '' : 's'} with photos</h1>`);
    const list = [...years].sort((a, b) => (a[0] < b[0] ? 1 : -1));
    const jump = el('nav', 'cal-years');
    jump.setAttribute('aria-label', 'Years');
    head.append(jump);
    root.append(head);
    for (const [y, months] of list) {
      const s = el('section', 'cal-year', `<h2>${y}</h2>`);
      const row = el('div', 'cal-months');
      row.append(...[...months].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([key, days]) => month(key, days)));
      s.append(row);
      root.append(s);
      if (list.length > 1) jump.append(button(y, { cls: 'btn btn-small', run: () => s.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }) }));
    }
  }
  return {
    show() { root = $('#view-calendar'); if (dirty) load(); },
    hide() { seq++; if (!root.childElementCount) dirty = true; },
    refresh() { dirty = true; if (App.view === 'calendar') load(); },
    stale() { dirty = true; },
  };
})();
