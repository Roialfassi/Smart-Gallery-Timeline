'use strict';

/*
 * Keeps the window on the app. Links elsewhere open in the system browser, and only
 * web and mail links: other schemes can start programs on Windows.
 */

const EXTERNAL_SCHEMES = new Set(['https:', 'mailto:']);

function parse(url) {
  try { return new URL(url); } catch (_) { return null; }
}

function isAppUrl(url, origin) {
  const u = parse(url);
  return Boolean(u && origin && u.origin === origin);
}

function isExternalUrl(url) {
  const u = parse(url);
  return Boolean(u && EXTERNAL_SCHEMES.has(u.protocol));
}

function createExternalOpener(shell, log = console) {
  return (url) => {
    if (!isExternalUrl(url)) {
      log.warn('[navigation] refused to open a link of type ' + ((parse(url) || {}).protocol || 'unknown'));
      return;
    }
    Promise.resolve(shell.openExternal(url)).catch((e) => log.warn('[navigation] ' + e.message));
  };
}

/** `getOrigin` returns the app's own origin, e.g. http://127.0.0.1:51234. */
function guardNavigation(contents, { getOrigin, openExternal }) {
  const guard = (event, legacyUrl) => {
    const url = event.url || legacyUrl;
    if (isAppUrl(url, getOrigin())) return;
    event.preventDefault();
    if (isExternalUrl(url)) openExternal(url); // a dropped file is just ignored
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
}

module.exports = { isAppUrl, isExternalUrl, createExternalOpener, guardNavigation };
