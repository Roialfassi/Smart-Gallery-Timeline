'use strict';

/*
 * The one selection every view shares: an exact set of photo ids that survives moving
 * between views, searching and rescans. Albums hand photos on in album order, every
 * other view in the order they were taken.
 */
const Selection = (function () {
  let ids = new Set();
  let album = null; // { id, name, order: [ids] } while the selection was made in one album
  const listeners = new Set();
  const changed = () => { for (const fn of listeners) fn(); };

  return {
    get size() { return ids.size; },
    get album() { return album; },
    has: (id) => ids.has(id),
    onChange: (fn) => { listeners.add(fn); },
    toggle(id) { if (!ids.delete(id)) ids.add(id); changed(); },
    /** Select or unselect a list of photos at once. */
    set(list, on = true) { for (const id of list) { if (on) ids.add(id); else ids.delete(id); } changed(); },
    hasAll: (list) => list.length > 0 && list.every((id) => ids.has(id)),
    clear() { if (!ids.size && !album) return; ids = new Set(); album = null; changed(); },
    /** Called by an album page, so that its order is kept. */
    useAlbum(a) { album = a; },
    /** The ids as they are, in no particular order. */
    raw: () => [...ids],
    /** The ids in the order they should be shown. */
    async ordered() {
      if (album) {
        const inAlbum = album.order.filter((id) => ids.has(id));
        if (inAlbum.length === ids.size) return inAlbum;
      }
      return (await API.post('/api/photos/ids', { ids: [...ids] })).ids;
    },
  };
})();
