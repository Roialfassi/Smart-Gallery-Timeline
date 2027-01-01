'use strict';

/**
 * The user's own judgement of what the app proposes. Written down only while the user has
 * this switched on, kept in the catalog, and never sent anywhere.
 *
 * Only what somebody did counts. A suggestion nobody looked at is neither right nor wrong, and
 * a story nobody opened says nothing about its photos. The report gives counts, never a bare
 * percentage, so that three answers can't pass for a result.
 */

const { getDb, getMeta, setMeta } = require('../../db/database');

const DAY = 86400000;
const LEFT_AFTER = 7 * DAY; // without a video and untouched for this long: left unfinished

const isOn = () => getMeta(getDb(), 'evaluation') === 'on';
function setOn(on) { setMeta(getDb(), 'evaluation', on ? 'on' : 'off'); }
const clear = () => { getDb().prepare('DELETE FROM evaluation').run(); };

function write(kind, data) {
  getDb().prepare('INSERT INTO evaluation (at, kind, data) VALUES (?, ?, ?)').run(new Date().toISOString(), kind, JSON.stringify(data));
}
function record(kind, data) { if (isOn()) write(kind, data); }
const photosIn = (doc) => doc.scenes.filter((s) => s.type === 'photo').map((s) => s.photo);

/* -------------------------------- suggestions -------------------------------- */

const groupKey = (ids) => (Array.isArray(ids) && ids.length ? Math.min(...ids) : null);
/** The user settled a group: kept the suggested photo or another one. The last word on a group counts. */
const bestChosen = (suggested, chosen, ids) => record('best', { group: groupKey(ids), chosen, accepted: suggested === chosen });
const bestUndone = (chosen) => record('unbest', { chosen });
/** The user said that a group, or one photo of it, was put together wrongly. */
const groupWrong = (ids, whole) => record('wrong', { group: groupKey(ids), whole });
const groupUndone = (ids) => record('unwrong', { group: groupKey(ids) });
/** A suggestion put aside. That may mean "wrong" or "seen it", so it is counted by itself. */
const dismissed = (n, back) => record('dismissed', { n: back ? -n : n });
/** Photos found by content that don't show what was searched for. */
const irrelevant = (n, back) => record('irrelevant', { n: back ? -n : n });

/* ---------------------------------- stories ---------------------------------- */

const storyMade = (story, doc) => record('made', { story, photos: photosIn(doc) });
/** `why`: 'asked', 'length' (another length was chosen) or 'analysis' (by the app, after looking at the photos). */
const storyAgain = (story, doc, why) => record('again', { story, photos: photosIn(doc), why });
const storyEdited = (story, before, after) => {
  const [a, b] = [photosIn(before), photosIn(after)];
  record('edited', a.join() === b.join() ? { story } : { story, photos: b });
};
const draftMade = (story, kind) => record('drafted', { story, kind });
const draftPreferred = (story, kind, doc) => record('draft', { story, kind, photos: photosIn(doc) });
const storyExported = (story, doc) => record('exported', { story, photos: photosIn(doc) });
const storyDeleted = (story) => record('deleted', { story });
/** The preview played for a while (see Player in public/js/story.js). */
const storyWatched = (story) => record('watched', { story });
/** Seconds in which the user was doing something with the story; time away is not sent. */
const storyActive = (story, seconds) => { const n = Math.round(Number(seconds)); if (n > 0) record('active', { story, seconds: Math.min(600, n) }); };
const storyRated = (story, stars) => { const n = Math.round(Number(stars)); if (n >= 1 && n <= 5) record('rated', { story, stars: n }); };

/** Everything that happened to each story, in order. */
function follow(rows, now) {
  const stories = new Map();
  for (const r of rows) {
    if (r.story === undefined) continue;
    let s = stories.get(r.story);
    if (!s) {
      if (r.event !== 'made') continue; // made before the counting began: nothing to compare with
      s = { first: r.photos, proposed: r.photos, photos: r.photos, plus: new Set(), minus: new Set(), added: 0, removed: 0, again: { asked: 0, length: 0 }, seconds: 0, stars: null, watched: false, touched: false, exported: false, deleted: false, last: r.at };
      stories.set(r.story, s);
      continue;
    }
    // The app choosing again by itself, and the preview being left open, aren't somebody at work.
    if (!(r.event === 'again' && r.why === 'analysis')) s.last = r.at;
    const settle = () => { s.added += s.plus.size; s.removed += s.minus.size; s.plus = new Set(); s.minus = new Set(); };
    if (r.event === 'again' || r.event === 'made') {
      if (r.why === 'analysis') { if (!s.watched && !s.touched) s.first = r.photos; } else s.again[r.why === 'length' ? 'length' : 'asked']++;
      settle();
      s.proposed = s.photos = r.photos;
    } else if (r.event === 'draft') {
      settle();
      s.touched = true;
      if (r.photos) s.proposed = s.photos = r.photos;
    } else if (r.event === 'edited') {
      s.touched = true;
      if (!r.photos) continue;
      const [was, is] = [new Set(s.photos), new Set(r.photos)];
      // Taking something out and putting it back is no change.
      for (const p of is) if (!was.has(p) && !s.minus.delete(p)) s.plus.add(p);
      for (const p of was) if (!is.has(p) && !s.plus.delete(p)) s.minus.add(p);
      s.photos = r.photos;
    } else if (r.event === 'exported') { s.exported = true; s.photos = r.photos; }
    else if (r.event === 'watched') s.watched = true;
    else if (r.event === 'active') s.seconds += r.seconds;
    else if (r.event === 'rated') s.stars = r.stars;
    else if (r.event === 'deleted') s.deleted = true;
  }
  for (const s of stories.values()) {
    s.added += s.plus.size;
    s.removed += s.minus.size;
    s.seen = s.watched || s.touched || s.exported || s.stars !== null;
    s.state = s.exported ? 'exported' : s.deleted ? 'deleted' : now - s.last > LEFT_AFTER ? 'left' : 'open';
  }
  return [...stories.values()];
}

const middle = (list) => { const s = [...list].sort((a, b) => a - b); const h = s.length >> 1; return !s.length ? null : s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
const tally = (list, key) => { const out = {}; for (const x of list) out[x[key]] = (out[x[key]] || 0) + 1; return out; };

/** Totals only: no photo, name, word or place is part of it, so it can be shown to others. */
function report(now = Date.now()) {
  const rows = getDb().prepare('SELECT id, at, kind, data FROM evaluation ORDER BY id').all().map((r) => ({ ...JSON.parse(r.data), at: Date.parse(r.at), row: r.id, event: r.kind }));
  const of = (kind) => rows.filter((r) => r.event === kind);

  const best = new Map();
  const wrong = new Map();
  for (const r of rows) {
    const key = r.group === null || r.group === undefined ? `row${r.row}` : r.group;
    if (r.event === 'best') best.set(key, r);
    else if (r.event === 'unbest') { for (const [k, b] of best) if (b.chosen === r.chosen) best.delete(k); } else if (r.event === 'wrong') wrong.set(key, r);
    else if (r.event === 'unwrong') wrong.delete(key);
  }
  const accepted = [...best.values()].filter((b) => b.accepted).length;

  const stories = follow(rows, now);
  const seen = stories.filter((s) => s.seen);
  // Of a deleted story the photos that were left mean nothing.
  const kept = (from) => { const l = seen.filter((s) => s.state !== 'deleted'); return { kept: sum(l, (s) => { const is = new Set(s.photos); return s[from].filter((p) => is.has(p)).length; }), of: sum(l, (s) => s[from].length), stories: l.length }; };
  const worked = stories.filter((s) => s.seconds > 0);
  const rated = stories.filter((s) => s.stars !== null);
  const states = tally(stories, 'state');
  return {
    on: isOn(), since: rows.length ? new Date(rows[0].at).toISOString().slice(0, 10) : null, events: rows.length,
    best: { accepted, changed: best.size - accepted },
    groups: { wrong: wrong.size, judged: new Set([...best.keys(), ...wrong.keys()]).size },
    dismissed: Math.max(0, sum(of('dismissed'), (r) => r.n)),
    irrelevant: Math.max(0, sum(of('irrelevant'), (r) => r.n)),
    stories: {
      made: stories.length, watched: stories.filter((s) => s.watched).length, exported: states.exported || 0, left: states.left || 0, deleted: states.deleted || 0, open: states.open || 0, seen: seen.length,
      first: kept('first'), final: kept('proposed'),
      again: { asked: sum(stories, (s) => s.again.asked), length: sum(stories, (s) => s.again.length) },
      added: sum(seen, (s) => s.added), removed: sum(seen, (s) => s.removed),
      active: { minutes: worked.length ? Math.round(middle(worked.map((s) => s.seconds / 60)) * 10) / 10 : null, stories: worked.length },
      ratings: { given: rated.length, stars: [1, 2, 3, 4, 5].map((n) => rated.filter((s) => s.stars === n).length) },
    },
    drafts: { made: tally(of('drafted'), 'kind'), chosen: tally(of('draft'), 'kind') },
    trials: require('./trials').summary(of('trial')),
  };
}

module.exports = {
  LEFT_AFTER, isOn, setOn, clear, write, report, bestChosen, bestUndone, groupWrong, groupUndone, dismissed, irrelevant,
  storyMade, storyAgain, storyEdited, draftMade, draftPreferred, storyExported, storyDeleted, storyWatched, storyActive, storyRated,
};
