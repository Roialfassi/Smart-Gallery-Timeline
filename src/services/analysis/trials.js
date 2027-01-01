'use strict';

/**
 * The guided evaluation: small questions about photos the user picks for it. Where two answers are
 * compared, one is the app's choice and one a plain rule (photos evenly spread over time,
 * or the first shot of a group). Which is which stays here, in memory, so neither the page
 * nor the person looking at it can know.
 *
 * What is kept is the task and the answer: no photo, word, name or place.
 */

const crypto = require('crypto');
const curation = require('./curation');

const COMPARED = ['family', 'trip', 'similar', 'story'];
const LEVELS = ['strong', 'possible', 'none'];
const open = new Map(); // token -> { task, app: which side is the app's }
const MOST_OPEN = 50;
const fail = (message) => Object.assign(new Error(message), { errorCode: 'VALIDATION_ERROR', status: 400 });

/** `count` of the ids, evenly spread. They come in time order. */
function spread(ids, count) {
  if (ids.length <= count) return [...ids];
  return Array.from({ length: count }, (_, i) => ids[Math.floor(((i + 0.5) * ids.length) / count)]);
}

function shuffle(task, app, plain) {
  const token = crypto.randomUUID();
  const first = crypto.randomInt(2);
  open.set(token, { task, app: first });
  if (open.size > MOST_OPEN) open.delete(open.keys().next().value);
  return { token, options: first === 0 ? [app, plain] : [plain, app] };
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Two selections to choose between. `ids`: the photos of the event or group, oldest first.
 * Returns { token, options: [ids, ids] }, or { alike: true } when both rules agree.
 */
async function compare(task, ids, { best } = {}) {
  if (!COMPARED.includes(task)) throw fail('Unknown question.');
  let app;
  let plain;
  if (task === 'similar') {
    if (ids.length < 2 || !ids.includes(best)) throw fail('Choose a group of similar photos.');
    app = [best];
    plain = [ids[0] === best ? ids[ids.length - 1] : ids[0]];
  } else {
    if (ids.length < 12) throw fail('Choose something with at least 12 photos.');
    if (task === 'story') {
      const { doc } = await require('../stories').propose(ids, { length: 60 });
      app = doc.scenes.filter((s) => s.type === 'photo').map((s) => s.photo);
    } else app = curation.best(ids, Math.min(12, Math.max(4, Math.round(ids.length / 4)))).ids;
    const order = new Map(ids.map((id, i) => [id, i]));
    app = [...app].sort((a, b) => order.get(a) - order.get(b));
    plain = spread(ids, app.length);
  }
  if (same(app, plain)) return { alike: true };
  return shuffle(task, app, plain);
}

/** `choice`: 0 or 1 for a side, 'same' or 'neither'. */
function answer(token, choice) {
  const t = open.get(token);
  if (!t) throw fail('That question was answered already or is out of date.');
  if (![0, 1, 'same', 'neither'].includes(choice)) throw fail('Choose one of the answers.');
  open.delete(token);
  keep({ task: t.task, choice: typeof choice === 'number' ? (choice === t.app ? 'app' : 'plain') : choice });
}

const whole = (v) => { const n = Math.round(Number(v)); if (!Number.isFinite(n) || n < 0 || n > 1000) throw fail('That number can’t be right.'); return n; };
/** The questions that aren't comparisons. Only these fields are ever kept. */
function note({ task, meant, fault, unsure, shown, right, missed, level }) {
  if (task === 'dark') keep({ task, meant: whole(meant), fault: whole(fault), unsure: whole(unsure) });
  else if (task === 'known') { const [n, r] = [whole(shown), whole(right)]; if (r > n) throw fail('That number can’t be right.'); keep({ task, shown: n, right: r, missed: missed === true ? 'yes' : missed === false ? 'no' : 'unsure' }); } else if (task === 'absent' && LEVELS.includes(level)) keep({ task, level });
  else throw fail('Unknown question.');
}
// Doing the evaluation is the consent to keep its answers, whether or not everyday counting is on.
const keep = (data) => require('./evaluation').write('trial', data);

function summary(rows) {
  const out = {};
  for (const task of COMPARED) {
    const l = rows.filter((r) => r.task === task);
    const n = (c) => l.filter((r) => r.choice === c).length;
    out[task] = { answers: l.length, app: n('app'), plain: n('plain'), same: n('same'), neither: n('neither') };
  }
  const total = (task, k) => rows.filter((r) => r.task === task).reduce((n, r) => n + r[k], 0);
  const known = rows.filter((r) => r.task === 'known');
  const absent = rows.filter((r) => r.task === 'absent');
  out.dark = { meant: total('dark', 'meant'), fault: total('dark', 'fault'), unsure: total('dark', 'unsure') };
  out.known = { searches: known.length, shown: total('known', 'shown'), right: total('known', 'right'), missed: known.filter((r) => r.missed === 'yes').length };
  out.absent = { searches: absent.length, ...Object.fromEntries(LEVELS.map((v) => [v, absent.filter((r) => r.level === v).length])) };
  return out;
}

module.exports = { compare, answer, note, summary, spread };
