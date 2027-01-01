# Commit plan

Everything since `16d1afd` is still only in the working folder: Phase 4, Phase 5 and the work on release
candidates 2 to 6. Nothing is staged. The commits are yours to make.

## What was looked at

| Question | Answer |
|---|---|
| Personal information, passwords, keys | None found in any changed or new file. The only user path is a made-up "Jo" in a test |
| Temporary files, logs, screenshots | None among them. `cache/`, `dist-installer/`, `demo-photos/` and `node_modules/` are ignored |
| Generated data | One file, `concepts-tinyclip-8m-1.bin` (112 KB), made by `scripts/make-concepts.js`. The app needs it |
| Photos used for evaluation | Not in the repository. Only the list of search words is (`scripts/evaluation/queries.js`) |
| Face grouping | Only in `prototypes/faces` and its test. Nothing in the app refers to it, and the installer doesn't contain it |
| Ignored, but yours to look at | `cache/gallery.db`, `cache/shot-*.png`, `cache/export.mp4` from June; empty folders `Code` and `Gallery`. Left alone |

## Suggested commits

Files such as `stories.js`, `styles.css` and `app.js` hold several phases mixed together. Splitting those by hand
would create versions nobody has tested. So the parts that stand alone go first, then the app as one.

| # | Message | Files |
|---|---|---|
| 1 | `faces prototype, kept apart from the app` | `prototypes/`, `test/faces-prototype.test.js` |
| 2 | `content search, better stories, backups and safer recovery` | `src/`, `public/`, `electron/`, `build/`, `package.json`, `package-lock.json`, `.gitattributes`, the rest of `test/`, `test-support/`, `scripts/build-installer.js` |
| 3 | `release checks and benchmarks` | the rest of `scripts/` |
| 4 | `release notes, licences and beta guide` | `README.md`, `Docs/` |

The tests were run with everything in place, not after each step. One commit for all of it is just as good, and simpler.

**Then build again.** The candidate was made from files that weren't committed, so its record names a fingerprint of the
sources beside the revision. Follow `RELEASING.md` afterwards; `sha256OfSources` should come out the same.
