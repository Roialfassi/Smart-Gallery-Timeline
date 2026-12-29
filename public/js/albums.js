'use strict';

/* Albums: a page of covers, and one album with its photos in an order of your own. */
const Albums = (function () {
  let root;
  let grid = null;
  let current = null; // the open album
  let seq = 0;
  let dirty = true;

  function build() {
    if (root) return;
    root = $('#view-albums');
    root.innerHTML = '<div class="scroller album-list" id="albumList"></div><div class="scroller album-page" id="albumPage" hidden><header class="event-head"></header></div>';
    grid = new PhotoGrid($('#albumPage'), {
      onOpen: (id, ids) => Viewer.open(id, ids, { onLeave: (last) => { const i = grid.indexOf(last); if (i >= 0) grid.setFocus(i); } }),
      onReorder: attempt(async (id, before) => {
        const moving = Selection.has(id) ? current.order.filter((x) => Selection.has(x)) : [id];
        const rest = current.order.filter((x) => !moving.includes(x));
        const at = rest.indexOf(before);
        if (at < 0) return;
        rest.splice(at, 0, ...moving);
        await API.post(`/api/albums/${current.id}/order`, { ids: rest });
        openAlbum(current.id);
      }),
    });
    Selection.onChange(() => { if (App.view === 'album' && current && Selection.size) Selection.useAlbum(current); });
  }

  async function list() {
    const mine = ++seq;
    const [{ albums }, { stories }] = await Promise.all([API.get('/api/albums'), API.get('/api/stories')]);
    if (mine !== seq) return;
    dirty = false;
    const host = $('#albumList');
    host.innerHTML = '';
    const create = attempt(async () => {
      const name = await ask({ title: 'New album', label: 'Name', confirm: 'Create album' });
      if (!name) return;
      const { album } = await API.post('/api/albums', { name });
      App.go(`album/${album.id}`);
    });
    if (!albums.length && !stories.length) { host.append(emptyState({ ic: 'album', title: 'No albums yet', text: 'Select photos anywhere and choose Add to album. Albums never move or copy your files.', actions: [button('Choose photos', { cls: 'btn btn-primary', run: () => App.go('timeline') }), button('New album', { ic: 'plus', run: create })] })); return; }
    const head = el('header', 'page-head', '<h1>Albums</h1><span class="spacer"></span>');
    head.append(button('New album', { ic: 'plus', run: create }));
    const box = el('div', 'album-grid');
    for (const a of albums) {
      const c = el('a', 'cover');
      c.href = `#album/${a.id}`;
      c.append(a.coverPhotoId ? picture(API.thumb(a.coverPhotoId, 'PREVIEW')) : el('span', 'no-cover', icon('album')), el('span', 'cover-title', esc(a.name)), el('span', 'cover-sub', photosText(a.count)));
      box.append(c);
    }
    if (albums.length) host.append(head, box);
    if (!stories.length) return;
    const shelf = el('div', 'album-grid');
    for (const s of stories) {
      const c = el('a', 'cover story-cover');
      c.href = `#story/${s.id}`;
      const m = `${Math.floor(s.seconds / 60)}:${String(Math.floor(s.seconds % 60)).padStart(2, '0')}`;
      c.append(s.coverPhotoId ? picture(API.thumb(s.coverPhotoId, 'PREVIEW')) : el('span', 'no-cover', icon('story')), el('span', 'cover-title', esc(s.title)), el('span', 'cover-sub', `${m}, ${photosText(s.photos)}`));
      shelf.append(c);
    }
    const stop = el('header', 'page-head', '<h1>Stories</h1>');
    if (albums.length) host.append(stop, shelf); else host.append(stop, shelf, head, el('p', 'muted album-none', 'No albums yet. Select photos anywhere and choose Add to album.'));
  }

  async function openAlbum(id) {
    const mine = ++seq;
    let r;
    try { r = await API.get(`/api/albums/${id}`); } catch (e) { toast(e.message, true); App.go('albums'); return; }
    if (mine !== seq) return;
    dirty = false;
    const same = current && current.id === r.album.id;
    current = { id: r.album.id, name: r.album.name, order: r.ids };
    const h = $('.event-head', $('#albumPage'));
    const scope = { ids: r.ids, title: r.album.name, named: r.album.name, what: `all ${photosText(r.total)} in ${r.album.name}` };
    h.innerHTML = '';
    const rename = attempt(async () => { const name = await ask({ title: 'Rename album', label: 'Name', value: r.album.name }); if (name) { await API.patch(`/api/albums/${id}`, { name }); openAlbum(id); } });
    const more = button('More', { ic: 'more', cls: 'icon-btn', iconOnly: true, run: () => menu(more, [
      { label: 'Rename…', ic: 'edit', run: rename },
      { label: 'Create video…', ic: 'video', disabled: !r.total, run: () => Actions.makeVideo(scope) },
      { label: 'Export copies…', ic: 'copy', disabled: !r.total, run: () => Actions.exportCopies(r.ids) },
      { label: 'Delete album…', ic: 'trash', danger: true, run: attempt(async () => { if (await confirmBox({ title: `Delete ${r.album.name}?`, message: 'Only the album goes. Its photos stay in your library.', confirm: 'Delete album', danger: true })) { await API.del(`/api/albums/${id}`); App.go('albums'); toast('Album deleted'); } }) },
    ]) });
    const row = el('div', 'row');
    if (r.total) row.append(button('Play slideshow', { ic: 'play', cls: 'btn btn-primary', run: () => Actions.play(scope) }), button('Create story', { ic: 'story', run: () => Actions.makeStory(scope) }), button('Show on map', { ic: 'map', run: () => Actions.showOnMap(scope) }));
    row.append(more);
    h.append(button('Albums', { ic: 'left', cls: 'back', run: () => App.go('albums') }), button(r.album.name, { cls: 'event-title', title: 'Rename', run: rename }),
      row, el('p', 'muted event-facts', r.total > 1 ? `${photosText(r.total)}. Drag photos to change their order.` : photosText(r.total)));
    const old = $('.empty', $('#albumPage'));
    if (old) old.remove();
    grid.setData({ ids: r.ids, shapes: r.shapes, favorites: r.favorites }, { anchor: same ? grid.anchor() : null });
    if (!same) $('#albumPage').scrollTop = 0;
    if (!r.total) $('#albumPage').append(emptyState({ ic: 'album', title: 'This album is empty', text: 'Select photos anywhere and choose Add to album.', actions: [button('Choose photos', { cls: 'btn btn-primary', run: () => App.go('timeline') })] }));
  }

  function show(id) {
    build();
    $('#albumList').hidden = !!id;
    $('#albumPage').hidden = !id;
    if (id) { if (dirty || !current || String(current.id) !== id) { if (!current || String(current.id) !== id) grid.setData({ ids: [], shapes: [] }); openAlbum(id); } } else attempt(list)();
  }
  return {
    show,
    hide() { seq++; dirty = true; },
    refresh() { dirty = true; if (App.view === 'albums') attempt(list)(); else if (App.view === 'album' && current) openAlbum(current.id); },
    setFavorite(ids, on) { if (grid) grid.setFavorite(ids, on); },
    ids: () => (App.view === 'album' && grid ? grid.data.ids : null),
  };
})();
