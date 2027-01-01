'use strict';

/**
 * Listen on this computer only, on the same port every time. The page keeps the theme, recent
 * searches and where the user was in browser storage, which belongs to an address including
 * its port: on a new port each start, everything would be forgotten each time.
 * If something else holds the port, any other one does for now and the first stays remembered.
 */
async function listen(app, settings) {
  const on = (port) => new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1');
    server.once('listening', () => resolve(server));
    server.once('error', reject);
  });
  const known = settings.get('port');
  if (Number.isInteger(known) && known > 1023 && known < 65536) {
    try { return await on(known); } catch (_) { return on(0); }
  }
  const server = await on(0);
  settings.set({ port: server.address().port });
  return server;
}

module.exports = { listen };
