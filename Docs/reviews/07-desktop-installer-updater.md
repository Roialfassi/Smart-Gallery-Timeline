# Desktop App, Installer & Updater — Review

Scope: `electron/` (main, preload, updater, update-utils), `build/installer.nsi`, `scripts/build-installer.js`, `scripts/rebuild-native.js`, `scripts/doctor.js`, `.github/workflows/release.yml`, `package.json` build config, `src/config.js`, `src/index.js`, and the security surface of `src/api/server.js` / `src/services/fsbrowse.js`. Reviewed against the working tree on `ux-improvements` (2026-11-09).

## How it works today

- **One process does everything.** `electron/main.js:25-47` `require()`s the Express app and listens on `127.0.0.1:0` (a random free port) inside the Electron **main process**. The `BrowserWindow` loads `http://127.0.0.1:<port>` (`main.js:99`). When packaged, the writable cache moves to `%APPDATA%\smart-gallery-timeline\cache` (`main.js:18-20`). That folder holds the recent-projects registry and the Demo Library.
- **Renderer hardening.** `contextIsolation: true` and `nodeIntegration: false` are set (`main.js:69-73`), and Electron 43 sandboxes renderers by default. The preload exposes 6 functions via `window.sgtNative`: 4 pickers, plus `appVersion` and `checkForUpdates` (`preload.js:12-19`). `window.open` and `target=_blank` are sent to `shell.openExternal` (`main.js:109-112`).
- **Single instance.** `requestSingleInstanceLock` focuses the existing window (`main.js:160-168`). `argv` from the second instance is ignored.
- **Updater.** It calls `api.github.com/.../releases/latest` 4 s after every packaged launch (`main.js:104-106`), plus Help menu → Check for Updates and the launcher-footer button (`public/js/projects.js:44-63`). If a release is newer, it shows a modal dialog, downloads the `*Setup*.exe` to `%TEMP%`, spawns it detached, and quits (`updater.js:115-208`). Concurrent checks join one in-flight promise (`updater.js:102-113`). Integrity is not checked at all.
- **Installer.** It's hand-rolled NSIS (`build/installer.nsi`): per-user (`RequestExecutionLevel user`), installed to `%LOCALAPPDATA%\Programs\…`, with welcome, directory, files and finish pages, and an optional "Launch" on the finish page. It uses the stock NSIS icons and nothing is signed. `scripts/build-installer.js` runs `electron-builder --dir` (with a winCodeSign symlink workaround) and then `makensis`.
- **Release.** A `v*` tag push runs one `windows-latest` job: `npm ci` → choco NSIS → seed → dist → `softprops/action-gh-release` (`release.yml:28-87`). Nothing runs tests first. Only Windows x64 is built.
- **Running from source.** `npm start` flips `better-sqlite3` to the Node ABI (`rebuild-native.js`) and listens on `HOST`/`PORT` env vars, defaulting to `127.0.0.1:4173` (`src/config.js:124-125`, `src/index.js:12`). `npm run doctor` smoke-tests each dependency in a child process.
- **API security.** There is no authentication, no Host/Origin check, and no CSP. Being bound to loopback is the only protection. `/api/fs/list` lists any directory on the machine (`server.js:206`, `fsbrowse.js:76-120`). `/api/original/:id` serves any `file_path` stored in the DB (`server.js:262-272`). Classic `../` path traversal isn't possible because file routes resolve paths from DB rows.

## Strengths

- Choosing a random loopback port in Electron avoids port conflicts entirely. The single-instance lock is present.
- The renderer is set up correctly: context isolation, no Node, a tiny preload surface, and external links go to the system browser.
- The per-user, no-admin installer is the right call, and the write path (`SGT_CACHE_DIR`) moves out of the install directory.
- Updater logic is split into pure, unit-tested helpers (`update-utils.js` + `test/update-utils.test.js`, 4/4 passing). The new in-flight de-dupe stops two dialogs or two downloads from racing.
- `rebuild-native.js` checks the ABI by actually loading the module, and `doctor` gives exact fixes. This is unusually good install-from-source support.
- The frontend has no inline scripts or inline handlers (`public/index.html:269-279`), so a strict CSP can be added cheaply.

## Suggestions

### DK-1 — Lock down the local API (DNS rebinding, other local users, LAN exposure)
- **Category:** Security
- **Impact:** High · **Effort:** M
- **Problem:** The API trusts any client that can reach the socket. Three ways that goes wrong:
  - **DNS rebinding.** A web page in any browser can rebind its hostname to `127.0.0.1:4173`. The `npm start` port is fixed and well known; the Electron port is random but can be scanned. The attacker's page then becomes same-origin with the API and can:
    - list the whole disk tree (`server.js:206-213`);
    - download every catalog photo and its GPS data (`/api/original/:id`, `/api/geo`);
    - create folders and projects anywhere the user can write (`/api/fs/mkdir`, `/api/projects/new`);
    - copy arbitrary folders into a project (`/api/import/folders`).

    No check on the `Host` header stops this.
  - **Other users on the same machine.** On a shared or RDP Windows host, another account can reach the loopback port. It then browses the filesystem with the owner's permissions.
  - **CSRF and LAN exposure.** Some POSTs need no JSON body (`/api/scan` `server.js:440`, `/api/export/mp4` `:498`, `/api/clusters` `:414`), so a plain cross-site `<form>` can start a CPU-heavy export or rescan. And `HOST` is a generic env var name: tcsh and some container setups pre-set it. Setting it to a hostname or `0.0.0.0` (`src/config.js:125`) serves the unauthenticated file browser to the LAN with no warning.
- **Proposal:**
  1. Add middleware that rejects any request whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>`. This alone stops DNS rebinding and takes about 10 lines.
  2. Reject non-GET requests whose `Origin` header is present and is not the app's origin.
  3. Generate a per-launch random token:
     - In Electron, set it as an `HttpOnly; SameSite=Strict` cookie on `session.defaultSession` before `loadURL`.
     - For `npm start`, print a `?token=` URL (the Jupyter pattern) that sets the cookie on first visit.
     - Require the token on every `/api` request.
  4. Rename the env vars to `SGT_HOST`/`SGT_PORT`. Refuse a non-loopback bind unless `SGT_ALLOW_REMOTE=1` is set, and print a loud warning when it is.
- **Open questions:** Is LAN access (e.g. browsing from a tablet) a feature you want? If so, it needs real auth, not just a flag.

### DK-2 — The main window can be navigated away from the app, with no way back
- **Category:** Bug / Security
- **Impact:** High · **Effort:** S
- **Problem:** `setWindowOpenHandler` only catches *new* windows (`main.js:109-112`). There's no `will-navigate` guard, so two ordinary actions replace the whole app inside the main window:
  - Clicking the **"Leaflet"** link in the Map tab's attribution. Leaflet's built-in prefix is `<a href="https://leafletjs.com">` with no `target` (`public/vendor/leaflet/leaflet.js`; the attribution control is on in `public/js/map.js:35-36`).
  - Dropping any photo or file onto the window. Chromium's default is to navigate to `file:///…`, and nothing in `public/js` handles `dragover`/`drop`.

  Once that happens there's no back button. The menu bar is hidden, and View → Reload reloads the *foreign* page. The user has to kill the app. Meanwhile the foreign page still gets `window.sgtNative`, because the preload runs for every navigation. Separately, `shell.openExternal(url)` accepts any scheme (`file:`, `ms-msdt:`, `search-ms:` …). That is a well-known Electron RCE chain if an XSS ever lands: user-controlled EXIF and filename strings are rendered through ~47 `innerHTML` sites in `public/js`.
- **Proposal:**
  1. `webContents.on('will-navigate', (e, url) => { if (new URL(url).origin !== appOrigin) { e.preventDefault(); if (/^https:/.test(url)) shell.openExternal(url); } })`. Also add `will-redirect`.
  2. Only pass `https:` and `mailto:` to `openExternal`.
  3. Set an explicit `sandbox: true` and `webSecurity: true`.
  4. Send a CSP header from Express: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://server.arcgisonline.com; connect-src 'self'; object-src 'none'; frame-ancestors 'none'`.
  5. In the renderer, `preventDefault` global `dragover`/`drop` (or turn the drop into an import; see DK-10).
- **Open questions:** None. This is a straightforward fix.

### DK-3 — Updates run an unverified, unsigned executable
- **Category:** Security
- **Impact:** High · **Effort:** M
- **Problem:** Whatever `.exe` the latest release offers gets downloaded and executed (`updater.js:187-202`). Nothing checks its hash, size, signature or publisher. `pickInstallerAsset` even falls back to *any* `.exe` attached to the release (`update-utils.js:49-55`). So the entire installed base trusts one GitHub account, and one compromised token with `contents: write` turns every install into code execution. Because the installer is unsigned, Windows also shows SmartScreen's "Unknown publisher" on first install and on every update. That trains users to click through warnings, and the in-app update can't tell a genuine binary from a swapped one.
- **Proposal:** Do these in order of value:
  - **(a) Integrity.** Check that the downloaded size equals `asset.size`. Compute SHA-256 and compare it to the release asset's `digest` field, which the GitHub REST API now returns as `"sha256:…"`. If they don't match, refuse to run it.
  - **(b) Authenticity, no PKI needed.** Generate an Ed25519 key pair. Embed the public key in `electron/`. In CI, sign the installer from a secret stored in a protected GitHub Environment with a required reviewer, and publish `Setup.exe.sig`. Before spawning, verify with Node's built-in `crypto.verify(null, data, pubKey, sig)`. No dependencies.
  - **(c) Trust UX.** Authenticode-sign both the app exe and the installer (Azure Trusted Signing is cheap; SignPath is free for OSS). That also clears SmartScreen. Optionally verify the signer thumbprint before launching.
  - Drop the "any .exe" fallback, and download into `fs.mkdtemp()` rather than a predictable `%TEMP%\<asset.name>`.
- **Open questions:** Is a paid code-signing certificate in scope? If not, (a) + (b) still close the supply-chain gap.

### DK-4 — The updater can hang forever and leave "Check for updates" dead
- **Category:** Bug / Reliability
- **Impact:** High · **Effort:** S
- **Problem:**
  - `getJson` and `download` set no timeout (`updater.js:37-59`, `63-88`).
  - `download` never listens for errors on the *response*. After `res.pipe(file)` (`:82`), a reset mid-stream doesn't propagate, so the promise can stay pending forever with the taskbar progress bar stuck.
  - Redirects are followed with no limit (`:42-45`, `:67-70`).
  - The new in-flight de-dupe (`:102-113`) turns any hang into a permanent no-op: every later click on Help → Check for Updates, or the launcher button, joins the dead promise and nothing happens until restart.
  - A connection that closes early but cleanly writes a truncated installer, which is then launched. The user sees NSIS's "Installer integrity check has failed".
  - Downloaded installers are never deleted from `%TEMP%`.
- **Proposal:**
  1. Add `req.setTimeout(15000, () => req.destroy(new Error('timeout')))` to both requests, and an overall deadline.
  2. Wire `res.on('error'/'aborted')` to `reject`.
  3. Cap redirects at 5 and require `https:`.
  4. Write to `<name>.part`, check `received === total` (plus DK-3a), then rename.
  5. On failure, `unlink` the partial file and clear `inFlight`. Delete the old installer on the next launch.
  6. Add a test with a local HTTPS stub for timeout, abort and truncation.
- **Open questions:** None.

### DK-5 — Make the update experience non-modal, informative, and respectful
- **Category:** UX
- **Impact:** High · **Effort:** M
- **Problem:**
  - **Modal interruption on every launch.** On every launch with a pending update, a modal OS dialog appears 4 s in (`main.js:104-106`), possibly over a first-run demo import. It doesn't show release notes, even though `release.body` is already fetched. It offers no "Skip this version" or "Remind me tomorrow", so a user who says "Later" is asked again on every launch.
  - **Invisible download.** After **Download & Install**, the only feedback is the taskbar progress bar (`updater.js:189-190`). The window shows nothing and there's no cancel.
  - **Kills running jobs.** It then calls `app.quit()` regardless of a running import, scan or MP4 export (`updater.js:207`).
  - **Full wizard on every update.** The installer runs the full interactive flow, welcome → directory → install → finish, including asking for the install folder again (`installer.nsi:41-46`).
  - **Wrong order in dev builds.** They're told "updates apply to the installed app only" *after* they agree to download (`updater.js:177-185`).
  - **Privacy claim is wrong.** The README says map tiles are "the one exception" to offline use (`README.md:65-71`). The updater also contacts `api.github.com` on every launch, and there's no opt-out.
- **Proposal:**
  1. Push update state to the renderer over IPC (`sgtNative.onUpdate(cb)`) and show a dismissible in-app banner: *"v0.3.0 is available — What's new · Install · Skip"*.
  2. Download in the background with visible progress and a Cancel option. Then show *"Restart to update"*.
  3. Before restarting, check whether a job is running (see DK-9).
  4. Launch the installer with `/S`, and add `.onInstSuccess` → `${If} ${Silent}` `Exec "$INSTDIR\${EXE}"` so the app relaunches itself.
  5. Persist `skippedVersion`, `lastCheckAt` (check at most once a day) and `autoCheck` in `userData/settings.json`. Add a toggle in a small Settings/About panel and fix the README network statement.
  6. Check `isPackaged` before asking for consent.
- **Open questions:** Should updates download automatically in the background (Chrome-style), or only after consent? Should there be a beta channel (see DK-11)?

### DK-6 — The uninstaller can wipe an unrelated folder; upgrades leave stale files
- **Category:** Bug (data loss)
- **Impact:** High · **Effort:** S
- **Problem:**
  - **Data-loss risk.** The installer lets the user choose any directory (`MUI_PAGE_DIRECTORY`, `installer.nsi:42`), and the uninstaller runs `RMDir /r "$INSTDIR"` (`installer.nsi:79`). If someone types an existing folder (`D:\Apps`, `C:\Users\me\Documents`), uninstalling deletes everything in it. This is the classic NSIS foot-gun.
  - **Stale files on upgrade.** Upgrades just `File /r` over the old tree (`:55`). With `asar: false` the app is thousands of loose files, so files removed between versions (old `node_modules` packages, an old `better_sqlite3.node`) stay behind and can shadow new code.
  - **Running app not detected.** Neither install nor uninstall checks whether the app is running. A manual reinstall while it's open hits "Error opening file for writing" on the locked DLLs.
  - **Unbranded.** Installer, uninstaller and app all use stock icons (`installer.nsi:38-39`; there's no `build/icon.ico`, so the exe gets the default Electron icon). That hurts trust in Add/Remove Programs and on the taskbar.
- **Proposal:**
  1. Force a dedicated subfolder: in the directory page's leave callback, append `\${APPNAME}` unless the target is empty or already contains `${EXE}`.
  2. Have the uninstaller refuse `RMDir /r` unless `$INSTDIR\${EXE}` exists. Better still, delete only known top-level entries (`resources`, `locales`, `*.dll`, `*.pak`, `*.bin`, `${EXE}`, the uninstaller).
  3. On install, run `RMDir /r "$INSTDIR\resources"` before `File /r`.
  4. Detect a running instance and ask the user to close it (e.g. `FindWindow`, or retry-rename the exe) before copying.
  5. Add an optional uninstall checkbox: "Also remove app data (recent list, demo library)" → `$APPDATA\smart-gallery-timeline`.
  6. Ship `build/icon.ico` and use it for `MUI_ICON`/`MUI_UNICON`, electron-builder `win.icon`, and `DisplayIcon`.
- **Open questions:** Keep "change install directory" at all? Most per-user apps (VS Code user setup, Slack) don't offer it.

### DK-7 — Move the catalog engine out of the Electron main process, and add crash recovery
- **Category:** Reliability / Performance
- **Impact:** High · **Effort:** M
- **Problem:** The whole Express server runs in the Electron main process (`main.js:25-47`). That causes three problems:
  - **Blocked UI.** `better-sqlite3` is synchronous, and scans, rollups, grouping and export composition all run on that thread. While they run, window drag/resize, menus and IPC (the native pickers) stall, and on a large library Windows can mark the app "Not Responding".
  - **No isolation.** Any uncaught exception in a route callback, SSE write or `sharp` callback becomes an Electron "A JavaScript error occurred in the main process" dialog. There's no `uncaughtException` handler, no restart, and no `render-process-gone`, `unresponsive` or `did-fail-load` handling. A renderer crash leaves a blank window.
  - **Duplicate server on macOS.** `activate` calls `createWindow()` again, which starts a second server (`main.js:172-174`).
- **Proposal:**
  1. Start the server with `utilityProcess.fork(path.join(__dirname, 'server-entry.js'))`. That entry listens on port 0 and posts `{ port, token }` (see DK-1) back over `process.parentPort`.
  2. On an unexpected `exit`, restart the server, reload the window, and show a non-blocking "The catalog engine restarted" toast with a link to the logs (DK-8).
  3. Add `render-process-gone` → reload, and `unresponsive` → offer Wait/Reload.
  4. Start the server once and reuse it in `activate`.
- **Open questions:** Would a native-module ABI crash inside a utility process be easier to diagnose? It would be, because exit codes and stderr become capturable. That's a point in favour of doing this together with DK-8.

### DK-8 — Packaged builds have no logs and no diagnostics
- **Category:** Reliability / UX
- **Impact:** Med-High · **Effort:** S
- **Problem:**
  - **Silent in production.** In a packaged build, every `console.log`/`console.error` from the server (scan errors, thumbnail failures, ffmpeg stderr) goes nowhere.
  - **Debug switch unreachable.** `SGT_DEBUG=1` (README troubleshooting table) can't practically be set for a Start-menu app.
  - **Limited error surface.** The only error UI is `dialog.showErrorBox` with a raw stack when startup fails (`main.js:54-56`).
  - **No reporting path.** There's no Help → "Open logs folder", "Copy diagnostic info" or "Report an issue", so a user filing a bug has nothing to attach.
- **Proposal:**
  1. Add a tiny rotating file logger (or `electron-log`) at `app.getPath('logs')`, and pipe the server child's stdout/stderr into it (DK-7).
  2. Add Help menu items: **Open Logs Folder**, **Copy Diagnostics**, **Report an Issue…**. Copy Diagnostics should collect app/Electron/Node/OS versions, `better-sqlite3`/`sharp`/`ffmpeg`/`heic-decode` status (reusing `doctor.js`'s probes), the active project path and the cache dir. Report an Issue should open a pre-filled GitHub issue URL.
  3. Add a "Verbose logging" toggle that replaces `SGT_DEBUG` in the desktop app.
  4. Optionally add a local-only `crashReporter.start({ uploadToServer: false })` so minidumps land beside the logs.
  5. Make the startup-failure dialog friendly, e.g. "The catalog engine could not start. [Open logs] [Copy details]".
- **Open questions:** Should there be any opt-in remote crash reporting? A local-first product probably should say no.

### DK-9 — Closing or updating mid-job corrupts imports and orphans ffmpeg
- **Category:** Reliability
- **Impact:** Med · **Effort:** S
- **Problem:**
  - **No quit guard.** There's no `close` or `before-quit` guard (`main.js:177-180`), and the updater quits unconditionally (`updater.js:207`). Closing the window during an import kills the job partway through.
  - **Truncated photos.** `importer.js:61-64` copies straight to the final file name (`fsp.copyFile(srcPath, dest)`), so an interrupted copy leaves a truncated JPEG in the project. The next Refresh indexes it as a broken photo.
  - **Orphaned ffmpeg.** On Windows, an `ffmpeg` spawned for export (`exportvideo.js:155`) isn't killed when its parent exits.
  - **DB not closed.** The SQLite handle is never closed on quit (no `closeProject()`), so the WAL isn't checkpointed.
- **Proposal:**
  1. Export the existing `busyJob()` from `server.js` (or expose `/api/scan/status` + `/api/export/status` to main).
  2. On `close`, when busy, show: *"An import is in progress (412 / 900). Quit anyway?"*. Route the updater's restart through the same check.
  3. On `before-quit`, kill tracked child processes and call `project.closeProject()`.
  4. In the importer, copy to `dest + '.sgt-part'` and rename on completion. Make the scanner ignore `*.sgt-part`, which fits the existing `IGNORE_EXTENSIONS` approach (`config.js`).
- **Open questions:** Should an interrupted import resume on next open? Detecting leftover `.sgt-part` files would make that possible.

### DK-10 — Native feel: window state, real menus, drag-and-drop, OS integration
- **Category:** UX / Feature
- **Impact:** Med · **Effort:** M
- **Problem:**
  - **Window size.** The window is always 1400×900 (`main.js:61-74`). Size, position and maximized state aren't remembered, and on a 1366×768 laptop the window is taller than the work area.
  - **Thin menu.** The menu has only *View* (with **Quit** oddly inside it) and *Help* (`main.js:77-97`):
    - There's no File menu with New / Open / Recent / Import / Close project. The main actions have no keyboard path.
    - There's no Edit menu, which macOS needs for Cmd+C/V/A in text fields.
    - There's no About.
  - **No drag-and-drop import.** Dropping folders onto the window, the most natural import gesture, does nothing useful today (it navigates away, see DK-2).
  - **No OS integration:**
    - no Jump List / recent documents for projects;
    - no "Open with Smart Gallery Timeline" on folders, and `second-instance` ignores `argv` (`main.js:163-168`);
    - no taskbar progress or notification for long scans and exports (`setProgressBar` is only used by the updater).
- **Proposal:**
  1. Persist window bounds and maximized state in `userData/window-state.json`, clamped to `screen.getDisplayMatching()`. Create the window with `show: false` and show it on `ready-to-show`.
  2. Build a proper menu:
     - File: New Project…, Open Project…, Open Recent ▸ (from `/api/projects/recent`), Import Photos…, Close Project, Quit.
     - Edit: the standard roles.
     - View.
     - Help: About, Logs, Diagnostics, Check for Updates.

     Menu actions reach the renderer through one `sgtNative.onMenu(cb)` channel.
  3. Implement drop-to-import. Get real paths with `webUtils.getPathForFile` in the preload (Electron 32+ removed `File.path`), then call the existing import endpoints.
  4. Call `app.addRecentDocument(baseDir)` and `setJumpList` on project open.
  5. Add an NSIS `HKCU\Software\Classes\Directory\shell\SmartGallery` verb that runs `"${EXE}" --open "%1"`, and handle that in `argv` and `second-instance`.
  6. Mirror scan and export SSE progress to `win.setProgressBar` and send a `Notification` when they finish while the window is unfocused.
- **Open questions:** Is a tray icon wanted? I would not add one: nothing here runs in the background once the window closes.

### DK-11 — Pre-release tags break update ordering
- **Category:** Bug
- **Impact:** Med · **Effort:** S
- **Problem:** `compareVersions` throws away any `-suffix` (`update-utils.js:16`), and the test asserts that `0.2.0-beta.1 == 0.2.0` (`test/update-utils.test.js:13`). The workflow publishes *every* `v*` tag as a full, non-prerelease Release (`release.yml:81-87`). The result:
  - tagging `v0.3.0-beta.1` immediately offers the beta to every stable user as the "latest" version;
  - users on `0.3.0-beta.1` are never offered `0.3.0` final, because it compares equal.
- **Proposal:** Implement SemVer precedence, where a pre-release is lower than its release (≈15 lines), and update the test. In the workflow, set `prerelease: ${{ contains(github.ref_name, '-') }}`. `/releases/latest` already skips releases marked as pre-release.
- **Open questions:** Do you want an opt-in beta channel? That would query `/releases` instead of `/latest` when enabled.

### DK-12 — Harden the release pipeline
- **Category:** Reliability / Security
- **Impact:** Med · **Effort:** S
- **Problem:**
  - The publish job never runs `npm test` or `npm run doctor`. A tag can ship a broken build to every user through the auto-updater.
  - Third-party actions are pinned to mutable tags (`softprops/action-gh-release@v2`, `actions/*@v4`; `release.yml:33,36,75,83`) in a job that has `contents: write` (`:25-26`).
  - No checksums or build provenance are published.
  - The job silently rewrites `package.json`'s version to match the tag (`:55-57`), so the committed version can drift; it's `0.1.0` today.
  - The `build.nsis` block in `package.json:67-74` (and `allowScripts.electron-winstaller`) is dead config, since `build/installer.nsi` replaced it. It misleads anyone who edits it expecting changes.
- **Proposal:**
  1. Add `npm test` before `dist`, plus a smoke step that launches `win-unpacked\…exe` with a `--smoke-test` flag. With that flag the app starts the server, hits `/api/health`, and exits 0.
  2. Pin actions by commit SHA and turn on Dependabot for actions.
  3. Publish `SHA256SUMS` and `actions/attest-build-provenance`, which ties in with DK-3.
  4. Fail the job if the tag doesn't equal the committed `package.json` version, instead of rewriting it.
  5. Delete the dead `nsis` config, or leave a comment pointing to `build/installer.nsi`.
- **Open questions:** None.

### DK-13 — Cross-platform readiness (macOS/Linux)
- **Category:** Feature
- **Impact:** Med · **Effort:** L
- **Problem:** Everything assumes Windows:
  - `package.json` `build` has only a `win` target (`:57-66`).
  - `build-installer.js` hard-codes `LOCALAPPDATA`, the `win/x64/7za.exe` path, and `makensis` (`:25,38,45-71`).
  - The updater only looks for `.exe` assets, and its no-asset message literally says "No Windows installer" (`update-utils.js:49-55`, `updater.js:158`).
  - `window-all-closed` quits on macOS too (`main.js:177-180`), and the menu has no app or Edit menus (DK-10).
  - There are no `.icns`/`.png` icons, and the release workflow is a single Windows job.

  The code itself is mostly portable already (`fsbrowse.drives()` handles non-Windows, and there's no shell use in spawns).
- **Proposal:**
  1. Leave the Windows NSIS path as is, but let electron-builder build its standard targets on native runners: `dmg`/`zip` (arm64 + x64) on `macos-latest` and `AppImage` on `ubuntu-latest`. The winCodeSign symlink problem only exists on Windows hosts.
  2. Make `pickInstallerAsset(assets, platform, arch)` platform-aware.
  3. On macOS, open the downloaded `.dmg` or the Releases page instead of spawning it. Squirrel.Mac requires signed apps; an AppImage can replace itself in place.
  4. Notarize the macOS build; this needs an Apple Developer ID.
  5. Turn the release workflow into a matrix.
- **Open questions:** Is a paid Apple Developer account in scope? Without notarization, macOS Gatekeeper blocks the app by default, so an unsigned Mac build is only a developer convenience.

### DK-14 — Install-from-source rough edges (`npm start`, doctor, README drift)
- **Category:** UX / Code quality
- **Impact:** Low-Med · **Effort:** S
- **Problem:**
  - `src/index.js:12` has no `error` listener, so `EADDRINUSE` crashes with a stack trace. That's often just because the app is already running in another terminal. It also doesn't open the browser.
  - `doctor` doesn't check the new optional `heic-decode` (`doctor.js:107-125` covers only ffmpeg), so HEIC thumbnails can quietly fail. It also doesn't check port availability or that the cache dir is writable.
  - The README says "The most recent project re-opens automatically on launch" (`README.md:80`) and describes `index.js` as "auto-opens the most recent project" (`:220`). The code deliberately does the opposite (`index.js:5-7`, `main.js:34-36`).
  - Switching between `npm start` and `npm run electron` rebuilds or re-downloads `better-sqlite3` every time. It fails with `EPERM` if the other one is running (`rebuild-native.js`), and the `npm rebuild` fallback still uses `shell: true` (`:146`).
- **Proposal:**
  1. On `EADDRINUSE`, probe `/api/health` on that port. If it's this app, print "Already running at <url>" and exit 0. Otherwise retry on the next free port.
  2. Add `--open` (or `SGT_OPEN=1`) to launch the default browser.
  3. Add a `heic-decode` WARN line and a port check to doctor.
  4. Fix the two README statements.
  5. Keep one binary per ABI side by side under `node_modules/.sgt-native/<abi>/` and pass `better-sqlite3`'s `nativeBinding` option from `database.js`. That removes the flip-flop rebuilds and the EPERM trap entirely.
- **Open questions:** None.

## Quick wins

High impact, small effort. Do these first.

- **DK-2** — the `will-navigate` guard, `openExternal` scheme allowlist, CSP header and drop `preventDefault`. It fixes a user-visible "app disappears" bug and closes an RCE-class hole.
- **DK-4** — timeouts, stream-error handling, size check and `.part` rename in the updater.
- **DK-6** — make the uninstaller's `RMDir /r` safe, and clean `resources` on upgrade.
- **DK-1 (step 1 only)** — the `Host`-header allowlist middleware (~10 lines) stops DNS rebinding immediately. The token can follow.
- **DK-3a** — check size and SHA-256 against the GitHub asset `digest` before spawning the installer.
- **DK-8** — a file logger plus Help → Open Logs Folder / Copy Diagnostics.
- **DK-11** and **DK-12** — SemVer pre-release handling, and a test/smoke step before publishing.
