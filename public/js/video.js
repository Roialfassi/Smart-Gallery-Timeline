'use strict';

/*
 * Making a video: choose how it looks, watch it being made, then watch the result.
 * The window can be closed meanwhile; the work goes on and says when it is done.
 */
const VideoMaker = (function () {
  let storyId = null; // set while the video is made from a story
  const PHASES = { preparing: 'Getting the photos ready…', encoding: 'Making the video…', music: 'Adding music…', saving: 'Saving the video…' };
  let scope = null;
  let d = null; // the open dialog
  let running = false;
  let result = null;
  let options = null;
  let seq = 0;
  let previewUrl = null;
  const native = () => (window.sgtNative && window.sgtNative.isElectron ? window.sgtNative : null);

  const request = () => ({
    photoIds: scope.ids, secondsPerPhoto: options.seconds, aspect: options.aspect, quality: options.quality, transition: options.crossfade ? 'crossfade' : 'cut',
    motion: options.motion ? 'kenburns' : 'none', title: options.titled ? options.title : false, musicPath: options.music || undefined,
  });
  const length = (s) => (s < 90 ? `${Math.round(s)} seconds` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`);

  function open(what) {
    if (running) { scope = scope || what; frame('Creating your video'); progress({ phase: 'preparing' }); return; }
    if (!what.ids.length) { toast('Choose some photos first', true); return; }
    storyId = null;
    scope = { ids: what.ids.slice(), title: what.title, what: what.what };
    const named = /^\d[\d,.]* photos?$/.test(scope.title) || scope.title === Search.q ? '' : scope.title;
    options = { seconds: Prefs.get('seconds'), aspect: '16:9', quality: '720p', crossfade: true, motion: true, titled: true, title: named, music: '' };
    setup();
  }
  /** Make the video of a story: everything about it was decided there. */
  const openStory = attempt(async (story) => {
    if (running) { open(scope); return; }
    storyId = story.id;
    scope = { ids: story.doc.scenes.filter((x) => x.photo).map((x) => x.photo), title: story.title };
    await start();
  });
  function frame(title) {
    if (d) { $('h2', d).textContent = title; $('.dialog-body', d).innerHTML = ''; return; }
    d = dialog({ title, cls: 'wide video-dialog', onClose: () => { d = null; seq++; if (previewUrl) URL.revokeObjectURL(previewUrl); previewUrl = null; if (running) toast('Still making your video. It will tell you when it’s ready.'); } });
  }

  function setup() {
    if (storyId) { if (d) d.close(); return; } // changed on the story's own page
    frame('Create video');
    const body = $('.dialog-body', d);
    body.innerHTML = `<div class="video-setup"><div class="video-preview"><img alt="Preview of the video" /><div class="scrub"><input type="range" min="0" max="${scope.ids.length + 1}" value="0" aria-label="Preview another photo" /></div></div>
      <form class="stack" id="videoForm"><label class="field"><span>Title</span><input type="text" maxlength="120" name="title" placeholder="Named after the places and dates" autocomplete="off" /></label>
      <label class="check"><input type="checkbox" name="titled" checked /> Opening and closing title</label></form></div>
      <div class="video-foot"><p id="videoEstimate" role="status"></p><span class="spacer"></span></div>`;
    const form = $('#videoForm', body);
    form.addEventListener('submit', (e) => e.preventDefault());
    form.elements.title.value = options.title;
    const line = (label, control) => { const r = el('div', 'option', `<span>${label}</span>`); r.append(control); form.append(r); };
    const set = (k) => (v) => { options[k] = v; update(); };
    line('Shape', segmented([['16:9', 'Wide'], ['1:1', 'Square'], ['9:16', 'Tall']], options.aspect, set('aspect'), 'Shape'));
    line('Quality', segmented([['720p', 'Standard'], ['1080p', 'High']], options.quality, set('quality'), 'Quality'));
    const speed = el('span', 'speed', `<input type="range" min="1.5" max="8" step="0.5" value="${options.seconds}" aria-label="Seconds for each photo" /><output>${options.seconds} s</output>`);
    $('input', speed).addEventListener('input', (e) => { $('output', speed).textContent = `${e.target.value} s`; set('seconds')(Number(e.target.value)); });
    line('Each photo', speed);
    form.insertAdjacentHTML('beforeend', '<label class="check"><input type="checkbox" name="crossfade" checked /> Fade between photos</label><label class="check"><input type="checkbox" name="motion" checked /> Slow zoom</label>');
    for (const name of ['titled', 'crossfade', 'motion']) form.elements[name].addEventListener('change', (e) => { form.elements.title.disabled = !form.elements.titled.checked; set(name)(e.target.checked); });
    form.elements.title.addEventListener('input', (e) => set('title')(e.target.value));
    if (native()) {
      const music = button('Add music…', { ic: 'plus', run: attempt(async () => { const file = await native().pickAudio(); const path = Array.isArray(file) ? file[0] : file; if (!path) return; options.music = path; $('span', music).textContent = path.split(/[\\/]/).pop(); update(); }) });
      line('Music', music);
    } else form.insertAdjacentHTML('beforeend', '<details><summary>Add music</summary><label class="field"><span>Full path of a sound file</span><input type="text" name="music" autocomplete="off" spellcheck="false" /></label></details>');
    if (form.elements.music) form.elements.music.addEventListener('change', (e) => set('music')(e.target.value.trim()));
    $('.scrub input', body).addEventListener('input', update);
    const go = button('Create video', { cls: 'btn btn-primary', run: start });
    go.id = 'videoStart';
    $('.video-foot', body).append(button('Cancel', { run: () => d.close() }), go);
    update();
  }

  function update() {
    clearTimeout(update.timer);
    update.timer = setTimeout(async () => {
      const mine = ++seq;
      const body = d && $('.dialog-body', d);
      if (!body || !$('#videoEstimate', body)) return;
      try {
        const e = await API.post('/api/export/estimate', request());
        if (mine !== seq) return;
        $('#videoEstimate', body).textContent = `${scope.what ? `From ${scope.what}: ` : ''}${photosText(e.photos)}, ${length(e.durationSeconds)}, about ${Math.max(1, Math.round(e.bytes / 1048576))} MB${e.skipped.length ? `. ${photosText(e.skipped.length)} can’t be used` : ''}`;
        $('#videoStart', body).disabled = false;
        $('.video-preview', body).style.aspectRatio = `${e.width} / ${e.height}`;
        // The opening title, then the photos, then the closing title.
        const at = Number($('.scrub input', body).value);
        const photo = Math.max(0, Math.min(e.photos - 1, at - 1));
        const frame = !options.titled ? photo : at === 0 ? 'title' : at > e.photos ? 'closing' : photo;
        const res = await API.send('POST', '/api/export/preview', { ...request(), frame });
        const blob = await res.blob();
        if (mine !== seq || !d) return;
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = URL.createObjectURL(blob);
        $('.video-preview img', body).src = previewUrl;
      } catch (err) {
        if (mine !== seq) return;
        $('#videoEstimate', body).textContent = err.message;
        $('#videoStart', body).disabled = true;
      }
    }, 150);
  }

  const start = attempt(async () => {
    seq++;
    if (storyId) await API.post(`/api/stories/${storyId}/export`); else await API.post('/api/export/mp4', request());
    running = true;
    result = null;
    App.setJobBusy('export', true);
    const bar = App.jobBar('export', 'Making your video…', () => API.post('/api/export/cancel'));
    $('.job-text', bar.row).after(button('Show', { cls: 'link', run: () => { if (!d) open(scope); } }));
    frame('Creating your video');
    progress({ phase: 'preparing' });
    App.followJob('/api/export/stream', '/api/export/status', 'exportState', (evt) => { bar.progress(label(evt), (evt.percent || 0) / 100); progress(evt); }, (evt) => {
      running = false;
      App.setJobBusy('export', false);
      bar.remove();
      finish(evt);
    });
  });

  function label(evt) {
    const s = evt.etaSeconds;
    const left = !Number.isFinite(s) || s < 5 ? '' : s < 90 ? ` About ${Math.round(s)} s left.` : ` About ${Math.round(s / 60)} min left.`;
    return `${PHASES[evt.phase] || 'Working…'}${left}`;
  }
  function progress(evt) {
    if (!d) return;
    const body = $('.dialog-body', d);
    if (!$('.video-progress', body)) {
      body.innerHTML = '<div class="video-progress"><p role="status"></p><div class="bar"><span></span></div></div>';
      const cancel = button('Stop', { run: () => { cancel.disabled = true; API.post('/api/export/cancel').catch((e) => { cancel.disabled = false; toast(e.message, true); }); } });
      const row = el('div', 'row');
      row.append(button('Keep browsing', { run: () => d.close() }), cancel);
      $('.video-progress', body).append(row);
    }
    $('p', body).textContent = label(evt);
    $('.bar span', body).style.width = `${Math.min(100, evt.percent || 0)}%`;
  }

  function finish(evt) {
    if (evt && evt.phase === 'cancelled') { if (d) setup(); toast('Video stopped'); return; }
    if (!evt || evt.phase === 'fatal') {
      const message = evt ? evt.message || 'Something went wrong.' : 'Lost contact with the export.';
      if (d) { setup(); $('#videoEstimate', d).textContent = ''; }
      toast(`The video couldn’t be made. ${message}`, true);
      return;
    }
    result = evt;
    if (d) showResult(); else toast('Your video is ready', false, { label: 'Watch', run: showResult });
  }

  function showResult() {
    frame('Your video is ready');
    const v = Date.now(); // never the previous video from the browser's cache
    const body = $('.dialog-body', d);
    body.innerHTML = `<video class="video-result" src="/api/export/download?inline=1&v=${v}" controls autoplay></video><div class="video-foot"><p>${photosText(result.photos)}${(result.skipped || []).length ? `. ${photosText(result.skipped.length)} couldn’t be included` : ''}</p><span class="spacer"></span></div>`;
    const foot = $('.video-foot', body);
    foot.append(button(storyId ? 'Back to the story' : 'Change and make again', { run: setup }));
    const n = native();
    if (n) foot.append(button('Show in folder', { ic: 'folder', run: attempt(() => n.showItemInFolder(result.path)) }), button('Save as…', { ic: 'download', cls: 'btn btn-primary', run: attempt(async () => { const saved = await n.saveFileAs(result.path, result.fileName); if (saved) toast('Video saved'); }) }));
    else { const a = el('a', 'btn btn-primary', `${icon('download')}<span>Download video</span>`); a.href = `/api/export/download?v=${v}`; a.download = ''; foot.append(a); }
  }

  return { open, openStory };
})();
