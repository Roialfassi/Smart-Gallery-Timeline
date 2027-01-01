'use strict';

/* Choosing a place by name. Used by the Tag side of the map (tag.js); nothing is set from here. */
const Places = (function () {
  const used = []; // what was chosen last, newest first: one trip is often tagged in several goes

  /** A box for a city or country with suggestions while typing. `onPick(place)` gets the choice. */
  function picker(onPick) {
    const host = el('div', 'place-pick', '<input type="text" maxlength="80" autocomplete="off" spellcheck="false" placeholder="Type a city or country" aria-label="City or country" /><div class="place-list" hidden></div>');
    const input = $('input', host);
    const list = $('.place-list', host);
    let seq = 0;
    const look = attempt(async () => {
      const mine = ++seq;
      const text = input.value.trim();
      const { places } = text ? await API.get(`/api/places/find${API.qs({ q: text })}`) : { places: [] };
      if (mine !== seq) return;
      list.replaceChildren(...places.map((p) => row(p, `${COUNTRY_FLAG(p.code)}${p.whole ? 'Somewhere in this country' : esc(p.country)}`, onPick)));
      if (text && !places.length) list.append(el('p', 'muted small', 'No city or country with that name. Try the nearest larger city, or click the map.'));
      list.hidden = !text;
      if (text) list.scrollIntoView({ block: 'nearest' });
    });
    input.addEventListener('input', look);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { const b = $('button', list); if (b) b.click(); }
      if (e.key === 'ArrowDown') { const b = $('button', list); if (b) { e.preventDefault(); b.focus(); } }
      if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; look(); }
    });
    list.addEventListener('keydown', (e) => {
      const to = { ArrowDown: 'nextElementSibling', ArrowUp: 'previousElementSibling' }[e.key];
      if (!to) return;
      e.preventDefault();
      (document.activeElement[to] || input).focus();
    });
    return host;
  }
  function row(p, note, onPick) {
    const b = button(p.name, { ic: p.whole ? 'globe' : 'pin', cls: 'menu-item', run: () => onPick(p) });
    b.append(el('small', '', note));
    return b;
  }
  function remember(p) { const i = used.findIndex((u) => u.label === p.label); if (i >= 0) used.splice(i, 1); used.unshift(p); used.length = Math.min(used.length, 3); }

  return { picker, row, remember, used: () => used.slice() };
})();
