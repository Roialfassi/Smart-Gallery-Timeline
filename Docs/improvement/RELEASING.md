# Making a release candidate

On Windows, with the tools the README names for building the installer. Everything from step 3 on takes about
half an hour, most of it waiting.

1. Set the number: `npm version 0.2.0-rc.7 --no-git-tag-version`. The installer's name, the program file, **About**,
   Settings, Windows' list of apps and the updater all take it from `package.json`. Change it in `Docs/beta/` too.
2. `npm ci`, then `npm run seed` if `demo-photos` is missing.
3. `npm test`, then the walkthroughs in `scripts/`: `ui-check.js`, `ui-check-stories.js`, `ui-check-phase4.js`,
   `ui-check-noplaces.js`, `ui-check-map.js`, `recovery-check.js`, `interrupt-check.js`.
4. `node scripts/build-installer.js --out dist-installer/<name>`. Without `--out` the last release is replaced.
5. `node scripts/installer-check.js --payload dist-installer/<name>/win-unpacked` installs, upgrades, rolls back and
   removes exactly those files, under another product name, so that an installed copy isn't touched.
6. `node scripts/electron-check.js`.
7. `node scripts/release-record.js dist-installer/<name>` unpacks the finished installer, compares every file with
   what was tested and with the sources, and writes `RELEASE.json` and `SHA256SUMS.txt`.
8. Copy `Docs/beta/` beside the installer. Run `node scripts/rebuild-native.js node` to go on working from source.

**If anything in the app changes after step 4, go back to step 3.** Step 7 fails if the sources and the installer differ.

Give step 7 the `win-unpacked` folder of a second build to see whether both hold the same files.

Publishing is separate, by pushing a tag; see **Releasing** in the README. That installer is built on GitHub's
computer. It is another file and needs its own record.
