'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * One app at a time per library. SQLite keeps several programs on one computer apart, but not
 * two computers that open the same catalog on a shared drive: its write-ahead log needs memory
 * they don't share, and both writing can damage the file.
 *
 * `in-use.json` next to the catalog says who has it open and is renewed while that lasts. After
 * a crash it is taken over: at once on the same computer, elsewhere when it is no longer renewed.
 */

const NAME = 'in-use.json';
const RENEW_MS = 30000;
const STALE_MS = 120000;
const me = { host: os.hostname(), pid: process.pid, token: crypto.randomUUID() };
let held = null; // { dir, lost, timer }

const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } };
const running = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Who else has the library in `dir` open: a computer's name, or null. */
function holder(dir, now) {
  const file = path.join(dir, NAME);
  const other = read(file);
  if (!other || other.token === me.token) return null;
  let renewed;
  try { renewed = fs.statSync(file).mtimeMs; } catch (_) { return null; }
  if (now - renewed > STALE_MS) return null; // also covers a process number that was given out again
  if (other.host === me.host && !(other.pid !== me.pid && running(other.pid))) return null;
  return String(other.host);
}

/**
 * Take the library in `dir`. Throws BUSY when another app has it. `lost` is called if somebody
 * else takes it later, which happens when this computer slept while it was open.
 * Returns whether it is newly taken.
 */
function claim(dir, lost = () => {}) {
  if (held && held.dir === dir) return false;
  const file = path.join(dir, NAME);
  const mine = `${file}.${process.pid}.tmp`;
  let now;
  try {
    fs.writeFileSync(mine, JSON.stringify({ host: me.host, pid: me.pid, token: me.token }));
    now = fs.statSync(mine).mtimeMs; // by the clock of the drive, which other computers use too
  } catch (_) { // read-only or gone: opening the catalog says so in better words
    try { fs.unlinkSync(mine); } catch (__) { /* may not exist */ }
    return false;
  }
  const other = holder(dir, now);
  if (other) {
    fs.unlinkSync(mine);
    const where = other === me.host ? 'in another window or program on this computer' : `on another computer, ${other}`;
    throw Object.assign(new Error(`This library is open ${where}. Close it there first. If that computer was switched off, try again in two minutes.`), { errorCode: 'BUSY', status: 409, details: { host: other } });
  }
  fs.renameSync(mine, file);
  release();
  held = { dir, lost, timer: setInterval(renew, RENEW_MS) };
  held.timer.unref();
  return true;
}

/** Say that the library is still open here. Never waits for a drive that doesn't answer. */
async function renew() {
  const mine = held;
  if (!mine || mine.renewing) return;
  mine.renewing = true;
  const file = path.join(mine.dir, NAME);
  try {
    const now = await fs.promises.readFile(file, 'utf8').then(JSON.parse, () => null);
    if (held !== mine) return;
    if (now && now.token !== me.token) {
      clearInterval(mine.timer);
      held = null;
      mine.lost(String(now.host));
      return;
    }
    await fs.promises.writeFile(`${file}.${process.pid}.tmp`, JSON.stringify({ host: me.host, pid: me.pid, token: me.token }));
    if (held === mine) await fs.promises.rename(`${file}.${process.pid}.tmp`, file);
    else await fs.promises.unlink(`${file}.${process.pid}.tmp`);
  } catch (_) { /* the drive is away; it goes on when it is back */ } finally { mine.renewing = false; }
}

/** Give the library back, or the one in `dir` only. */
function release(dir) {
  if (!held || (dir && held.dir !== dir)) return;
  clearInterval(held.timer);
  const file = path.join(held.dir, NAME);
  held = null;
  const now = read(file);
  if (now && now.token === me.token) try { fs.unlinkSync(file); } catch (_) { /* taken over once it is stale */ }
}

module.exports = { claim, release, NAME, _renew: renew };
