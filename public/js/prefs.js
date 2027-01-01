'use strict';

/* Preferences and "where was I", kept in this browser only. */
const Prefs = (function () {
  const KEY = 'sgt.prefs';
  const DEFAULTS = { theme: 'system', rowHeight: 210, order: 'newest', step: 8, mode: 'time', display: 'photos', drawer: false, eventMap: true, viewerInfo: true, seconds: 3, crossfade: true, slideMap: true, streets: null, mapBy: 'trip', mapUntagged: true, mapRoutes: true };
  const read = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (_) { return fallback; }
  };
  const write = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* private window: just forget */ } };
  let prefs = { ...DEFAULTS, ...read(KEY, {}) };

  function applyTheme() {
    const dark = prefs.theme === 'dark' || (prefs.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  applyTheme(); // this script runs in the head, so the page never flashes the wrong theme

  return {
    get: (k) => prefs[k],
    set(k, v) { prefs[k] = v; write(KEY, prefs); if (k === 'theme') applyTheme(); },
    // Per library: recent searches, last view and scroll position.
    project: (k, fallback) => read(`sgt.${API.project}.${k}`, fallback),
    setProject: (k, v) => { if (API.project) write(`sgt.${API.project}.${k}`, v); },
  };
})();
