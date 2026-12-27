'use strict';

/* Tag editor + recommendation chips (Phase 3), rendered inside the viewer. */

window.Tagging = (function () {
  function isWritable(d) {
    return !!d.writable && ['jpg', 'jpeg'].includes((d.format || '').toLowerCase());
  }

  function render(detail, host) {
    const writable = isWritable(detail);
    host.dataset.photoId = String(detail.id);
    host.innerHTML = `
      <h3>Tags</h3>
      <div class="chips" id="curTags"></div>
      <div id="recos"></div>
      <div class="inline-form">
        <input id="tagInput" placeholder="Add a tag" aria-label="Add a tag" autocomplete="off" />
        <button class="btn" id="addTagBtn" type="button">Add</button>
      </div>
      <div class="muted small">
        ${writable
          ? `<label class="check" title="Other photo apps can then see your tags. The picture isn't changed, and an untouched copy of the original is kept with the catalog (this uses extra disk space). Some HDR photos can't be updated.">
               <input type="checkbox" id="wbCheck" /> Also save tags inside the photo file
             </label>`
          : ['jpg', 'jpeg'].includes((detail.format || '').toLowerCase()) ? 'Tags are kept in the app. The photo file can’t be changed right now.'
            : `Tags are kept in the app. ${esc((detail.format || '').toUpperCase())} files can’t store them inside the file.`}
      </div>`;
    renderChips(detail, host);
    loadRecos(detail, host);
    host.querySelector('#addTagBtn').onclick = () => add(detail, host);
    host.querySelector('#tagInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') add(detail, host); });
  }

  function renderChips(detail, host) {
    const c = host.querySelector('#curTags');
    c.innerHTML = '';
    if (!(detail.tags || []).length) { c.innerHTML = '<span class="muted">No tags yet</span>'; return; }
    for (const t of detail.tags) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.innerHTML = `${esc(t.name)}${t.type === 'automatic' ? ' <small title="Added automatically from the folder name">from folder</small>' : ''}<button type="button" class="chip-x" aria-label="Remove tag ${esc(t.name)}">${icon('close')}</button>`;
      chip.querySelector('button').onclick = () => remove(detail, host, t);
      c.appendChild(chip);
    }
  }

  // Plain-language reason for a suggestion, from whichever signals contributed.
  const REASONS = { spatial: 'taken nearby', temporal: 'from around the same time', folder: 'in the same folder' };
  function recoReason(r) {
    const why = (r.reasons || []).map((x) => `${x.count} of ${x.total} photos ${REASONS[x.signal]}`);
    return why.length ? `Used on ${why.join(', ')}` : '';
  }

  // The tag is always saved in the app; say so plainly when the file was not updated.
  function report(done, r) {
    if (r.writeError) toast(`${done} in the app, but not in the photo file. ${r.writeError.message}`, true);
    else toast(r.wroteBack ? `${done} and updated the photo file` : done);
  }

  function wantsFile(host) {
    const wb = host.querySelector('#wbCheck');
    return !!(wb && wb.checked);
  }

  async function loadRecos(detail, host) {
    const box = host.querySelector('#recos');
    box.innerHTML = '';
    let data;
    try { data = await API.get(`/api/photos/${detail.id}/recommendations`); } catch (_) { return; }
    if (!data.recommendations || !data.recommendations.length) return;
    const wrap = document.createElement('div');
    wrap.className = 'suggested';
    wrap.innerHTML = '<div class="muted small">Suggested</div>';
    const chips = document.createElement('div');
    chips.className = 'chips';
    for (const r of data.recommendations) {
      const c = document.createElement('button');
      c.type = 'button';
      c.className = 'chip add';
      c.innerHTML = `${icon('plus')}${esc(r.name)}`;
      c.title = recoReason(r);
      c.onclick = () => add(detail, host, r.name);
      chips.appendChild(c);
    }
    wrap.appendChild(chips);
    box.appendChild(wrap);
  }

  async function add(detail, host, explicitName) {
    const input = host.querySelector('#tagInput');
    const name = (explicitName || input.value).trim();
    if (!name) return;
    const writeback = wantsFile(host);
    try {
      const r = await API.post(`/api/photos/${detail.id}/tags`, { name, writeback });
      input.value = '';
      detail.tags = r.photo.tags;
      detail.file_size = r.photo.file_size;
      report(`Tagged "${r.names.join('", "')}"`, r);
      renderChips(detail, host);
      loadRecos(detail, host);
      App.loadStats(); // the filter list
    } catch (e) { toast(e.message, true); }
  }

  async function remove(detail, host, tag) {
    const writeback = wantsFile(host);
    try {
      const r = await API.del(`/api/photos/${detail.id}/tags/${tag.id}${writeback ? '?writeback=1' : ''}`);
      detail.tags = r.photo.tags;
      renderChips(detail, host);
      loadRecos(detail, host);
      App.loadStats();
      if (r.writeError) report(`Removed "${tag.name}"`, r);
      else toast(`Removed "${tag.name}"`, false, { label: 'Undo', run: () => undoRemove(detail, host, tag, r.wroteBack) });
    } catch (e) { toast(e.message, true); }
  }

  // Put back exactly what was removed: same origin (yours or the folder's), and
  // in the file only if the removal changed the file. The viewer may have moved on to another photo by now, so only refresh the
  // chips if this photo's panel is still the one showing.
  async function undoRemove(detail, host, tag, writeback) {
    try {
      const r = await API.post(`/api/photos/${detail.id}/tags`, { name: tag.name, source: tag.type, writeback });
      detail.tags = r.photo.tags;
      if (host.dataset.photoId === String(detail.id)) { renderChips(detail, host); loadRecos(detail, host); }
      App.loadStats();
    } catch (e) { toast(e.message, true); }
  }

  return { render };
})();
