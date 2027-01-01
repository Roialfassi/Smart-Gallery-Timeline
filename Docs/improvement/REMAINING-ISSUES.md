# What remains, by priority

## Before a public release

1. **Nobody has judged the suggestions, stories and styles.** Follow `HUMAN-EVALUATION.md`, 30 to 40 minutes.
2. **Install the candidate on a clean Windows computer.** Without a signature Windows will warn; decide
   whether to buy a certificate. Automatic updates also need the key described in `electron/update-keys.js`.
3. **Licences, your decision.** `LICENSING.md` has the whole list and ways out. The two that matter most: the
   source of the FFmpeg build in the installer isn't fully offered (GPL), also when you hand it to a few people;
   and Esri's streets are used without an account, which its terms don't seem to allow. The app has no licence of its own.
4. **Try a USB hard disk and a real network drive**, also pulling them out during a scan.

## Soon after

5. Searching by content is sure of something wrong in about a quarter of searches when lookalikes are in the
   library, and rarely finds small things. A better model would be larger; "Not this" is the remedy now.
6. Spanish, French and German searches by content are clearly worse than English and carry no warning.
7. With 100,000 photos, suggestions take about 200 ms at the 95th percentile on a busy computer.
8. If the app's whole data folder is deleted, nothing on the computer says that there was a library, and the first
   screen is that of a new user. The backups of folders you only browse are in that folder too. Only a copy on
   another drive helps; the Backups window and the beta guide say so.
9. Going back to an older draft can drop a locked scene that wasn't in it. The comparison says so before
   you confirm. Choosing photos again always keeps locked scenes.

## Later

10. Classic, Cinematic and Documentary look alike for upright photos.
11. The first frames ever drawn after an installation can stutter while the graphics code is compiled.
12. ARW, DNG, RAF, ORF, RW2 and CR3 files were never tried with real samples.
13. `public/vendor/markercluster` is no longer used and can be removed.
14. Faces stay a separate prototype; the open questions are in `PHASE4.md`.
15. A library on a shared drive is guarded by a mark that is renewed every 30 seconds. Two computers that take over a
    mark left by a crash in the same instant could both open it. Versions before 0.2.0-rc.2 don't look at the mark.
16. While another program uses the whole processor, the analysis of photos hardly moves on: it gives way on purpose.
17. `data/countries.json` should be made again from a named Natural Earth file.
