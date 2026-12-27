'use strict';

const config = require('./config');
const { createApp, shutdown } = require('./api/server');
const { isLoopbackBind } = require('./api/security');
const geocode = require('./services/geocode');

// The server always starts with no project open, so the web UI lands on the
// project launcher ("choose a project"). Recent projects are still listed
// there for one-click reopening — we just don't auto-open the last one.

/** Is the thing already listening on our port another copy of this app? */
async function alreadyRunning(url) {
  try {
    const r = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2000) });
    const body = await r.json();
    return r.ok && body.app === 'smart-gallery-timeline';
  } catch (_) {
    return false;
  }
}

function main() {
  const { HOST, PORT } = config.server;
  if (!isLoopbackBind(HOST) && process.env.SGT_ALLOW_REMOTE !== '1') {
    console.error(`Refusing to listen on ${HOST}: anyone on your network could browse your photos and folders.`);
    console.error('There is no sign-in. If you accept that risk, set SGT_ALLOW_REMOTE=1.');
    process.exitCode = 1;
    return;
  }

  const url = `http://${HOST}:${PORT}`;
  const server = createApp().listen(PORT, HOST, (e) => {
    if (e) return; // Express also passes listen errors here; handled below
    console.log('Smart Gallery Timeline');
    console.log(`  Server:   ${url}`);
    console.log('  Project:  none — open or create one in the app');
    console.log(`  Geocoder: ${geocode.isLoaded() ? 'offline country dataset loaded' : 'dataset MISSING (run scripts/build-countries.js)'}`);
    console.log('\nOpen the URL in your browser, then create or open a project.');
  });

  server.on('error', async (e) => {
    process.exitCode = 1;
    if (e.code !== 'EADDRINUSE') { console.error(`Could not start the server: ${e.message}`); return; }
    if (await alreadyRunning(url)) {
      console.log(`Smart Gallery Timeline is already running at ${url}`);
      process.exitCode = 0;
    } else {
      console.error(`Port ${PORT} is used by another program. Set PORT to a different number and try again.`);
    }
  });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await shutdown();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main();
