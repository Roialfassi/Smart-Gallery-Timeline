'use strict';

/*
 * What can be done with photos, wherever they are shown. Every action takes
 * { ids, title } so that a selection, an event, an album and a search result all lead
 * to the same places with exactly the same photos in the same order.
 */
const Actions = (function () {
  /** The current selection as { ids, title }, in viewing order. */
  async function selected() { const n = Selection.size; return { ids: await Selection.ordered(), title: photosText(n), what: `the ${photosText(n)} you selected` }; }

  async function favorite(ids, on) {
    await API.post('/api/photos/favorite', { ids, favorite: on });
    App.favoritesChanged(ids, on);
    return on;
  }

  /** Favorite the photos, or unfavorite them when they all are already. */
  const toggleFavorite = attempt(async (ids) => {
    const rows = [];
    for (let i = 0; i < ids.length; i += 5000) rows.push(...await API.photos(ids.slice(i, i + 5000)));
    const on = !rows.every((p) => p.favorite);
    await favorite(ids, on);
    toast(on ? `Added ${photosText(ids.length)} to favorites` : `Removed ${photosText(ids.length)} from favorites`, false,
      { label: 'Undo', run: attempt(() => favorite(rows.filter((p) => !p.favorite === on).map((p) => p.id), !on)) });
  });

  const addToAlbum = attempt(async (ids) => {
    const { albums } = await API.get('/api/albums');
    const list = el('div', 'album-pick');
    const done = (name, n) => {
      toast(n ? `Added ${photosText(n)} to ${name}` : `Already in ${name}`);
      Albums.refresh();
      Selection.clear();
    };
    const form = el('form', 'inline-form', '<input type="text" maxlength="120" placeholder="New album name" aria-label="New album name" autocomplete="off" /><button class="btn btn-primary" type="submit">Create</button>');
    const d = dialog({ title: `Add ${photosText(ids.length)} to an album`, cls: 'small', body: el('div', 'stack') });
    form.addEventListener('submit', attempt(async (e) => {
      e.preventDefault();
      const name = $('input', form).value.trim();
      if (!name) return;
      const { album } = await API.post('/api/albums', { name, ids });
      d.close();
      done(album.name, album.added);
    }));
    for (const a of albums) {
      const b = button(a.name, { cls: 'album-row', run: attempt(async () => { const { added } = await API.post(`/api/albums/${a.id}/photos`, { ids }); d.close(); done(a.name, added); }) });
      b.prepend(a.coverPhotoId ? picture(API.thumb(a.coverPhotoId)) : el('span', 'no-cover', icon('album')));
      b.append(el('small', '', num(a.count)));
      list.append(b);
    }
    $('.dialog-body > div', d).append(form, list);
    $('input', form).focus();
  });

  const editTags = attempt(async (ids) => {
    const { tags } = await API.post('/api/photos/tags/common', { ids });
    const body = el('div', 'stack', `<form class="inline-form"><input type="text" maxlength="200" placeholder="Add tags, separated by commas" aria-label="Add tags" list="allTags" autocomplete="off" /><button class="btn btn-primary" type="submit">Add</button></form>
      <datalist id="allTags">${(App.stats.tags || []).slice(0, 200).map((t) => `<option value="${esc(t.name)}"></option>`).join('')}</datalist><div class="chips"></div><p class="muted">Tags are kept in the app. Your photo files are not changed.</p>`);
    const chips = $('.chips', body);
    const draw = (list) => {
      chips.innerHTML = list.length ? '' : '<span class="muted">No tags on these photos yet.</span>';
      for (const t of list) {
        const all = t.count === ids.length;
        const c = el('span', `chip${all ? '' : ' partial'}`, `${esc(t.name)}${all ? '' : ` <small>${t.count} of ${ids.length}</small>`}`);
        c.append(button(`Remove ${t.name}`, { ic: 'close', cls: 'chip-x', iconOnly: true, run: () => change({ remove: [t.name] }) }));
        chips.append(c);
      }
    };
    const change = attempt(async (edit) => {
      const r = await API.post('/api/photos/tags', { ids, ...edit });
      toast(r.added.length ? `Tagged ${photosText(ids.length)} “${r.added.join('”, “')}”` : `Removed “${r.removed.join('”, “')}”`);
      draw((await API.post('/api/photos/tags/common', { ids })).tags);
      App.loadStats();
    });
    draw(tags);
    const d = dialog({ title: `Tags on ${photosText(ids.length)}`, cls: 'small', body });
    $('form', body).addEventListener('submit', (e) => { e.preventDefault(); const i = $('input', body); if (i.value.trim()) { change({ add: [i.value] }); i.value = ''; } });
    $('input', d).focus();
  });

  const showOnMap = (scope) => App.openWith('map', scope);
  const play = (scope) => App.openWith('slideshow', scope, { play: true });
  const makeVideo = (scope) => VideoMaker.open(scope);
  const makeStory = (scope) => Story.make(scope);

  /** Protected photos are never suggested as ones to sort out. */
  const protect = attempt(async (ids, on) => {
    await API.post('/api/photos/choice', { ids, protect: on });
    Review.refresh();
    toast(on ? `Protected ${photosText(ids.length)}` : 'No longer protected', false, { label: 'Undo', run: attempt(async () => { await API.post('/api/photos/choice', { ids, protect: !on }); Review.refresh(); }) });
  });

  const exportCopies = attempt(async (ids) => {
    const native = window.sgtNative && window.sgtNative.isElectron ? window.sgtNative : null;
    let destination;
    if (native) destination = ((await native.pickFolders()) || [])[0];
    else {
      const c = await FolderBrowser.choose({ mode: 'pick', title: `Copy ${photosText(ids.length)}`, subtitle: 'Choose where the copies should go. The originals stay as they are, and nothing there is replaced.', confirm: 'Copy here' });
      destination = c && c.baseDir;
    }
    if (!destination) return;
    await API.post('/api/copies', { ids, destination });
    App.setJobBusy('copies', true);
    const bar = App.jobBar('copies', 'Copying photos…', () => API.post('/api/copies/cancel'));
    App.followJob('/api/copies/stream', '/api/copies/status', 'copyState', (evt) => {
      if (evt.phase === 'copying') bar.progress(`Copying ${num(evt.done)} of ${num(evt.total)}`, evt.done / evt.total);
    }, (evt) => {
      App.setJobBusy('copies', false);
      bar.remove();
      if (!evt) return toast('Lost contact with the copying.', true);
      if (evt.phase === 'fatal') return toast(evt.message, true);
      const failed = (evt.failed || []).length;
      return toast(`${evt.phase === 'cancelled' ? 'Stopped. ' : ''}Copied ${photosText(evt.copied)}${failed ? `. ${failed} couldn’t be copied (${evt.failed[0].reason.toLowerCase()})` : ` to ${evt.destination}`}`, failed > 0);
    });
  });

  const hideFromLibrary = attempt(async (ids) => {
    await API.post('/api/photos/hide', { ids, hidden: true });
    Selection.clear();
    App.refreshAll();
    toast(`Hid ${photosText(ids.length)}. The files are untouched.`, false,
      { label: 'Undo', run: attempt(async () => { await API.post('/api/photos/hide', { ids, hidden: false }); App.refreshAll(); }) });
  });

  /* ------------------------------ selection bar ------------------------------ */

  function initBar() {
    const bar = $('#selectionBar');
    const act = (fn, whole) => attempt(async () => { const s = await selected(); return fn(whole ? s : s.ids); });
    const more = button('More', { ic: 'more', cls: 'icon-btn', iconOnly: true, run: () => {
      const { album } = Selection;
      menu(more, [
        album && { label: `Remove from ${album.name}`, ic: 'close', run: act(async (ids) => { await API.post(`/api/albums/${album.id}/remove`, { ids }); Selection.clear(); Albums.refresh(); toast(`Removed ${photosText(ids.length)} from ${album.name}`, false, { label: 'Undo', run: attempt(async () => { await API.post(`/api/albums/${album.id}/photos`, { ids }); await API.post(`/api/albums/${album.id}/order`, { ids: album.order }); Albums.refresh(); }) }); }) },
        album && { label: 'Move to the start of the album', ic: 'left', run: act(async (ids) => { await API.post(`/api/albums/${album.id}/order`, { ids }); Selection.clear(); Albums.refresh(); }) },
        album && Selection.size === 1 && { label: 'Use as album cover', ic: 'image', run: act(async ([coverPhotoId]) => { await API.patch(`/api/albums/${album.id}`, { coverPhotoId }); Selection.clear(); Albums.refresh(); toast('Album cover changed'); }) },
        album && '-',
        { label: 'Create video…', ic: 'video', note: 'Exactly these photos, one after another', run: act(makeVideo, true) },
        { label: 'Export copies…', ic: 'copy', run: act(exportCopies) },
        { label: 'Protect from suggestions', ic: 'shield', note: 'Review photos won’t list them', run: act((ids) => protect(ids, true)) },
        '-',
        { label: 'Hide from library', ic: 'hide', note: 'Files are untouched', run: act(hideFromLibrary) },
      ]);
    } });
    const tools = [
      button('Favorite', { ic: 'heart', cls: 'bar-btn', run: act(toggleFavorite) }),
      button('Add to album', { ic: 'album', cls: 'bar-btn', run: act(addToAlbum) }),
      button('Tags', { ic: 'tag', cls: 'bar-btn', run: act(editTags) }),
      button('Show on map', { ic: 'map', cls: 'bar-btn', run: act(showOnMap, true) }),
      button('Slideshow', { ic: 'play', cls: 'bar-btn', run: act(play, true) }),
      button('Create story', { ic: 'story', cls: 'bar-btn', run: act(makeStory, true) }),
      more,
    ];
    const count = el('strong', '');
    count.setAttribute('role', 'status');
    bar.append(button('Clear selection', { ic: 'close', cls: 'icon-btn', iconOnly: true, run: () => Selection.clear() }), count, el('span', 'bar-gap'), ...tools);
    Selection.onChange(() => {
      bar.hidden = !Selection.size;
      document.body.classList.toggle('has-selection', Selection.size > 0);
      const here = App.visibleIds();
      const elsewhere = here && Selection.size ? Selection.size - here.reduce((n, id) => n + (Selection.has(id) ? 1 : 0), 0) : 0;
      count.innerHTML = `${num(Selection.size)} selected${elsewhere ? `<small>${num(elsewhere)} not in this view</small>` : ''}`;
    });
    document.addEventListener('keydown', (e) => {
      if (e.target.closest('input, textarea, select, dialog') || document.querySelector('dialog[open], [popover]:not(#toast):popover-open') || App.viewerOpen()) return;
      if (e.key === 'Escape' && Selection.size) { Selection.clear(); e.stopPropagation(); }
      if (e.key.toLowerCase() === 'a' && (e.ctrlKey || e.metaKey)) { const ids = App.visibleIds(); if (ids) { e.preventDefault(); Selection.set(ids); } }
    }, true);
  }

  return { initBar, favorite, toggleFavorite, addToAlbum, editTags, showOnMap, play, makeVideo, makeStory, protect, exportCopies, hideFromLibrary };
})();
