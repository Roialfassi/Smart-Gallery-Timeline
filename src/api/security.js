'use strict';

const net = require('net');

/**
 * Access rules for the local API.
 *
 * Binding to loopback keeps other machines out, but not web pages: any site open
 * in the user's browser can send requests to 127.0.0.1, and a hostile domain can
 * re-point its own name at 127.0.0.1 (DNS rebinding) to read the answers. So:
 *   - the Host header must name this server, which defeats rebinding;
 *   - requests a browser labels as coming from another site are refused.
 *
 * This does not separate accounts on a shared computer: a program run by another
 * signed-in user can still reach the port.
 */

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function isLoopbackBind(host) {
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(String(host || ''));
}

function parseHost(header) {
  const m = /^(\[[0-9a-f:.]+\]|[^:/\s@]+)(?::(\d{1,5}))?$/i.exec(String(header || ''));
  return m ? { name: m[1].toLowerCase(), port: m[2] ? Number(m[2]) : 80 } : null;
}

function hostAllowed(header, localPort, allowRemote) {
  const h = parseHost(header);
  if (!h || h.port !== localPort) return false;
  if (LOOPBACK.has(h.name)) return true;
  // Rebinding needs a DNS name, so a literal IP address is safe to accept when
  // the user has deliberately opened the server to their network.
  return !!allowRemote && net.isIP(h.name.replace(/^\[|\]$/g, '')) !== 0;
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://server.arcgisonline.com",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function guard({ allowRemote = false } = {}) {
  return (req, res, next) => {
    res.set({
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    const refuse = () => res.status(403).json({
      errorCode: 'FORBIDDEN', message: 'This request did not come from the app.', details: {},
    });
    if (!hostAllowed(req.headers.host, req.socket.localPort, allowRemote)) return refuse();

    const origin = req.headers.origin;
    if (origin && origin.toLowerCase() !== `http://${req.headers.host}`.toLowerCase()) return refuse();
    // Following a link to the app is fine; another site calling the API is not.
    const site = req.headers['sec-fetch-site'];
    if (req.path.startsWith('/api') && (site === 'cross-site' || site === 'same-site')) return refuse();
    next();
  };
}

module.exports = { guard, hostAllowed, isLoopbackBind };
