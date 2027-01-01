'use strict';

/* Photo analysis: how it is going, and what it found. Nothing on this page deletes or hides a photo. */

const Analysis = (function () {
  let timer = 0;
  /** Show progress under the top bar until it ends. */
  function follow(done) {
    clearInterval(timer);
    let bar = null;
    const look = async () => {
      let a;
      try { a = await API.get('/api/analysis'); } catch (_) { return; }
      if (a.running) {
        bar = bar || App.jobBar('analysis', '', () => API.post('/api/analysis/stop'));
        bar.progress(a.job.waiting ? 'Looking at your photos: paused until the other work is done' : `Looking at your photos: ${num(a.job.done)} of ${num(a.job.total)}`, a.job.done / Math.max(1, a.job.total));
        return;
      }
      clearInterval(timer);
      if (bar) bar.remove();
      if (a.last && a.last.ended === 'failed') toast(`Looking at the photos stopped: ${a.last.message}`, true);
      if (done) done(a);
      Review.refresh();
    };
    timer = setInterval(look, 1000);
    look();
  }
  const start = attempt(async (ids, done) => { await API.post('/api/analysis/start', ids ? { ids } : {}); follow(done); });
  return { follow, start };
})();

const Review = (function () {
  const KINDS = {
    similar: ['Similar shots', 'Several tries at one moment. The suggestion is the one that came out best.'],
    duplicate: ['Duplicates', 'The same picture more than once.'],
    views: ['Different views', 'One place or subject from several sides. Nothing here is superfluous; it only helps to compare.'],
    blurry: ['Blurry', 'Nothing in these photos is sharp. Fog and soft light can look the same to a computer.'],
    dark: ['Very dark', 'Almost black from edge to edge. Night skies and fireworks belong here too, so check before you decide.'],
    bright: ['Too bright', 'Large parts are plain white.'],
    small: ['Small', 'Less than 1,000 pixels on the long side: fine on a phone, soft on a large screen.'],
  };
  const PAGE = 40;
  let root;
  let kind = 'similar';
  let state = null;
  let found = null;
  let shown = PAGE;
  let dismissed = false;
  let seq = 0;
  let dirty = true;

  const load = attempt(async () => {
    const mine = ++seq;
    if (!found) root.innerHTML = '<p class="muted review-wait" role="status">Going through your photos…</p>';
    const [a, b] = await Promise.all([API.get('/api/analysis'), API.get('/api/suggestions')]);
    if (mine !== seq) return;
    dirty = false;
    state = a;
    found = b;
    draw();
  });
  const GROUPS = ['similar', 'duplicate', 'views'];
  const list = (k) => (GROUPS.includes(k)
    ? found.groups.filter((g) => (g.kind === 'burst' ? 'similar' : g.kind) === k && g.dismissed === dismissed)
    : found.issues[k][dismissed ? 'dismissed' : 'ids']);

  function draw() {
    const at = root.scrollTop;
    root.innerHTML = '';
    const head = el('header', 'page-head', '<h1>Clean up</h1><span class="spacer"></span>');
    root.append(head);
    const left = state.total - state.analysed;
    if (state.mode === 'off') root.append(note('Photo analysis is turned off, so only identical files are listed.', button('Turn it on', { cls: 'btn btn-small', run: attempt(async () => { await API.post('/api/analysis/mode', { mode: 'ask' }); load(); }) })));
    else if (left > 0 && !state.running) {
      root.append(note(state.analysed
        ? `${photosText(left)} ${left === 1 ? 'has' : 'have'} not been looked at yet.`
        : `Let the app look at your ${photosText(state.total)} to find similar shots, duplicates and photos that didn’t come out. It happens on this computer, in the background, and you can stop whenever you like. Nothing is deleted or hidden.`,
      button(state.analysed ? 'Look at them' : 'Look at my photos', { cls: 'btn btn-primary', run: () => Analysis.start(null, load).then(load) })));
    } else if (state.running) root.append(note('Still looking. What was found so far is below.', button('Show what’s new', { cls: 'btn btn-small', run: load })));
    const bar = el('div', 'review-bar');
    for (const [k, [name]] of Object.entries(KINDS)) {
      const n = list(k).length;
      if (k === 'views' && found.mode !== 'broad' && !n) continue;
      const b = button(name, { cls: 'btn', run: () => { kind = k; shown = PAGE; root.scrollTop = 0; draw(); } });
      b.append(el('small', '', num(n)));
      b.dataset.kind = k;
      b.setAttribute('aria-pressed', String(k === kind));
      bar.append(b);
    }
    bar.append(el('span', 'spacer'), button(dismissed ? 'Back to suggestions' : 'Show dismissed', { cls: 'link', run: () => { dismissed = !dismissed; shown = PAGE; draw(); } }));
    root.append(bar, el('p', 'muted review-about', KINDS[kind][1]));
    if (['similar', 'views'].includes(kind) && state.mode !== 'off') root.append(matching());
    const items = list(kind);
    if (!items.length) {
      root.append(emptyState({ ic: 'check', title: dismissed ? 'Nothing dismissed here' : state.analysed || kind === 'duplicate' ? 'Nothing to review here' : 'Not looked at yet', text: dismissed ? 'Suggestions you dismiss can be brought back from here.' : 'When something turns up, you decide what happens with it.' }));
      return;
    }
    if (GROUPS.includes(kind)) {
      for (const g of items.slice(0, shown)) root.append(group(g));
      if (items.length > shown) root.append(button(`Show more (${num(items.length - shown)} left)`, { cls: 'btn review-more', run: () => { shown += PAGE; draw(); } }));
    } else root.append(issues(items));
    root.scrollTop = at;
  }
  /** How readily photos are put together, and what the user's choices have taught so far. */
  function matching() {
    const box = el('div', 'review-matching');
    const line = el('div', 'row', '<span>Put together</span>');
    line.append(segmented([['conservative', 'Only sure ones'], ['balanced', 'Balanced'], ['broad', 'More']], found.mode, attempt(async (mode) => { await API.post('/api/suggestions/mode', { mode }); await load(); }), 'How readily photos are put together'));
    box.append(line, el('p', 'muted', { conservative: 'Nearly the same picture, taken moments apart.', balanced: 'Also the same subject from a slightly different spot.', broad: 'Also looser likeness, with more mistakes, and different views of one place.' }[found.mode]));
    if (found.taste && found.taste.words.length) {
      const t = el('p', '', `Your ${num(found.taste.choices)} choices so far lean towards ${esc(found.taste.words.join(' and '))}, so suggestions do too. `);
      t.append(button('Forget this', { cls: 'link', run: attempt(async () => { await API.del('/api/suggestions/taste'); await load(); toast('Forgotten. The photos you chose stay chosen.'); }) }));
      box.append(t);
    }
    return box;
  }
  function note(words, action) { const n = el('div', 'notice quiet', `<span>${esc(words)}</span>`); n.append(action); return n; }

  const dismiss = (kindOf, ids, words) => attempt(async () => {
    await API.post('/api/suggestions/dismiss', { kind: kindOf, ids, restore: dismissed });
    // Shown at once; a large library takes a moment to be gone through again.
    const [from, to] = dismissed ? ['dismissed', 'ids'] : ['ids', 'dismissed'];
    if (kindOf === 'group') found.groups.forEach((g) => { if (g.ids.includes(ids[0]) && g.ids.length === ids.length) g.dismissed = !dismissed; });
    else { found.issues[kindOf][from] = found.issues[kindOf][from].filter((id) => !ids.includes(id)); found.issues[kindOf][to].push(...ids); }
    draw();
    load();
    toast(words, false, { label: 'Undo', run: attempt(async () => { await API.post('/api/suggestions/dismiss', { kind: kindOf, ids, restore: !dismissed }); load(); }) });
  });

  /** Photos to choose between. The best one is marked; clicking another makes it the best. */
  function group(g) {
    const box = el('section', 'review-group');
    const others = g.ids.filter((id) => id !== g.best && !g.kept.includes(id));
    const head = el('header', 'review-head', `<strong>${esc(g.at ? fmtDay(g.at) : 'No date')}</strong><span class="muted">${g.exact ? 'Identical files' : g.kind === 'duplicate' ? 'One picture, saved in different versions' : `${photosText(g.ids.length)}. ${esc(g.grounds)}`}</span><span class="spacer"></span>`);
    const select = button(`Select the other ${num(others.length)}`, { ic: 'check', run: () => { Selection.clear(); Selection.set(others); toast('Selected. Choose below what to do with them.'); } });
    select.disabled = !others.length;
    if (g.ids.length > 1) head.append(button('Compare', { ic: 'split', run: () => Compare.open(g, load) }));
    if (g.kind !== 'views') head.append(select);
    if (!dismissed && !g.exact) head.append(button('Wrong group', { title: 'These photos don’t belong together', run: attempt(async () => {
      await API.post('/api/suggestions/apart', { ids: g.ids, kind: g.kind });
      found.groups = found.groups.filter((x) => x !== g);
      draw();
      load();
      toast('They won’t be put together again', false, { label: 'Undo', run: attempt(async () => { await API.post('/api/suggestions/apart', { ids: g.ids, undo: true }); load(); }) });
    }) }));
    head.append(button(dismissed ? 'Suggest again' : 'Dismiss', { run: dismiss('group', g.ids, dismissed ? 'Suggested again' : 'Dismissed. All of them stay as they are.') }));
    const row = el('div', 'review-row');
    for (const id of g.ids) {
      const best = id === g.best;
      const c = el('figure', `review-photo${best ? ' best' : ''}`);
      const b = button(best ? 'Open the suggested photo' : 'Open photo', { cls: 'review-open', iconOnly: true, run: () => Viewer.open(id, g.ids, { onLeave: load }) });
      b.append(picture(API.thumb(id)));
      c.append(b);
      if (best) {
        const f = el('figcaption', '', `${icon('check')}<strong>Best</strong> ${esc(g.why.join(', '))}`);
        if (!g.settled) f.append(button('That’s right', { cls: 'link', title: 'Keep this as the best one', run: attempt(async () => { await API.post('/api/suggestions/pick', { best: id, ids: g.ids, suggested: g.best, kind: g.kind }); await load(); toast('Your choice is remembered', false, { label: 'Undo', run: attempt(async () => { await API.post('/api/suggestions/unpick', { id }); load(); }) }); }) }));
        c.append(f);
      } else if (g.kind !== 'views') {
        const f = el('figcaption', '', g.kept.includes(id) ? '<span class="muted">Yours to keep</span>' : '');
        f.append(button('Make this the best', { cls: 'link', run: attempt(async () => { await API.post('/api/suggestions/pick', { best: id, ids: g.ids, suggested: g.best, kind: g.kind }); await load(); toast('Your choice is remembered', false, { label: 'Undo', run: attempt(async () => { await API.post('/api/suggestions/unpick', { id }); load(); }) }); }) }));
        c.append(f);
      }
      row.append(c);
    }
    box.append(head, row);
    return box;
  }

  function issues(ids) {
    const box = el('div');
    const head = el('div', 'row review-head');
    head.append(button(`Select ${ids.length > 1 ? `all ${num(ids.length)}` : 'it'}`, { ic: 'check', run: () => { Selection.clear(); Selection.set(ids); } }),
      button(dismissed ? 'Suggest all again' : 'Dismiss all', { run: dismiss(kind, ids, dismissed ? 'Suggested again' : 'Dismissed') }));
    const grid = el('div', 'review-issues');
    for (const id of ids.slice(0, shown * 3)) {
      const c = el('figure', 'review-photo');
      const b = button('Open photo', { cls: 'review-open', iconOnly: true, run: () => Viewer.open(id, ids, { onLeave: load }) });
      b.append(picture(API.thumb(id)));
      const f = el('figcaption');
      f.append(button(dismissed ? 'Suggest again' : 'It’s fine', { cls: 'link', run: dismiss(kind, [id], dismissed ? 'Suggested again' : 'It won’t be listed here again') }));
      const meant = { dark: ['dark', 'Meant to be dark'], blurry: ['soft', 'Meant to be soft'] }[kind];
      if (meant && !dismissed) f.append(button(meant[1], { cls: 'link', title: 'Not a fault: it won’t count against this photo anywhere', run: attempt(async () => {
        const { intended } = await API.get(`/api/photos/${id}/quality`);
        await API.post('/api/photos/choice', { ids: [id], intended: [intended, meant[0]].filter(Boolean).join(',') });
        load();
        toast('It no longer counts as a fault', false, { label: 'Undo', run: attempt(async () => { await API.post('/api/photos/choice', { ids: [id], intended: intended || null }); load(); }) });
      }) }));
      if (!dismissed) f.append(button('Protect', { cls: 'link', title: 'Never suggest this photo as one to sort out', run: () => Actions.protect([id], true).then(load) }));
      c.append(b, f);
      grid.append(c);
    }
    box.append(head, grid);
    if (ids.length > shown * 3) box.append(button(`Show more (${num(ids.length - shown * 3)} left)`, { cls: 'btn review-more', run: () => { shown += PAGE; draw(); } }));
    return box;
  }

  return {
    show(wanted) { root = $('#view-review'); if (KINDS[wanted]) kind = wanted; if (dirty || !found) load(); },
    hide() { seq++; dirty = true; },
    refresh() { dirty = true; if (App.view === 'review') load(); },
  };
})();
