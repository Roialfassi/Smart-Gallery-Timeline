'use strict';

/*
 * One way out of the app, shared by closing the window, Quit and the updater: ask
 * first if a job is running, then stop the engine cleanly, but never wait forever.
 */

/**
 * @param busy      () => null, or what is running, e.g. "a video export"
 * @param ask       async (job) => true to quit anyway
 * @param shutdown  async () => stops jobs and closes the catalog
 */
function createQuitGuard({ busy, ask, shutdown, timeoutMs = 10000, log = console }) {
  let done = false;
  let asking = null;
  let stopping = null;

  async function confirm() {
    let job = null;
    try { job = busy(); } catch (e) { log.error('[quit] could not tell whether a job is running: ' + e.message); }
    if (!job) return true;
    if (!asking) asking = Promise.resolve(ask(job)).finally(() => { asking = null; });
    return asking;
  }

  function finish() {
    if (!stopping) {
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => { log.error('[quit] the engine did not stop in time'); resolve(); }, timeoutMs);
      });
      const stopped = Promise.resolve().then(shutdown).catch((e) => log.error('[quit] shutdown failed: ' + e.message));
      stopping = Promise.race([stopped, timeout]).then(() => { clearTimeout(timer); done = true; });
    }
    return stopping;
  }

  return {
    confirm,
    finish,
    isDone: () => done,
    /** Resolves true once it is safe to quit, or false when the user chose to stay. */
    async request() {
      if (!stopping && !(await confirm())) return false;
      await finish();
      return true;
    },
  };
}

module.exports = { createQuitGuard };
