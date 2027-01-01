'use strict';

/*
 * The user's own judgement of what the app suggests: counts from everyday use, and a guided
 * evaluation on photos chosen for it. Everything stays in the library.
 */
const Judging = (function () {
  const FEW = 10;
  /** "7 of 12 (58%)". Under ten answers a percentage would only look like a result. */
  const share = (n, of, what) => (!of ? '<span class="muted">Nothing yet</span>' : `<strong>${num(n)} of ${num(of)}</strong> ${what}${of >= FEW ? `, ${Math.round((100 * n) / of)}%` : ''}`);
  const count = (n, what = '') => `<strong>${num(n)}</strong>${what ? ` ${what}` : ''}`;
  const some = (n, one, more) => `${num(n)} ${n === 1 ? one : more}`;
  const DRAFTS = { other: 'other photos', calm: 'calmer', lively: 'livelier', kept: 'an earlier version' };
  const kinds = (o) => Object.entries(o).map(([k, n]) => `${esc(DRAFTS[k] || k)} ${num(n)}`).join(', ');
  const TASK = { family: 'Family event', trip: 'Trip', similar: 'Similar photos', story: 'Story' };

  /** Every line: what, value, and how it is counted. Used on screen and in the saved report. */
  function lines(r) {
    const s = r.stories;
    const t = r.trials;
    const compared = (c) => (c.answers ? `<strong>The app’s ${num(c.app)}</strong>, the simple rule ${num(c.plain)}, no difference ${num(c.same)}, neither ${num(c.neither)}` : '<span class="muted">Not tried yet</span>');
    return [
      ['Suggested photos', [
        ['Suggested best kept', share(r.best.accepted, r.best.accepted + r.best.changed, 'groups'), 'Groups where you pressed “That’s right” or chose another photo. Groups you didn’t judge aren’t counted.'],
        ['Groups put together wrongly', share(r.groups.wrong, r.groups.judged, 'judged groups'), 'Groups you took apart, or removed a photo from.'],
        ['Suggestions dismissed', count(r.dismissed), 'Counted separately: dismissing can mean “wrong” or just “seen it”.'],
        ['Results marked “Not this”', count(r.irrelevant), 'Photos found by what they show that didn’t show it.'],
      ]],
      ['Stories', [
        ['Made', `${count(s.made)}: ${some(s.exported, 'became a video', 'became videos')}, ${num(s.open)} in progress, ${num(s.left)} left unfinished, ${num(s.deleted)} deleted`, 'Left unfinished means no video and untouched for a week.'],
        ['Watched in the preview', share(s.watched, s.made, 'stories'), 'The preview played for at least ten seconds, or to the end.'],
        ['Kept of the first proposal', share(s.first.kept, s.first.of, `photos in ${some(s.first.stories, 'story', 'stories')}`), 'Only stories you watched, changed, rated or made into a video; with or without a video.'],
        ['Kept of the last proposal', share(s.final.kept, s.final.of, `photos in ${some(s.final.stories, 'story', 'stories')}`), 'The same, compared with the last time photos were chosen or a draft was used.'],
        ['Photos chosen again', count(s.again.asked + s.again.length, `times, ${num(s.again.length)} of them for another length`), 'Only when you asked for it.'],
        ['Added by hand', count(s.added, 'photos'), 'What the app had left out. Taking something out and putting it back doesn’t count.'],
        ['Removed by hand', count(s.removed, 'photos'), 'Including photos you swapped.'],
        ['Drafts', Object.keys(r.drafts.made).length || Object.keys(r.drafts.chosen).length ? `Made: ${kinds(r.drafts.made) || 'none'}. Used: ${kinds(r.drafts.chosen) || 'none'}` : '<span class="muted">Nothing yet</span>', 'Which versions you had made, and which you put in place of your story.'],
        ['Time spent on a story', s.active.stories ? `<strong>${s.active.minutes} min</strong>, middle of ${some(s.active.stories, 'story', 'stories')}` : '<span class="muted">Nothing yet</span>', 'Only while you were doing something or watching. After a minute without input the clock stops.'],
        ['Your ratings', s.ratings.given ? s.ratings.stars.map((n, i) => `${i + 1}: ${num(n)}`).join(', ') : '<span class="muted">Nothing yet</span>', 'From 1, not at all, to 5, very much. Also for stories without a video.'],
      ]],
      ['Guided evaluation', [
        ...Object.keys(TASK).map((k) => [TASK[k], compared(t[k]), 'Which selection you preferred without knowing where it came from.']),
        ['Dark or blurred photos', t.dark.meant + t.dark.fault + t.dark.unsure ? `${num(t.dark.fault)} really faulty, ${num(t.dark.meant)} meant that way, ${num(t.dark.unsure)} not sure` : '<span class="muted">Not tried yet</span>', 'Photos the app had flagged.'],
        ['Searches for something you have', t.known.searches ? `${share(t.known.right, t.known.shown, 'shown photos were right')}; something was missing in ${num(t.known.missed)} of ${num(t.known.searches)}` : '<span class="muted">Not tried yet</span>', 'Among the first photos found by what they show.'],
        ['Searches for something you don’t have', t.absent.searches ? `${num(t.absent.none)} of ${num(t.absent.searches)} correctly found nothing; ${num(t.absent.possible)} showed photos it wasn’t sure about, ${num(t.absent.strong)} photos it was sure about` : '<span class="muted">Not tried yet</span>', 'Being sure about something that isn’t there is a mistake.'],
      ]],
    ];
  }

  const open = attempt(async () => {
    const r = await API.get('/api/evaluation');
    const body = el('div', 'stack', '<p>Only you can say whether the suggestions are good. Try them on your own photos, or let the app count while you use it. The answers stay in this library, hold no photos, words or names, and are never sent.</p>');
    const start = el('div', 'judge-start');
    start.append(button('Try it on your photos', { ic: 'check', cls: 'btn btn-primary', run: () => { d.close(); guide(); } }));
    const on = el('label', 'check', '<input type="checkbox" /> Count while I use Clean up and Stories');
    $('input', on).checked = r.on;
    $('input', on).addEventListener('change', attempt(async (e) => { await API.post('/api/evaluation', { on: e.target.checked }); Story.dirty = true; toast(e.target.checked ? 'Counting from now on' : 'Stopped. What was counted is kept until you delete it.'); }));
    start.append(on);
    body.append(start);
    const actions = [];
    if (r.events) {
      body.append(el('p', 'muted small', `Since ${esc(fmtDay(r.since))}. Percentages appear from ten answers on; fewer say little.`));
      for (const [title, rows] of lines(r)) {
        const box = el('details', 'judge-part', `<summary>${title}</summary><dl>${rows.map(([what, value, how]) => `<div><dt>${esc(what)}</dt><dd>${value}<p class="muted small">${esc(how)}</p></dd></div>`).join('')}</dl>`);
        box.open = true;
        body.append(box);
      }
      actions.push(button('Delete all of it', { run: attempt(async () => {
        if (!(await confirmBox({ title: 'Delete your answers and counts?', message: 'All of it goes, for good. Photos, choices and stories stay.', confirm: 'Delete', danger: true }))) return;
        await API.del('/api/evaluation'); d.close(); toast('Deleted');
      }) }), button('Save report…', { ic: 'download', run: () => save(r) }));
    }
    const d = dialog({ title: 'How good are the suggestions?', cls: 'wide', body, actions });
  });

  /** A text file with totals only. Shown first, so that nobody has to take that on trust. */
  function save(r) {
    const plain = (html) => { const n = el('div', '', html); return n.textContent; };
    const text = [`Smart Gallery Timeline: how good are the suggestions?`, `Counted from ${r.since} to ${new Date().toISOString().slice(0, 10)}`, '',
      ...lines(r).flatMap(([title, rows]) => [title.toUpperCase(), ...rows.map(([what, value]) => `${what}: ${plain(value)}`), ''])].join('\r\n');
    const body = el('div', 'stack', '<p>This is the whole report. It holds no photos, file names, people, places or search words.</p>');
    const pre = el('pre', 'judge-report');
    pre.textContent = text;
    body.append(pre);
    const d = dialog({ title: 'Save report', cls: 'wide', body, actions: [
      button('Copy', { ic: 'copy', run: attempt(async () => { await navigator.clipboard.writeText(text); toast('Copied'); }) }),
      button('Save as a file', { ic: 'download', cls: 'btn btn-primary', run: () => {
        const a = el('a');
        a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
        a.download = 'suggestions-report.txt';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        d.close();
      } })] });
  }

  /* ------------------------------ the guided evaluation ------------------------------ */

  const STEPS = [
    ['family', 'A family event', 'Two selections from one occasion. Which would you rather keep?'],
    ['trip', 'A trip', 'The same for a holiday.'],
    ['similar', 'Similar photos', 'Two shots of one moment. Which is better?'],
    ['dark', 'Dark or blurred on purpose', 'Did the app flag photos that are meant to look that way?'],
    ['story', 'A story', 'Two sets of photos for a one-minute story.'],
    ['known', 'Something you have', 'Search for what a photo shows, and mark what is right.'],
    ['absent', 'Something you don’t have', 'Does the app admit that it found nothing?'],
  ];
  const done = new Set();
  let g = null; // the open dialog

  function page(title, body, actions = []) {
    if (!g) g = dialog({ title, cls: 'wide judge', body: el('div'), actions: [el('span')], onClose: () => { g = null; } });
    $('h2', g).textContent = title;
    const main = $('.dialog-body', g);
    main.replaceChildren(body);
    main.scrollTop = 0;
    const foot = $('.dialog-foot', g);
    foot.replaceChildren(...actions);
    foot.hidden = !actions.length;
  }
  const back = () => button('Other questions', { ic: 'left', run: guide });

  function guide() {
    const body = el('div', 'stack', '<p>Pick any of these, in any order. Each takes a minute or two and uses only the photos you choose for it. Where there are two answers, one comes from the app and one from a simple rule; which is which isn’t shown.</p>');
    const list = el('div', 'judge-steps');
    for (const [key, name, note] of STEPS) {
      const b = button(name, { cls: 'judge-step', ic: done.has(key) ? 'check' : undefined, run: attempt(TASKS[key]) });
      b.append(el('small', '', note));
      list.append(b);
    }
    body.append(list);
    page('Try it on your photos', body, [button(done.size ? 'See the results' : 'Close', { cls: done.size ? 'btn btn-primary' : 'btn', run: () => { const see = done.size; g.close(); if (see) open(); } })]);
  }

  /** Let the user name the event a question is about. */
  async function chooseEvent(key, title, text) {
    const { groups } = await API.layout({ mode: 'time', step: Prefs.get('step') });
    const fit = groups.filter((x) => x.photoCount >= 12 && x.photoCount <= 3000);
    if (!fit.length) { page(title, emptyState({ ic: 'image', title: 'No event is large enough', text: 'This needs an event with at least 12 photos.' }), [back()]); return; }
    const body = el('div', 'stack', `<p>${esc(text)}</p>`);
    const find = el('input', 'judge-find');
    find.type = 'search';
    find.placeholder = 'Find an event';
    find.setAttribute('aria-label', 'Find an event');
    const list = el('div', 'judge-events');
    const fill = () => {
      const q = find.value.trim().toLowerCase();
      list.replaceChildren(...fit.filter((x) => `${x.title} ${x.dateLabel}`.toLowerCase().includes(q)).slice(0, 40).map((x) => {
        const b = button(x.title, { cls: 'judge-event', run: attempt(async () => { const { ids } = await API.layout({ mode: 'time', step: Prefs.get('step'), group: x.id, order: 'oldest' }); await compare(key, title, ids, x.title); }) });
        b.prepend(picture(API.thumb(x.coverPhotoId)));
        b.append(el('small', '', `${esc(x.dateLabel)}, ${photosText(x.photoCount)}`));
        return b;
      }));
    };
    find.addEventListener('input', fill);
    fill();
    body.append(find, list);
    page(title, body, [back()]);
  }

  async function compare(key, title, ids, name, best) {
    const r = await API.post('/api/evaluation/compare', { task: key, ids, best });
    if (r.alike) { page(title, el('p', '', 'Both ways of choosing pick the same photos here, so there is nothing to compare. Try another one.'), [back()]); return; }
    const body = el('div', 'stack', `<p>${{ similar: 'Which of these would you keep?', story: `Two sets for a one-minute story about ${esc(name)}. Which tells it better?` }[key] || `Two selections from ${esc(name)}. Which would you rather keep?`}</p>`);
    const sides = el('div', `judge-sides${key === 'similar' ? ' judge-pair' : ''}`);
    const answer = (choice) => attempt(async () => {
      await API.post('/api/evaluation/answer', { token: r.token, choice });
      done.add(key);
      if (key === 'similar') { await TASKS.similar(); return; }
      toast('Thank you. Kept with the other answers.');
      guide();
    });
    r.options.forEach((list, i) => {
      const side = el('section', '', `<h3>Selection ${i + 1}</h3>`);
      const photos = el('div', 'judge-photos');
      list.forEach((id) => { const p = picture(API.thumb(id, key === 'similar' ? 'PREVIEW' : undefined)); photos.append(p); });
      side.append(photos, button(`I prefer ${i ? 'the second' : 'the first'}`, { cls: 'btn btn-primary', run: answer(i) }));
      sides.append(side);
    });
    body.append(sides);
    page(title, body, [back(), el('span', 'spacer'), button('Neither is good', { run: answer('neither') }), button('No difference', { run: answer('same') })]);
  }

  const seen = new Set(); // groups already asked about
  const TASKS = {
    family: () => chooseEvent('family', 'A family event', 'Choose an occasion with people you know, such as a birthday or a visit.'),
    trip: () => chooseEvent('trip', 'A trip', 'Choose a holiday or an excursion.'),
    story: () => chooseEvent('story', 'A story', 'Choose something you would like to make a story of.'),
    async similar() {
      const { groups } = await API.get('/api/suggestions');
      const left = groups.filter((x) => x.best && !x.exact && !x.settled && !x.dismissed && !seen.has(x.ids.join()));
      if (!left.length) {
        page('Similar photos', emptyState({ ic: 'image', title: seen.size ? 'That was the last one' : 'No similar photos yet', text: seen.size ? 'Every group has been compared.' : 'Open Open Clean up first, so that the app can look for them.' }), [back()]);
        return;
      }
      const x = left[Math.floor(Math.random() * left.length)];
      seen.add(x.ids.join());
      await compare('similar', 'Similar photos', x.ids, '', x.best);
    },
    async dark() {
      const { issues } = await API.get('/api/suggestions');
      const ids = [...new Set([...issues.blurry.ids, ...issues.dark.ids])].slice(0, 12);
      if (!ids.length) { page('Dark or blurred on purpose', emptyState({ ic: 'check', title: 'Nothing was flagged', text: 'Either there are no such photos, or they haven’t been looked at yet. Clean up does that.' }), [back()]); return; }
      const says = new Map();
      const body = el('div', 'stack', '<p>The app thinks these are too dark or blurred. What do you say?</p>');
      const list = el('div', 'judge-flags');
      for (const id of ids) {
        const n = el('figure');
        n.append(picture(API.thumb(id, 'PREVIEW')), segmented([['fault', 'Went wrong'], ['meant', 'Meant that way'], ['unsure', 'Not sure']], null, (v) => { says.set(id, v); ok.disabled = false; }, 'Your answer'));
        list.append(n);
      }
      body.append(list);
      const ok = button('Done', { cls: 'btn btn-primary', run: attempt(async () => {
        const n = (v) => [...says.values()].filter((x) => x === v).length;
        await API.post('/api/evaluation/note', { task: 'dark', meant: n('meant'), fault: n('fault'), unsure: n('unsure') });
        done.add('dark');
        toast('Thank you. Photos you skipped aren’t counted.');
        guide();
      }) });
      ok.disabled = true;
      page('Dark or blurred on purpose', body, [back(), el('span', 'spacer'), ok]);
    },
    known: () => searchFor('known', 'Something you have', 'Describe something you know is in your photos, like “a birthday cake” or “a red boat”.'),
    absent: () => searchFor('absent', 'Something you don’t have', 'Describe something none of your photos shows, like “a penguin”.'),
  };

  async function searchFor(key, title, text) {
    const body = el('div', 'stack', `<p>${esc(text)}</p>`);
    const form = el('form', 'inline-form', '<label class="field"><span>What it shows</span><input type="text" maxlength="120" autocomplete="off" /></label><button class="btn btn-primary" type="submit">Search</button>');
    const out = el('div', 'stack');
    body.append(form, out);
    form.addEventListener('submit', attempt(async (e) => {
      e.preventDefault();
      const q = $('input', form).value.trim();
      if (!q) return;
      const r = await API.get(`/api/search/visual${API.qs({ q })}`);
      out.replaceChildren();
      if (r.state !== 'ok') { out.append(el('p', '', r.state === 'exact' ? 'Those words are a place, a date or a tag. Describe what the picture shows.' : r.state === 'language' ? 'This kind of search only understands English words.' : 'Finding photos by what they show isn’t set up in this library. You can do that in Settings.')); return; }
      const ids = [...r.strong, ...r.possible].slice(0, 12);
      if (key === 'absent') {
        const say = { strong: 'The app says that some of these look like it.', possible: 'The app says that these might be it, and that it isn’t sure.', none: 'The app says that it found nothing.' }[r.level];
        out.append(el('p', '', `${say} ${ids.length ? 'Is it really in none of them?' : ''}`), photosOf(ids));
        foot([ids.length && button('One of them does show it', { run: () => { toast('Then this one doesn’t count. Try something else.'); searchFor(key, title, text); } }),
          button(ids.length ? 'None shows it' : 'Right, there is none', { cls: 'btn btn-primary', run: attempt(async () => { await API.post('/api/evaluation/note', { task: 'absent', level: r.level }); done.add('absent'); toast('Thank you. Your words weren’t kept.'); searchFor(key, title, text); }) })]);
        return;
      }
      const right = new Set();
      out.append(el('p', '', ids.length ? `Press every photo that shows “${esc(r.words)}”.` : 'The app found nothing. Is there such a photo?'), photosOf(ids, right));
      const finish = (missed) => attempt(async () => { await API.post('/api/evaluation/note', { task: 'known', shown: ids.length, right: right.size, missed }); done.add('known'); toast('Thank you. Your words weren’t kept.'); searchFor(key, title, text); });
      foot([el('span', 'muted', 'Is one you know missing?'), button('Not sure', { run: finish(null) }), button('Yes', { run: finish(true) }), button('No', { run: finish(false) })]);
    }));
    const foot = (list) => $('.dialog-foot', g).replaceChildren(back(), el('span', 'spacer'), ...list.filter(Boolean));
    page(title, body, [back()]);
    $('input', form).focus();
  }
  function photosOf(ids, right) {
    const box = el('div', 'pick-grid');
    ids.forEach((id, i) => {
      if (!right) { const p = picture(API.thumb(id)); const n = el('span', 'pick'); n.append(p); box.append(n); return; }
      const b = button(`Photo ${i + 1}`, { cls: 'pick', iconOnly: true, run: () => { if (!right.delete(id)) right.add(id); b.setAttribute('aria-pressed', String(right.has(id))); } });
      b.setAttribute('aria-pressed', 'false');
      b.append(picture(API.thumb(id)));
      box.append(b);
    });
    return box;
  }

  return { open, guide };
})();
