'use strict';

const { fork } = require('child_process');

/**
 * One child process that answers one message at a time. It is started when first needed
 * and replaced if it crashes or takes longer than `timeout` over one answer.
 */
function lane(file, args = [], { timeout = 60000, gone: message = 'The process stopped' } = {}) {
  let child = null;
  let settle = null;
  const start = () => {
    child = fork(file, args, { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', windowsHide: true });
    const own = child;
    const gone = () => { if (child === own) child = null; if (settle && settle.child === own) settle.done({ error: message, gone: true }); };
    own.on('message', (m) => { if (settle && settle.child === own) settle.done(m); });
    own.on('exit', gone);
    own.on('error', gone);
  };
  return {
    /** Resolves with the answer, or with { error } whatever goes wrong. */
    ask(job) {
      if (!child) start();
      return new Promise((resolve) => {
        const timer = setTimeout(() => { if (child) child.kill(); }, timeout);
        settle = { child, done: (m) => { clearTimeout(timer); settle = null; resolve(m); } };
        child.send(job, (e) => { if (e && settle) settle.done({ error: e.message }); });
      });
    },
    stop() { if (child) child.kill(); },
    get running() { return !!child; },
  };
}

module.exports = { lane };
