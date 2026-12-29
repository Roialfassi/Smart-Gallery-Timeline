'use strict';

/* Drives Chrome or Edge for scripts/ui-check.js and scripts/bench-ui.js, without extra packages. */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// Without its number the browser doesn't act on a key itself, e.g. Escape on a dialog.
const KEYS = { Escape: 27, Enter: 13, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };

const BROWSERS = [process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];

/**
 * Open `url` in a new headless browser that keeps its files in `tmp`.
 * Resolves with small helpers to click, type, wait and take pictures. With `app`
 * ({ exe, args, env, keepProfile }) it drives the first window of an Electron app instead.
 */
async function openPage(url, { tmp, shots, size = '1400,900', args = [], app = null }) {
  const exe = app ? app.exe : BROWSERS.find((p) => p && fs.existsSync(p));
  if (!exe) throw new Error('Chrome or Edge not found; set CHROME_PATH');
  const common = ['--remote-debugging-port=0', ...(app && app.keepProfile ? [] : [`--user-data-dir=${path.join(tmp, 'chrome')}`])];
  const chrome = app ? spawn(exe, [...common, ...app.args], { env: app.env })
    : spawn(exe, ['--headless=new', ...common, `--window-size=${size}`, '--no-first-run', ...args, 'about:blank']);
  const base = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('Chrome did not start')), 20000);
    chrome.stderr.on('data', (d) => {
      out += d;
      const m = /ws:\/\/([^/]+)\//.exec(out);
      if (m) { clearTimeout(timer); resolve(`http://${m[1]}`); }
    });
  });
  let target;
  for (const end = Date.now() + 20000; !target; await new Promise((r) => setTimeout(r, 100))) {
    target = (await (await fetch(`${base}/json`)).json()).find((t) => t.type === 'page' && (!app || /^http/.test(t.url)));
    if (!target && Date.now() > end) throw new Error('No window opened');
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0;
  const waiting = new Map();
  const errors = [];
  const listeners = new Map(); // CDP event -> callback, e.g. for Tracing.tracingComplete
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id); return; }
    if (listeners.has(m.method)) listeners.get(m.method)(m.params);
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errors.push((d.exception && d.exception.description) || d.text);
    }
    // Map tiles come from the internet and may be unavailable; everything else is ours.
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !/arcgisonline/.test(m.params.entry.url || '')) {
      errors.push(`${m.params.entry.text} ${m.params.entry.url || ''}`);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    waiting.set(++id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  for (const d of ['Runtime', 'Log', 'Page']) await send(`${d}.enable`);
  const js = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`${expression}: ${r.exceptionDetails.exception.description}`);
    return r.result.value;
  };
  const until = async (expression, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (await js(expression)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for: ${expression}`);
  };
  const click = async (selector) => {
    await until(`!!document.querySelector(${JSON.stringify(selector)})`);
    await js(`document.querySelector(${JSON.stringify(selector)}).click()`);
  };
  const key = async (k) => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: KEYS[k] || k.toUpperCase().charCodeAt(0) });
  };
  const shot = async (name) => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
  };
  if (!app) await send('Page.navigate', { url });
  return { js, until, click, key, shot, send, on: (method, fn) => listeners.set(method, fn), errors, close: () => { ws.close(); chrome.kill(); } };
}

module.exports = { openPage };
