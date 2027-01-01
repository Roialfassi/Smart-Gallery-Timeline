'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { api, add, newProject, getDb } = require('../test-support/catalog');
const evaluation = require('../src/services/analysis/evaluation');
const trials = require('../src/services/analysis/trials');
const stories = require('../src/services/stories');

const day = (d, h = 10) => `2024-05-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00`;
const scenes = (photos) => ({ scenes: photos.map((photo) => ({ type: 'photo', photo })) });
function fresh(name) { newProject(name); evaluation.setOn(true); }
const report = async () => (await api('GET', '/api/evaluation')).body;

test('evaluation: a story nobody opened says nothing about its photos', async () => {
  fresh('unseen');
  evaluation.storyMade(1, scenes([1, 2, 3, 4]));
  evaluation.storyAgain(1, scenes([1, 2, 5, 6]), 'analysis');
  const { stories: s } = await report();
  assert.deepStrictEqual([s.made, s.seen, s.open], [1, 0, 1]);
  assert.deepStrictEqual(s.first, { kept: 0, of: 0, stories: 0 });
  assert.deepStrictEqual(s.again, { asked: 0, length: 0 }, 'the app choosing again is not a request of the user');
});

test('evaluation: retention of the first and the last proposal, additions and removals', async () => {
  fresh('kept');
  evaluation.storyMade(1, scenes([1, 2, 3, 4]));
  evaluation.storyWatched(1);
  evaluation.storyEdited(1, scenes([1, 2, 3, 4]), scenes([1, 2, 3])); // 4 out
  evaluation.storyEdited(1, scenes([1, 2, 3]), scenes([1, 2, 3, 4])); // and back: no change
  evaluation.storyEdited(1, scenes([1, 2, 3, 4]), scenes([1, 2, 9])); // two out, one in
  evaluation.storyAgain(1, scenes([1, 5, 6, 7]), 'asked');
  evaluation.storyEdited(1, scenes([1, 5, 6, 7]), scenes([1, 5, 6]));
  const { stories: s } = await report();
  assert.deepStrictEqual(s.first, { kept: 1, of: 4, stories: 1 });
  assert.deepStrictEqual(s.final, { kept: 3, of: 4, stories: 1 });
  assert.deepStrictEqual([s.added, s.removed, s.again.asked], [1, 3, 1]);
});

test('evaluation: stories that never became a video count too, as open, left unfinished or deleted', () => {
  fresh('states');
  for (const id of [1, 2, 3, 4]) evaluation.storyMade(id, scenes([1, 2]));
  evaluation.storyExported(1, scenes([1, 2]));
  evaluation.storyDeleted(2);
  evaluation.storyRated(3, 2);
  getDb().prepare(`UPDATE evaluation SET at = ? WHERE json_extract(data, '$.story') = 4`).run(new Date(Date.now() - evaluation.LEFT_AFTER - 1000).toISOString());
  const { stories: s } = evaluation.report();
  assert.deepStrictEqual([s.made, s.exported, s.deleted, s.left, s.open], [4, 1, 1, 1, 1]);
  assert.deepStrictEqual(s.ratings, { given: 1, stars: [0, 1, 0, 0, 0] }, 'a rating needs no video');
});

test('evaluation: working time is what the page reported, not the time between start and end', () => {
  fresh('time');
  evaluation.storyMade(1, scenes([1, 2]));
  getDb().prepare('UPDATE evaluation SET at = ?').run(new Date(Date.now() - 5 * 3600000).toISOString());
  evaluation.storyActive(1, 60);
  evaluation.storyActive(1, 30);
  evaluation.storyActive(1, 99999); // one message is at most ten minutes
  evaluation.storyActive(1, -5);
  assert.deepStrictEqual(evaluation.report().stories.active, { minutes: 11.5, stories: 1 });
});

test('evaluation: the last word on a group counts, and undoing takes the answer back', () => {
  fresh('groups');
  evaluation.bestChosen(1, 1, [1, 2, 3]);
  evaluation.bestChosen(1, 2, [1, 2, 3]);
  evaluation.bestChosen(5, 5, [5, 6]);
  assert.deepStrictEqual(evaluation.report().best, { accepted: 1, changed: 1 });
  evaluation.bestUndone(5);
  evaluation.groupWrong([8, 9], true);
  evaluation.groupWrong([1, 2, 3], false);
  evaluation.groupUndone([8, 9]);
  const r = evaluation.report();
  assert.deepStrictEqual([r.best, r.groups], [{ accepted: 0, changed: 1 }, { wrong: 1, judged: 1 }]);
});

test('evaluation: nothing is written while it is off, and deleting leaves nothing', async () => {
  newProject('off');
  evaluation.storyMade(1, scenes([1]));
  evaluation.storyRated(1, 5);
  assert.strictEqual((await report()).events, 0);
  await api('POST', '/api/evaluation', { on: true });
  evaluation.storyMade(1, scenes([1]));
  assert.strictEqual((await report()).events, 1);
  await api('DELETE', '/api/evaluation');
  assert.strictEqual(getDb().prepare('SELECT COUNT(*) FROM evaluation').pluck().get(), 0);
});

test('guided evaluation: which choice is the app’s is not given away, and is counted right', async () => {
  newProject('blind');
  const ids = Array.from({ length: 40 }, (_, i) => add({ at: day(1 + Math.floor(i / 10), 8 + (i % 10)), sharp: i % 3 }));
  const sides = new Set();
  for (let i = 0; i < 12; i++) {
    const { body } = await api('POST', '/api/evaluation/compare', { task: 'similar', ids: ids.slice(0, 3), best: ids[2] });
    assert.deepStrictEqual(Object.keys(body).sort(), ['options', 'token']);
    const side = body.options.findIndex((o) => o[0] === ids[2]);
    sides.add(side);
    await api('POST', '/api/evaluation/answer', { token: body.token, choice: i % 2 ? side : 1 - side });
    const again = await api('POST', '/api/evaluation/answer', { token: body.token, choice: side });
    assert.strictEqual(again.status, 400, 'one answer per question');
  }
  assert.strictEqual(sides.size, 2, 'the side changes');
  const t = (await report()).trials;
  assert.deepStrictEqual(t.similar, { answers: 12, app: 6, plain: 6, same: 0, neither: 0 });
  const story = (await api('POST', '/api/evaluation/compare', { task: 'story', ids })).body;
  assert.strictEqual(story.options[0].length, story.options[1].length, 'the number of photos doesn’t tell them apart');
  assert.strictEqual(stories.list().length, 0, 'asking makes no story');
});

test('guided evaluation: only counts are kept, and impossible ones are refused', async () => {
  newProject('notes');
  await api('POST', '/api/evaluation/note', { task: 'known', shown: 10, right: 7, missed: true, words: 'my secret dog', ids: [1] });
  await api('POST', '/api/evaluation/note', { task: 'absent', level: 'strong', words: 'yacht' });
  await api('POST', '/api/evaluation/note', { task: 'dark', meant: 3, fault: 1, unsure: 0 });
  assert.strictEqual((await api('POST', '/api/evaluation/note', { task: 'known', shown: 1, right: 7 })).status, 400);
  const kept = getDb().prepare('SELECT group_concat(data) FROM evaluation').pluck().get();
  assert.ok(!/secret|yacht|ids/.test(kept));
  const t = (await report()).trials;
  assert.deepStrictEqual([t.known, t.absent, t.dark], [{ searches: 1, shown: 10, right: 7, missed: 1 }, { searches: 1, strong: 1, possible: 0, none: 0 }, { meant: 3, fault: 1, unsure: 0 }]);
  assert.deepStrictEqual(trials.spread([1, 2, 3, 4, 5, 6, 7, 8], 4), [2, 4, 6, 8]);
});

test('a scene locked while photos are being chosen again is kept', async () => {
  newProject('locks');
  const ids = Array.from({ length: 60 }, (_, i) => add({ at: day(1 + Math.floor(i / 10), 8 + (i % 10)) }));
  const s = await stories.make(ids, { length: 30 });
  const doc = JSON.parse(JSON.stringify(s.doc));
  const unused = ids.find((id) => !doc.scenes.some((x) => x.photo === id));
  const at = doc.scenes.findIndex((x) => x.type === 'photo');
  Object.assign(doc.scenes[at], { photo: unused, locked: true });
  doc.options.theme = 'journal';
  const running = stories.rebuild(s.id);
  stories.update(s.id, { doc });
  const after = await running;
  assert.ok(after.doc.scenes.some((x) => x.photo === unused && x.locked));
  assert.strictEqual(after.doc.options.theme, 'journal', 'nor is a style chosen meanwhile lost');
});
