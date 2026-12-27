'use strict';

/*
 * In-app updater for the packaged Windows app.
 *
 * It asks the GitHub Releases API for the newest version. An automatic check only
 * reports to the window (onState) and never opens a dialog; dialogs appear when the
 * user asked. An installer is run only when all of these hold, otherwise the user is
 * sent to the download page:
 *   - the release has the installer for exactly that version, with GitHub's SHA-256;
 *   - a public key is configured (update-keys.js) and the .sig file verifies with it;
 *   - the file on disk matches size, SHA-256 and signature right before launch.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const defaultNet = require('./update-net');
const defaultKeys = require('./update-keys');
const { verify } = require('./update-signature');
const {
  isNewer, parseRepo, pickInstallerAsset, pickSignatureAsset, parseDigest, autoCheckDue,
} = require('./update-utils');

const pkg = require('../package.json');

const REPO = parseRepo(pkg.repository, { owner: 'Roialfassi', repo: 'Smart-Gallery-Timeline' });
const RELEASES_URL = `https://github.com/${REPO.owner}/${REPO.repo}/releases`;
const LATEST_URL = `https://api.github.com/repos/${REPO.owner}/${REPO.repo}/releases/latest`;
const TEMP_PREFIX = 'sgt-update-';

function launchInstaller(file) {
  return new Promise((resolve, reject) => {
    // /UPDATE skips the welcome and folder pages and waits for this app to close.
    const child = spawn(file, ['/UPDATE'], { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

/**
 * `quit` is the shared quit guard (quit-guard.js) and `openExternal` the filtered one
 * (navigation.js). `net`, `publicKeys`, `launch` and `platform` are replaced in tests.
 */
function createUpdater({
  app, dialog, openExternal, settings, quit, getWindow, onState = () => {}, log = console,
  net = defaultNet, publicKeys = defaultKeys, launch = launchInstaller, platform = process.platform, now = Date.now,
}) {
  let checking = null; // { promise, ctx } while a check runs
  let installing = null; // { promise, abort } while downloading or launching
  let offer = null; // the update last found
  let state = { state: 'idle' };

  function setState(next) {
    state = next;
    onState(next);
  }

  function box(options) {
    const win = getWindow();
    const full = { title: 'Check for Updates', ...options };
    return win ? dialog.showMessageBox(win, full) : dialog.showMessageBox(full);
  }

  function progress(fraction) {
    const win = getWindow();
    if (win) win.setProgressBar(fraction);
  }

  // Why this copy cannot install the update itself, or null when it can.
  function blocker(o) {
    if (!app.isPackaged) return 'dev';
    if (platform !== 'win32') return 'platform';
    if (!publicKeys.length) return 'no-key';
    if (!o.asset || !o.signature || !o.sha256) return 'unverifiable';
    return null;
  }

  async function findUpdate() {
    const release = await net.getJson(LATEST_URL);
    const version = String(release.tag_name || '').replace(/^v/i, '');
    if (!isNewer(version, app.getVersion())) return null;
    const asset = pickInstallerAsset(release.assets, version);
    const found = {
      version,
      notes: String(release.body || '').slice(0, 20000),
      asset,
      signature: asset && pickSignatureAsset(release.assets, asset),
      sha256: asset && parseDigest(asset.digest),
    };
    return { ...found, blocked: blocker(found) };
  }

  /** Join the running check if there is one. A manual request makes it report its outcome. */
  function check({ manual = true } = {}) {
    if (checking) {
      if (manual) checking.ctx.manual = true;
      return checking.promise;
    }
    const ctx = { manual };
    const promise = runCheck(ctx).finally(() => { checking = null; });
    checking = { promise, ctx };
    return promise;
  }

  async function runCheck(ctx) {
    if (installing) return { status: 'installing' };
    let found;
    try {
      found = await findUpdate();
      settings.set({ lastCheckAt: now() });
    } catch (e) {
      const none = e.statusCode === 404;
      if (none) settings.set({ lastCheckAt: now() });
      else log.warn('[updater] check failed: ' + e.message);
      if (ctx.manual) {
        await box(none
          ? { type: 'info', message: 'No updates available yet.' }
          : { type: 'error', message: 'Could not check for updates.', detail: e.message });
      }
      return { status: none ? 'up-to-date' : 'error', error: none ? undefined : e.message };
    }

    if (!found) {
      if (ctx.manual) {
        await box({ type: 'info', message: 'You’re up to date.', detail: `Version ${app.getVersion()} is the latest.` });
      }
      return { status: 'up-to-date' };
    }
    if (!ctx.manual && settings.get('skippedVersion') === found.version) return { status: 'skipped', latest: found.version };

    offer = found;
    announce();
    if (ctx.manual) await promptForUpdate();
    return { status: 'available', latest: found.version };
  }

  function announce() {
    setState({ state: 'available', version: offer.version, notes: offer.notes, canInstall: !offer.blocked });
  }

  async function promptForUpdate() {
    const actions = offer.blocked ? ['open-page', 'skip', 'later'] : ['install', 'skip', 'later'];
    const { response } = await box({
      type: 'info',
      buttons: [offer.blocked ? 'Open Download Page' : 'Download and Install', 'Skip This Version', 'Later'],
      defaultId: 0,
      cancelId: 2,
      message: `Smart Gallery Timeline ${offer.version} is available.`,
      detail: offer.blocked
        ? `You have ${app.getVersion()}. Download the new installer from the releases page and run it.`
        : `You have ${app.getVersion()}. The app will close to install the update.`,
    });
    // Not awaited: the check is over, and a download may take minutes.
    act(actions[response] || 'later');
  }

  /** What the user chose, in a dialog, the menu or the window. */
  function act(action) {
    if (action === 'cancel') {
      if (installing) installing.abort.abort();
      return;
    }
    if (!offer || installing) return;
    if (action === 'install' && !offer.blocked) install();
    else if (action === 'install' || action === 'open-page') openExternal(RELEASES_URL);
    else if (action === 'skip' || action === 'later') {
      if (action === 'skip') settings.set({ skippedVersion: offer.version });
      offer = null;
      setState({ state: 'idle' });
    }
  }

  function install() {
    if (installing) return installing.promise;
    const abort = new AbortController();
    const entry = { abort, promise: null };
    installing = entry;
    entry.promise = runInstall(offer, abort.signal)
      .catch(async (e) => {
        if (e.code === 'CANCELLED') return announce();
        log.error('[updater] update failed: ' + e.message);
        setState({ state: 'error', version: offer.version, message: e.message });
        const { response } = await box({
          type: 'error',
          buttons: ['Open Download Page', 'Close'],
          cancelId: 1,
          message: 'The update was not installed.',
          detail: `${e.message}\n\nNothing was changed. You can download the installer yourself instead.`,
        });
        if (response === 0) openExternal(RELEASES_URL);
        return undefined;
      })
      .finally(() => { progress(-1); installing = null; });
    return entry.promise;
  }

  async function runInstall({ version, asset, signature, sha256 }, signal) {
    const report = (fraction) => {
      progress(fraction);
      const percent = Math.floor(fraction * 100);
      if (state.state !== 'downloading' || state.percent !== percent) setState({ state: 'downloading', version, percent });
    };
    report(0);

    // Checked before downloading, so an unsigned release costs nothing.
    const release = { version, size: asset.size, sha256 };
    const sig = await net.getText(signature.browser_download_url, { maxBytes: 4096, signal });
    if (!verify(release, sig, publicKeys)) throw new Error('The update is not signed by the app’s publisher.');

    await cleanUp();
    const dir = await fs.promises.mkdtemp(path.join(app.getPath('temp'), TEMP_PREFIX));
    settings.set({ updateDir: dir });
    try {
      const file = path.join(dir, `Smart Gallery Timeline Setup ${version.replace(/[^\w.-]/g, '_')}.exe`);
      await net.downloadFile(asset.browser_download_url, file, { size: asset.size, sha256, signal, onProgress: report });
      progress(-1);

      setState({ state: 'installing', version });
      if (!(await quit.confirm())) throw Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' });
      if (!verify({ version, ...(await net.fingerprint(file)) }, sig, publicKeys)) {
        throw new Error('The downloaded installer was changed before it could run.');
      }
      await launch(file);
    } catch (e) {
      await cleanUp();
      throw e;
    }
    await quit.finish();
    app.quit();
  }

  /** Delete the last downloaded installer. Touches only a folder this updater created. */
  async function cleanUp() {
    const dir = settings.get('updateDir');
    if (!dir) return;
    if (path.dirname(dir) === path.resolve(app.getPath('temp')) && /^sgt-update-\w{6}$/.test(path.basename(dir))) {
      try {
        for (const f of await fs.promises.readdir(dir)) {
          if (/\.exe(\.part)?$/.test(f)) await fs.promises.unlink(path.join(dir, f));
        }
        await fs.promises.rmdir(dir);
      } catch (e) {
        if (e.code !== 'ENOENT') return; // the installer may still be running; try again next launch
      }
    }
    settings.set({ updateDir: null });
  }

  /** Called once after launch: tidy up, then check quietly if one is due. */
  async function start() {
    await cleanUp();
    if (app.isPackaged && autoCheckDue(settings.all(), now())) await check({ manual: false });
  }

  return { check, act, start, getState: () => state };
}

module.exports = { createUpdater, RELEASES_URL };
