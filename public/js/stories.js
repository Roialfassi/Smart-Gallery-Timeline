'use strict';

/* The stories made so far, and events that would make a good one. */
const StoryShelf = (function () {
  let root;
  let dirty = true;
  let seq = 0;
  function storyCard(s) {
    const c = el('a', 'cover story-cover');
    c.href = `#story/${s.id}`;
    const m = `${Math.floor(s.seconds / 60)}:${String(Math.floor(s.seconds % 60)).padStart(2, '0')}`;
    c.append(s.coverPhotoId ? picture(API.thumb(s.coverPhotoId, 'PREVIEW')) : el('span', 'no-cover', icon('story')), el('span', 'cover-title', esc(s.title)), el('span', 'cover-sub', `${m}, ${photosText(s.photos)}`));
    return c;
  }
  async function load() {
    dirty = false;
    const mine = ++seq;
    let made;
    let ideas;
    try { [{ stories: made }, { events: ideas }] = await Promise.all([API.get('/api/stories'), API.get('/api/stories/ideas')]); } catch (e) { dirty = true; toast(e.message, true); return; }
    if (mine !== seq) return;
    root.innerHTML = '<header class="shelf-head"><h1>Turn photos into a video</h1><p class="muted">Pick an event. The app chooses the best photos and adds titles and dates. You can change everything before you save it.</p></header>';
    if (made.length) {
      const shelf = el('div', 'album-grid');
      shelf.append(...made.map(storyCard));
      root.append(el('h2', 'shelf-title', 'Your stories'), shelf);
    }
    const start = el('div', 'album-grid');
    for (const g of ideas) {
      const b = button(g.title, { cls: 'cover idea-event', run: attempt(async () => Actions.makeStory(await eventScope({ id: g.groupId, title: g.title, totalCount: g.photoCount }, { mode: 'time', step: 8 }))) });
      b.innerHTML = '';
      b.append(picture(API.thumb(g.coverPhotoId, 'PREVIEW')), el('span', 'cover-title', esc(g.title)), el('span', 'cover-sub', esc([g.title !== g.dateLabel ? g.dateLabel : '', photosText(g.photoCount)].filter(Boolean).join(', '))));
      b.setAttribute('aria-label', `Create a story from ${g.title}`);
      start.append(b);
    }
    if (ideas.length) root.append(el('h2', 'shelf-title', made.length ? 'Make another one from' : 'Make one from'), start);
    else if (!made.length) root.append(emptyState({ ic: 'story', title: 'No stories yet', text: 'Select a few photos in the timeline and choose Create story.', actions: [button('Choose photos', { cls: 'btn btn-primary', run: () => App.go('timeline') })] }));
  }
  return {
    show() { root = $('#view-stories'); if (dirty) load(); },
    hide() { seq++; if (!root.childElementCount) dirty = true; },
    refresh() { dirty = true; if (App.view === 'stories') load(); },
    stale() { dirty = true; },
  };
})();
