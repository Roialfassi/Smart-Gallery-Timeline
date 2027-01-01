'use strict';

/* Small building blocks shared by every view: elements, dates, dialogs, menus, toasts. */

const $ = (sel, from = document) => from.querySelector(sel);
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};

// Escape untrusted text (filenames, EXIF fields, folder and tag names) before it is
// put into any innerHTML template.
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const num = (n) => (n || 0).toLocaleString();
const photosText = (n) => `${num(n)} photo${n === 1 ? '' : 's'}`;

/** Button with an icon; `run` gets the click event. */
function button(label, { ic, cls = 'btn', run, title, iconOnly = false } = {}) {
  const b = el('button', cls, `${ic ? icon(ic) : ''}${iconOnly ? '' : `<span>${esc(label)}</span>`}`);
  b.type = 'button';
  if (iconOnly) b.setAttribute('aria-label', label);
  if (iconOnly || title) b.title = title || label;
  if (run) b.addEventListener('click', run);
  return b;
}

/**
 * Snackbar message. `action` ({ label, run }) adds a button, e.g. Undo, and keeps
 * the message up a little longer so there's time to reach it.
 */
function toast(msg, isErr, action) {
  const t = $('#toast');
  // A chance to undo isn't taken away by news that can wait a moment.
  if (t.dataset.on && t.querySelector('.toast-action') && !action && !isErr) { clearTimeout(t._next); t._next = setTimeout(() => toast(msg), Math.max(0, t._until - Date.now()) + 300); return; }
  t._until = Date.now() + (action || isErr ? 6000 : 3000);
  t.textContent = msg;
  if (action) t.append(button(action.label, { cls: 'toast-action', run: () => { delete t.dataset.on; t.hidePopover(); action.run(); } }));
  t.className = isErr ? 'err' : '';
  liftToast(t);
  clearTimeout(t._timer);
  t.dataset.on = '1';
  t._timer = setTimeout(() => { delete t.dataset.on; t.hidePopover(); }, action || isErr ? 6000 : 3000);
}
/** Take the message away: what it offers has just been done another way. */
function dropToast() { const t = $('#toast'); clearTimeout(t._next); clearTimeout(t._timer); delete t.dataset.on; if (t.matches(':popover-open')) t.hidePopover(); }
/** Put the message above everything, inside the open dialog if any: the rest can't be clicked. */
function liftToast(t) {
  if (t.matches(':popover-open')) t.hidePopover();
  ([...document.querySelectorAll('dialog[open]')].pop() || document.body).append(t);
  t.showPopover();
}
/** A dialog is closing: its message should stay up. */
function keepToast(d) { const t = $('#toast'); if (d.contains(t)) { const on = t.matches(':popover-open') || t.dataset.on; document.body.append(t); if (on) liftToast(t); } }
/** Run an async action and show its error, if any, to the user. */
const attempt = (fn) => async (...args) => { try { return await fn(...args); } catch (e) { toast(e.message, true); return undefined; } };

/* ----------------------------------- Dates ---------------------------------- */

// Photo times are wall-clock times where the photo was taken, with no zone. Read
// them as UTC and format them as UTC, so this computer's own zone never shifts them.
const wall = (s) => new Date(/(Z|[+-]\d\d:\d\d)$/.test(s) ? s : s.length === 10 ? `${s}T00:00:00Z` : `${s}Z`);
const localDate = (p) => p.date_local || p.date_taken;
// Building a formatter is slow, so each one is made once.
const formatter = (options) => { const f = new Intl.DateTimeFormat(undefined, { ...options, timeZone: 'UTC' }); return (s) => f.format(wall(s)); };
const fmtDate = formatter({ weekday: 'short', year: 'numeric', month: 'long', day: 'numeric' });
const fmtDay = formatter({ year: 'numeric', month: 'short', day: 'numeric' });
const fmtDayLong = formatter({ weekday: 'long', month: 'long', day: 'numeric' });
const fmtMonth = formatter({ year: 'numeric', month: 'long' });
const fmtMonthOnly = formatter({ month: 'short' });
const fmtTime = formatter({ hour: '2-digit', minute: '2-digit' });
/** The date of a photo, as far as it is known. */
const dateText = (p) => { const d = localDate(p); return p.date_source === 'user-year' ? d.slice(0, 4) : p.date_source === 'user-month' ? fmtMonth(d) : fmtDate(d); };

/* ----------------------------------- Dialogs --------------------------------- */

/**
 * Open a modal dialog with a title and content. The browser's own <dialog> keeps the
 * keyboard inside it and closes it on Escape. Returns the element; `closed` resolves
 * when it goes away.
 */
function dialog({ title, cls = '', body, actions = [], onClose }) {
  const d = el('dialog', `dialog ${cls}`);
  const head = el('header', 'dialog-head', `<h2>${esc(title)}</h2>`);
  head.append(button('Close', { ic: 'close', cls: 'icon-btn', iconOnly: true, run: () => d.close() }));
  const main = el('div', 'dialog-body');
  main.tabIndex = -1;
  main.autofocus = true; // rather than the Close button; forms move on to their first field
  if (typeof body === 'string') main.innerHTML = body; else if (body) main.append(body);
  d.append(head, main);
  if (actions.length) { const foot = el('footer', 'dialog-foot'); foot.append(...actions); d.append(foot); }
  d.addEventListener('mousedown', (e) => { if (e.target === d) d.close(); });
  d.closed = new Promise((resolve) => d.addEventListener('close', () => { keepToast(d); d.remove(); if (onClose) onClose(d.returnValue); resolve(d.returnValue); }));
  document.body.append(d);
  d.showModal();
  return d;
}

/** Ask for one line of text. Resolves to the text, or null when cancelled. */
function ask({ title, label, value = '', confirm = 'Save', note = '', optional = false }) {
  return new Promise((resolve) => {
    const form = el('form', 'stack', `<label class="field"><span>${esc(label)}</span><input type="text" maxlength="200" autocomplete="off" /></label>${note ? `<p class="muted">${esc(note)}</p>` : ''}`);
    form.id = 'askForm';
    const input = $('input', form);
    input.value = value;
    const ok = el('button', 'btn btn-primary', esc(confirm));
    ok.type = 'submit';
    ok.setAttribute('form', 'askForm');
    let answer = null;
    const d = dialog({ title, cls: 'small', body: form, actions: [button('Cancel', { run: () => d.close() }), ok], onClose: () => resolve(answer) });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text && !optional) { input.focus(); return; }
      answer = text;
      d.close();
    });
    input.select();
  });
}

/** Ask a yes/no question. Resolves to true only when confirmed, and to 'other' for the second choice, if there is one. */
function confirmBox({ title, message, confirm, other, danger = false }) {
  return new Promise((resolve) => {
    let yes = false;
    const d = dialog({
      title, cls: 'small', body: `<p>${esc(message)}</p>`, onClose: () => resolve(yes),
      actions: [button('Cancel', { run: () => d.close() }),
        ...(other ? [button(other, { run: () => { yes = 'other'; d.close(); } })] : []),
        button(confirm, { cls: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, run: () => { yes = true; d.close(); } })],
    });
  });
}

/* ------------------------------------ Menus ----------------------------------- */

/** A menu at the pointer. `back` gets the focus when it closes without a choice. */
function menuAt(x, y, items, back) {
  const at = el('span', 'menu-point');
  at.style.left = `${x}px`;
  at.style.top = `${y}px`;
  at.focus = () => { if (back && back.isConnected) back.focus({ preventScroll: true }); };
  document.body.append(at);
  menu(at, items, { align: 'start', onClose: () => at.remove() });
}

/** Show `content` next to `anchor` until the user clicks elsewhere or presses Escape. */
function popup(anchor, content, { cls = '', align = 'end', onClose } = {}) {
  if (anchor._popup) { anchor._popup.hidePopover(); return null; }
  const p = el('div', `popup ${cls}`);
  p.popover = 'manual';
  p.append(content);
  (anchor.closest('dialog') || document.body).append(p);
  p.showPopover();
  const place = () => {
    const a = anchor.getBoundingClientRect();
    const w = p.offsetWidth;
    const h = p.offsetHeight;
    const left = align === 'end' ? a.right - w : a.left;
    const below = a.bottom + 6 + h <= innerHeight - 8 || a.top < h + 14;
    p.style.left = `${Math.max(8, Math.min(left, innerWidth - w - 8))}px`;
    p.style.top = `${Math.max(8, below ? a.bottom + 6 : a.top - h - 6)}px`;
  };
  place();
  anchor._popup = p;
  anchor.setAttribute('aria-expanded', 'true');
  const outside = (e) => { if (!p.contains(e.target) && !anchor.contains(e.target)) p.hidePopover(); };
  const keys = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); p.hidePopover(); anchor.focus(); return; }
    if (!['ArrowDown', 'ArrowUp'].includes(e.key) || e.target.closest('input')) return;
    const items = [...p.querySelectorAll('button:not(:disabled)')];
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
  };
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', keys, true);
  p.addEventListener('toggle', (e) => {
    if (e.newState !== 'closed') return;
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', keys, true);
    anchor._popup = null;
    anchor.setAttribute('aria-expanded', 'false');
    p.remove();
    if (onClose) onClose();
  });
  p.place = place;
  return p;
}

/** A menu of actions. Items: { label, ic, run, danger, disabled, note } or '-' for a gap. */
function menu(anchor, items, options) {
  const list = el('div', 'menu');
  let p = null;
  for (const it of items.filter(Boolean)) {
    if (it === '-') { list.append(el('hr')); continue; }
    const b = button(it.label, { ic: it.ic, cls: `menu-item${it.danger ? ' danger' : ''}`, run: () => { p.hidePopover(); it.run(); } });
    if (it.note) b.append(el('small', '', esc(it.note)));
    b.disabled = !!it.disabled;
    list.append(b);
  }
  p = popup(anchor, list, options);
  if (p) { const first = $('button:not(:disabled)', p); if (first) first.focus({ preventScroll: true }); }
}

/** A row of choices where exactly one is on. options: [[value, label]] */
function segmented(options, value, onChange, label) {
  const host = el('div', 'segmented');
  host.setAttribute('role', 'group');
  if (label) host.setAttribute('aria-label', label);
  host.set = (v) => { for (const b of host.children) b.setAttribute('aria-pressed', String(b.dataset.value === String(v))); };
  for (const [v, text, ic] of options) {
    const b = button(text, { cls: 'segment', ic, iconOnly: !!ic, run: () => { host.set(v); onChange(v); } });
    b.dataset.value = v;
    host.append(b);
  }
  host.set(value);
  return host;
}

/** A message in place of content: what is going on and what to do about it. */
function emptyState({ ic = 'image', title, text, actions = [] }) {
  const e = el('div', 'empty', `${icon(ic, 'big')}<h2>${esc(title)}</h2><p>${esc(text)}</p>`);
  if (actions.length) { const row = el('div', 'row'); row.append(...actions); e.append(row); }
  return e;
}

/** <img> that fades in once decoded and leaves a quiet placeholder if it can't load. */
function picture(src, alt = '', cls = '') {
  const img = el('img', cls);
  img.decoding = 'async';
  img.alt = alt;
  img.addEventListener('load', () => img.classList.add('loaded'));
  img.addEventListener('error', () => img.classList.add('failed'));
  img.src = src;
  return img;
}
