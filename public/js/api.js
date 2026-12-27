'use strict';

/* Thin fetch wrapper around the catalog API. */
const API = {
  async fail(res) {
    let body = {};
    try { body = await res.json(); } catch (_) { /* not JSON */ }
    const e = new Error(body.message || `Something went wrong (${res.status}).`);
    e.code = body.errorCode;
    e.details = body.details;
    throw e;
  },
  // Part of every image address, so pictures from another project, or from before a
  // photo was edited, are never shown again. While `version` is the server's current
  // one, the browser may keep pictures without asking.
  project: '',
  version: '',
  img: (path, size) => `${path}?${size ? `size=${size}&` : ''}p=${encodeURIComponent(API.project)}&v=${API.version}`,
  async send(method, path, data) {
    let res;
    try {
      res = await fetch(path, data === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    } catch (_) { throw new Error('The app is not responding. If you closed it, start it again.'); }
    if (!res.ok) await API.fail(res);
    return res;
  },
  get: async (path) => (await API.send('GET', path)).json(),
  post: async (path, data) => (await API.send('POST', path, data || {})).json(),
  patch: async (path, data) => (await API.send('PATCH', path, data)).json(),
  del: async (path) => (await API.send('DELETE', path)).json(),

  /** "?a=1&b=2" from an object, skipping null/empty values ("" when none). */
  qs: (params) => {
    const s = new URLSearchParams(Object.entries(params || {}).filter(([, v]) => v != null && v !== '')).toString();
    return s ? `?${s}` : '';
  },

  stats: () => API.get('/api/stats'),
  photo: (id) => API.get(`/api/photos/${id}`),
  photos: async (ids) => (await API.post('/api/photos/batch', { ids })).photos,
  thumb: (id, size) => API.img(`/api/thumb/${id}`, size || 'GRID'),
  // Full-size view: the original, or a server render for HEIC/RAW (which a browser
  // can't display).
  display: (id) => API.img(`/api/display/${id}`),
  layout: (params) => API.get('/api/layout' + API.qs(params)),
  search: (q, suggest = true) => API.get('/api/search' + API.qs({ q, suggest: suggest ? null : 0 })),
  words: (q) => API.get('/api/clusters/words' + API.qs({ q })),

  // Host folder browser
  fsList: (path) => API.get('/api/fs/list' + API.qs({ path })),
  fsMkdir: (parent, name) => API.post('/api/fs/mkdir', { parent, name }),

  // Projects
  projectsActive: () => API.get('/api/projects/active'),
  projectsRecent: () => API.get('/api/projects/recent'),
  newProject: (baseDir, name, confirmed) => API.post('/api/projects/new', { baseDir, name, confirmed }),
  linkProject: (baseDir, name, confirmed) => API.post('/api/projects/link', { baseDir, name, confirmed }),
  openProject: (baseDir) => API.post('/api/projects/open', { baseDir }),
  demoProject: () => API.post('/api/projects/demo', {}),

  // Import / scan
  importFolders: (sources) => API.post('/api/import/folders', { sources }),
  importFiles: (files, subdir) => API.post('/api/import/files', { files, subdir }),
  rescan: (options) => API.post('/api/scan', options || {}),
  cancelScan: () => API.post('/api/scan/cancel'),
};

// Flag letters are drawn with the bundled "Twemoji Country Flags" font (see styles.css),
// because Windows has no flags of its own.
const COUNTRY_FLAG = (cc) => (cc && cc.length === 2
  ? `<span class="flag">${String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65))}</span>` : '');

const COUNTRY_NAME = (() => {
  let names = null;
  try { names = new Intl.DisplayNames(['en'], { type: 'region' }); } catch (_) { /* older engine */ }
  return (cc) => {
    if (!cc) return '';
    try { return (names && names.of(cc.toUpperCase())) || cc; } catch (_) { return cc; }
  };
})();
