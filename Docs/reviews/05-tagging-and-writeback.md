# Tagging, Recommendations & Write-back — Review

Scope: per-photo tag editor, weighted recommendations, folder keywords, tag filtering, and JPEG EXIF write-back. Reviewed against the working tree on `ux-improvements`. Claims marked **(verified)** were reproduced with a throwaway Node script that called `writeTagsToJpeg` / `extractKeywords` on synthetic JPEGs in a temp dir (no repo files touched).

## How it works today

- **Editor lives only in the lightbox.** `Tagging.render()` (`public/js/tagging.js:10-34`) shows the current chips, suggestion chips, a free-text input with an Add button, and a per-photo "Also save tags inside the photo file" checkbox. The checkbox only appears for JPEGs (`tagging.js:6-8, 22-28`) and is unchecked by default.
- **Add tag** is `POST /api/photos/:id/tags` (`src/api/server.js:300-344`). It trims and lowercases the name, upserts the tag, and links it with `source='manual'` in a transaction. If write-back was requested it then writes **all** of the photo's tags (manual and automatic) into the JPEG and updates `file_size`/`mtime` in the DB.
- **Remove tag** is `DELETE /api/photos/:id/tags/:tagId` (`server.js:347-352`). It only touches the DB, never the file. The UI offers an Undo toast that re-adds the tag as a manual, DB-only tag (`tagging.js:100-121`).
- **Write-back** is `writeTagsToJpeg` (`src/services/exifwriter.js:42-100`). Steps: create a `<file>.lock` sibling with `wx`, then piexifjs load → set `XPKeywords` (UTF-16) **and overwrite `ImageDescription`** → dump/insert, write `<file>.tmp`, check SOI and that piexif can re-parse it, `renameSync` over the original, unlink the lock. Only `.jpg/.jpeg` are allowed (`src/config.js:117`).
- **Hash invariance:** `hashJpeg` hashes from SOS onward (`src/services/hashing.js:27-56`), so EXIF rewrites don't change `content_hash` **(verified)**. The DB `mtime` sync stops the scanner from treating a tagged file as changed.
- **Recommendations** come from `recommend()` (`src/services/recommend.js:32-93`). Score: `0.5·S + 0.3·T + 0.2·F`, where S is the share of photos within 200 m that carry the tag, T is the share within ±12 h, and F is 1 if any photo with the same `folder_name` has it. Tags scoring above 0.15 are kept, top 12 returned. The UI shows the reason only in a `title` tooltip (`tagging.js:50-56, 74`).
- **Folder keywords:** `extractKeywords` splits the immediate folder name on non-`[A-Za-z]` characters and drops tokens shorter than 3, stopwords, and system strings (`src/services/keywords.js:24-44`). After every scan, `regenerateFolderTags` adds and removes `source='automatic'` links (`keywords.js:56-102`, `scanner.js:286`).
- **Filtering:** the sidebar has a single `tag` filter plus `tagsAll` (AND) from the Apriori tag-combos panel (`src/api/queries.js:25-31`). The sidebar tag list comes from `stats()` (`queries.js:108-112`).
- **Missing today:** multi-select or batch tagging, tag rename/merge/delete, autocomplete, tag kinds (people/place/event), reading existing keywords from files on import, and tests for `exifwriter`, `recommend` or `keywords`.

## Strengths

- Per-link `source` (manual vs automatic) is the right model. It is well covered by `test/state-guards.test.js:86+`, and a user tag never gets swept by folder regeneration.
- Metadata-invariant hashing is solid and does what it claims. Tagged files keep their identity across moves.
- The write path is the right shape (temp file, rename, DB mtime sync). The guarantees inside it are what need hardening (see TG-1 to TG-4).
- The lightbox detail request uses a sequence guard (`lbSeq`), so tag chips never paint onto the wrong photo.
- Error payloads follow the structured `errorCode` contract.

## Suggestions

### TG-1 — Write-back silently wipes all EXIF when piexifjs can't parse it
- **Category:** Bug (data loss)
- **Impact:** High · **Effort:** S
- **Problem:** `exifwriter.js:65-68` catches *any* `piexif.load` failure and continues with an empty EXIF object. `piexif.insert` then **replaces** the existing APP1/Exif segment (`node_modules/piexifjs/piexif.js:930-958`), so the original's camera, date, GPS and orientation are gone. **(verified)** I took JPEGs with valid Make/DateTimeOriginal and gave them three kinds of slightly malformed IFD (bad IFD0 offset, huge entry count, unknown value type). In all three, `piexif.load` threw, `writeTagsToJpeg` returned success, and `Canon` and `2020:01:01` were gone from the file. The post-write check at `exifwriter.js:84` only re-parses the *new* EXIF, so it passes. The DB still holds the old date and GPS, so the user won't notice until they re-import or open the file in another app.
- **Proposal:** Use the empty-object fallback only when the file has **no** APP1/Exif segment (scan the markers, as `hashJpeg` already does). If an Exif segment exists but can't be parsed, refuse with a structured error such as `METADATA_UNSUPPORTED`: "This photo's camera data is in a format we can't safely rewrite. The tag was saved in the app only." Add a regression test that uses one of the malformed fixtures above.
- **Open questions:** None. This should ship before the next release.

### TG-2 — Write-back drops metadata: OffsetTime*, unknown tags, the user's caption, non-ASCII text
- **Category:** Bug (data loss) / Reliability
- **Impact:** High · **Effort:** M
- **Problem:** piexifjs 1.0.6 keeps only tags in its own table (`piexif.js:519` `if (tag in TAGS[t])`), and that table stops at EXIF 2.3. **(verified)** After one write-back:
  - `OffsetTimeOriginal: '+03:00'` was **removed**. Modern phones write this, and our own metadata pipeline uses it first for timezones (`src/services/metadata.js:149`). Re-importing the file, or opening it in Lightroom or Google Photos, now gives the wrong local time.
  - `ImageDescription: 'Grandma at the lake'` was **overwritten** with `beach, z?rich, ??` (`exifwriter.js:72`). A real caption is destroyed. ASCII-typed fields can't hold non-Latin-1 text, so `zürich` and Hebrew tags turn into mojibake.
  - Other vendor or newer tags are dropped too, and MakerNote blobs get relocated, which breaks makers that store absolute offsets.
- **Proposal:** Stop round-tripping EXIF altogether. Write keywords as a standalone **XMP APP1 segment** (`dc:subject` as an `rdf:Bag`) and leave the Exif APP1 segment byte-for-byte untouched. Lightroom, digiKam, Apple Photos and Windows Explorer read XMP keywords (Windows maps `System.Keywords` to `dc:subject`), so the "Other photo apps will see these tags" claim becomes true, which it mostly isn't for `XPKeywords`. APPn segments are still skipped by `hashJpeg`, so hash invariance holds. If an XMP packet already exists (from a phone or Lightroom), replace only the `dc:subject` bag and keep the rest. Never write `ImageDescription`.
- **Open questions:** Should we keep also writing `XPKeywords` for older Windows builds? If so, patch IFD0 surgically rather than through piexif. Should we write IPTC-IIM (APP13) for legacy tools? Is bundling `exiftool-vendored` acceptable instead? It's robust, but on Windows it ships Perl, roughly 20+ MB.

### TG-3 — Make the integrity check prove nothing but keywords changed
- **Category:** Reliability
- **Impact:** High · **Effort:** S
- **Problem:** The pre-rename check (`exifwriter.js:81-85`) only verifies the SOI marker and that piexif can re-parse what piexif just wrote. It would not have caught TG-1 or TG-2. The tooltip "The photo itself isn't changed" (`tagging.js:24`) is a promise the code doesn't check. There is also no `fsync` before the rename, so a power cut can leave a truncated original.
- **Proposal:** Before `renameSync`:
  1. Run `computeContentHash(tmp, 'jpg') === photo.content_hash`. The hash module already exists, and this is the cheapest strong check that pixel data is untouched.
  2. Parse both original and tmp with `exifr` (already a dependency) and require `DateTimeOriginal`, `OffsetTime*`, GPS, `Make`/`Model`, `Orientation` and `ImageDescription` to be identical.
  3. Call `fs.fsyncSync` on the tmp fd before the rename.
  
  Fail closed with a clear message. Optionally keep the first-ever original as `.smartgallery/backups/<content_hash>.jpg` (opt-in, size-capped) so "restore original" is possible.
- **Open questions:** Should a backup be on by default for the first N writes? The trust benefit is large and the disk cost is small for JPEGs.

### TG-4 — Lock and rename are fragile on Windows (stale locks, misleading errors, no retry)
- **Category:** Reliability / Bug
- **Impact:** High · **Effort:** M
- **Problem:**
  - **Stale lock = permanent failure.** If the process dies between `openSync(lockPath,'wx')` and the `finally`, `<file>.lock` is left behind and every later write fails with `WRITE_LOCK_FAILED` **(verified)**. Nothing ever cleans it up.
  - **Wrong error.** `exifwriter.js:58-60` turns *any* lock-open error into "Another write is in progress". That includes `EACCES`/`EPERM`/`EROFS` from read-only folders, SD cards and network shares, so the user is told to wait for a write that doesn't exist.
  - **No retry on rename.** On Windows, `renameSync` (`exifwriter.js:88`) often fails transiently with `EPERM`/`EBUSY` while Defender, the Search indexer, OneDrive or the Photos app holds the file. There is no retry.
  - **Sidecars in the user's folders.** The `.lock` and `.tmp` files are created next to the photos, so cloud-sync clients can pick them up mid-write.
  - **Changed file properties.** The renamed tmp gets a new "Date created" and loses the original's attributes and ADS. Write-back also bumps `mtime`, which reorders "sort by date modified" in Explorer.
- **Proposal:** Within a single process the handler is synchronous, so an in-memory `Set` of paths being written is enough. Move the cross-process lock into the catalog (`.smartgallery/locks/<photo_id>`), store pid and timestamp, and break locks older than about 60 s. Map `EEXIST` to `WRITE_LOCK_FAILED` and other errors to `PERMISSION_DENIED`/`PATH_NOT_FOUND` (`plan/features.md` §7). Give the tmp file a unique hidden name (`.<name>.sgt-<rand>.tmp`) and retry the rename with backoff (for example 5 tries over about 1 s) on `EPERM/EBUSY/EACCES`. Restore `atime`/`mtime` with `fs.utimesSync` after the rename, behind a setting "Keep file modified date", and sync the DB with the restored value.
- **Open questions:** Should "keep modified date" be the default? Most photo managers (digiKam, Lightroom) preserve it.

### TG-5 — Arrow keys and Escape in the tag input navigate or close the lightbox
- **Category:** Bug (UX)
- **Impact:** High · **Effort:** S
- **Problem:** The global lightbox `keydown` handler (`public/js/app.js:424-429`) doesn't check `e.target`. Pressing ←/→ to move the caret while typing a tag jumps to another photo and the typed text is lost. Escape closes the whole lightbox instead of clearing the input.
- **Proposal:** Return early when `e.target.closest('input, textarea, [contenteditable]')`. In the input, Escape should clear the field and blur. Add explicit tagging shortcuts: `T` focuses the tag input, `Enter` adds, `Ctrl+Enter` adds and moves to the next photo with focus kept in the input, and `1-9` accepts the n-th suggestion. That makes a keyboard-only "tag, next, tag" loop possible.
- **Open questions:** None.

### TG-6 — A failed write-back reports failure, but the tag *was* saved
- **Category:** Bug
- **Impact:** Med · **Effort:** S
- **Problem:** `server.js:320-329` commits the DB link first. If `writeTagsToJpeg` then throws, the handler returns 4xx (`server.js:339-341`). The client's `catch` (`tagging.js:97`) shows only an error toast and doesn't refresh chips, clear the input or update the sidebar. The tag is in the DB but invisible until the photo is reopened, and a retry fails the same way.
- **Proposal:** Always return 200 with `{ ok:true, wroteBack:false, writeError:{errorCode,message} }` plus the fresh `photo`. In the UI, render the chip and show a warning toast: "Tagged 'beach' in the app. Couldn't save it into the file: <reason>". Alternatively, roll the DB change back inside the same request so the operation is truly all-or-nothing. Either is fine; pick one and say which in the copy.
- **Open questions:** Should a failed write-back leave the photo marked "file out of sync" (see TG-9)?

### TG-7 — Bulk tagging: there is no way to tag hundreds of photos
- **Category:** Feature (UX)
- **Impact:** High · **Effort:** L
- **Problem:** Tagging is one photo at a time, inside the lightbox only (`app.js:241-243`). There is no selection model anywhere (`timeline.js` tiles only open the lightbox, `app.js:195`), and there's no batch endpoint. Tagging a 300-photo trip means 300 lightbox round-trips, and each one also re-runs a full-catalog recommendation scan (TG-11).
- **Proposal:**
  - **Selection:** Ctrl/Shift-click and a hover checkbox on tiles, Ctrl+A within the current view, and a "Select all N" button in the moment header (`timeline.js:256 renderHeader`). The moment and trip grouping is the natural unit ("tag this whole trip *Japan 2019*").
  - **Selection bar:** shows `N selected · [Add tag…] [Remove tag…] [Clear]`, plus the tags already on the selection with coverage (`beach 12/40`). Clicking a partial tag applies it to all; ✕ removes it from all.
  - **API:** `POST /api/tags/apply { photoIds, add:[...], remove:[...], writeback }`, a single DB transaction, returning per-photo results. If `writeback` is set, run the file writes as a background job reusing `runProgressJob` and the SSE progress bar (`server.js:46`), so the sync per-file write doesn't block Express. End with a summary like "287 saved to files, 13 skipped (HEIC/PNG), 2 failed [details]".
  - **Undo:** one Undo for the whole batch (store the diff client-side).
  - **Filters that support the workflow:** "Untagged" and "Not tag X" in the sidebar (`queries.js:25` currently supports only equality and AND).
- **Open questions:** Should selection survive filter changes? What is the maximum batch size before requiring confirmation for write-back (for example over 50 files)?

### TG-8 — Tag management: rename, merge, delete, autocomplete
- **Category:** Feature
- **Impact:** High · **Effort:** M
- **Problem:** There is no `/api/tags` CRUD. A typo ("berlin" vs "berln"), a near-duplicate ("new york" vs "nyc") or junk auto keywords (TG-10) can only be fixed photo by photo. Manual tags with zero links are never swept (`keywords.js:96-98` sweeps only `type='automatic'`). The input has `autocomplete="off"` and no suggestions (`tagging.js:19`), so duplicates multiply. Normalization is just `trim().toLowerCase()` (`server.js:303`):
  - "beach, sunset" becomes one tag.
  - Double spaces create distinct tags.
  - A `;` inside a name breaks the `XPKeywords` join (`exifwriter.js:71`).
  - There is no length cap.
- **Proposal:**
  - **Typeahead** in the tag input from the existing `stats().tags` list (already on the client), ranked by usage. Allow comma or Enter to add several tags at once.
  - **Normalization in one shared helper:** NFC, collapse whitespace, split on `,`, reject `;`, max about 64 chars.
  - **A "Manage tags" panel** opened from the sidebar Tags header. It lists tags with counts and a manual/auto badge and offers Rename (merges automatically if the target exists: `UPDATE OR IGNORE photo_tags SET tag_id=? …; DELETE …`), Merge selected, and Delete (with a count confirmation and Undo).
  - **Written-back photos:** any rename, merge or delete that touches them marks those photos "file out of sync" (TG-9) instead of silently diverging.
- **Open questions:** Should tags stay case-folded to lowercase forever, or should we store a display form ("New York") and match case-insensitively? The display form is nicer and matters once tags are written into files other apps show.

### TG-9 — Define the DB-to-file sync model (removal, automatic tags, sticky preference, import)
- **Category:** UX / Feature / Reliability
- **Impact:** Med · **Effort:** M
- **Problem:**
  - **Removal never updates the file** (`server.js:347-352`). A tag written into a JPEG can only be cleared as a side effect of a later write-back add.
  - **Write-back exports automatic folder keywords too** (`server.js:333` has no `source` filter), so junk like `rich`/`nchen`/`roll` (TG-10) is stamped into the user's originals.
  - **The checkbox is per-photo and resets** on every lightbox render (`tagging.js:22-26`). Tagging 50 photos means 50 ticks, and forgetting one leaves silent drift.
  - **Embedded keywords are never read on import.** `metadata.js:132-139` parses TIFF/EXIF/GPS only, not XMP/IPTC/XPKeywords. Keywords a user already has from Lightroom or Windows are ignored, and our own written tags don't come back when the same folder is opened as a new project.
- **Proposal:**
  - **One project-level setting:** "Save my tags into JPEG files: Off / On". In the lightbox, show a small status like "Saved in file ✓" or "App only", with a "Sync now" link.
  - **Write only `source='manual'` tags**, and rewrite the file on removal too.
  - **Track drift** with a `photos.tags_file_state` column (`synced | dirty | unsupported`) and a "Sync N photos to files" job.
  - **Import embedded keywords** as `source='file'` links (`exifr` with `xmp:true, iptc:true`, keys `subject`/`Keywords`/`XPKeywords`).
- **Open questions:** On conflict (a file keyword was removed externally and still exists in the DB), which side wins? A suggested rule: DB wins for photos with `synced` state, otherwise union.

### TG-10 — Folder keyword extraction mangles non-ASCII names and picks up generic words
- **Category:** Bug
- **Impact:** Med · **Effort:** S
- **Problem:** `keywords.js:29` splits on `[^A-Za-z]+`, which treats accented and non-Latin letters as separators. **(verified):**
  - `"Zürich 2019"` becomes `["rich"]`
  - `"München Oktoberfest"` becomes `["nchen","oktoberfest"]`
  - `"Café de Flore"` becomes `["caf","flore"]`
  - `"טיול לאילת"` becomes `[]`
  - `"Day 1"` becomes `["day"]`
  - `"Camera Roll"` becomes `["roll"]`
  - `"BeachTrip"` becomes `["beachtrip"]`
  
  These junk tags feed search, Apriori combos, cluster naming (`naming.js:50`) and recommendations, and with TG-9 unfixed they get written into files. Only the immediate parent folder is used (`scanner.js:111`), so `Trips/Japan 2019/Day 1` yields `day` and never `japan`.
- **Proposal:** Use `.normalize('NFC').split(/[^\p{L}]+/u)` and count length in code points (`[...tok].length`). Split camelCase. Add stopwords: `roll, images, day, whatsapp, export, edited, screenshots, backup, sent, received`. Optionally take keywords from all folder segments between the scan root and the file, with the parent weighted highest. Add unit tests with the examples above.
- **Open questions:** Hebrew and other RTL users: should the 3-character minimum apply to scripts where 2-letter words are meaningful? A suggested rule is `≥2` for non-Latin scripts.

### TG-11 — Recommendations: wrong "same folder", a bind-variable crash, and full scans on every keystroke
- **Category:** Bug / Performance
- **Impact:** Med · **Effort:** M
- **Problem:**
  - **"Same folder" means same basename.** `recommend.js:62-63` matches `folder_name`, which is just the basename (`scanner.js:111`). Every `Camera`, `2019` or `Misc` folder on disk counts as the same folder, so the "photos in the same folder" reason can be false.
  - **Crash on large folders.** `tagCountsIn` and the folder query build `IN (?,?,…)` with one placeholder per photo (`recommend.js:25-28, 68-71`). A folder or 12 h window with more than 32,766 photos (a phone dump) exceeds SQLite's variable limit. The route throws and the client hides the error (`tagging.js:62`), so those photos never get suggestions.
  - **Full-catalog work on every call.** Each call loads *every* geotagged photo into a fresh `SpatialIndex` (`recommend.js:44-46`), parses *every* `date_taken` in JS (`recommend.js:56-58`) and loads all tags (`recommend.js:74`). The UI calls it on every open, add and remove (`tagging.js:31, 95, 105, 118`). This is O(catalog) per click.
- **Proposal:** Push the work into SQL with subqueries instead of bound ID lists:
  - Temporal: `date_taken BETWEEN ? AND ?`. ISO-UTC strings sort correctly, and `idx_photos_timeline_keyset` exists.
  - Spatial: a bounding box on `idx_photos_coords`, then haversine on the few rows left.
  - Folder: match on the parent directory, using a new indexed `parent_dir` column or `substr(file_path, 1, ?)`.
  - Counts: `SELECT tag_id, COUNT(*) FROM photo_tags WHERE photo_id IN (SELECT …) GROUP BY tag_id`.
  
  This drops to milliseconds at 100k photos and removes the variable limit. Let the client skip the re-fetch after add/remove and just drop the accepted chip locally.
- **Open questions:** None.

### TG-12 — Recommendation quality and explainability
- **Category:** UX
- **Impact:** Med · **Effort:** S
- **Problem:**
  - **The folder term alone clears the threshold.** `F` is binary with weight 0.2 (`recommend.js:84`), above the 0.15 threshold (`config.js:72`). Any tag on *one* photo in a folder of 2,000 gets suggested on all 2,000.
  - **Automatic folder keywords from neighbouring folders are suggested too**, which adds noise. Ties are not broken meaningfully.
  - **The reason is hidden.** "Why" exists only as a hover `title` (`tagging.js:74`), invisible on touch and to screen readers, and it hides the counts the API already returns (`breakdown`).
  - **Cold start.** With no manual tags yet, the box is empty or junk, and nothing tells the user why.
- **Proposal:**
  - Make `F` a fraction: tagged peers divided by folder peers.
  - Down-weight `source='automatic'` links (for example ×0.3).
  - Add a co-occurrence signal from the existing Apriori itemsets ("photos tagged *beach* are often also *sunset*").
  - Render the reason inline under each chip in small text ("7 of 9 nearby · same day"), show `1-9` shortcut hints (TG-5), and add an "×" to dismiss a suggestion for this photo.
  - Add a "Suggest for whole moment" mode: aggregate scores over the selection (pairs with TG-7).
- **Open questions:** Should the weights or threshold be user-tunable or stay in `config.js` only?

### TG-13 — Removing a folder tag doesn't stick; Undo changes its type
- **Category:** Bug
- **Impact:** Med · **Effort:** S
- **Problem:**
  - **Removed folder tags come back.** Removing an automatic (folder) tag deletes the link (`server.js:349`), but the next scan's `regenerateFolderTags` re-creates it with `INSERT OR IGNORE` (`keywords.js:67-69, 87-92`), because the folder still yields the keyword.
  - **Undo turns it into a manual tag.** `undoRemove` re-adds via the normal POST (`tagging.js:116`), which always sets `source='manual'` (`server.js:324-325`). The tag then survives folder renames forever and loses its "folder" badge.
- **Proposal:**
  - **Removal:** store a tombstone: `source='suppressed'` (excluded from every read), or a `photo_tag_suppressions(photo_id, tag_id)` table that `regenerateFolderTags` consults.
  - **Undo:** add a `DELETE`-inverse endpoint, or a `source` field on POST that is honoured only for undo, so the original source is restored.
  - **Bulk fix for junk keywords:** "Never use 'roll' as a folder keyword" from the tag chip menu, writing to the user stopword list `extractKeywords` already accepts (`keywords.js:24`) but nothing wires up.
- **Open questions:** Should the user stopword list live per project (in the catalog) or globally?

### TG-14 — Tag kinds: people, places, events
- **Category:** Feature
- **Impact:** Med · **Effort:** M
- **Problem:** All tags are flat strings (`schema.sql:37-41`). Users think in "who / where / what event". The app already knows places (country, spatial clusters, trip and stop names from grouping) but never offers them as tags.
- **Proposal:**
  - Add `tags.kind` (`person | place | event | other`), chosen with a prefix in the input (`@anna`, `#wedding`, `!rome`) or a small dropdown, and colour-code the chips.
  - Auto-suggest `place` tags from the photo's cluster name and country.
  - Offer `event` tags from the open moment's title ("Tag all as *Japan 2019*").
  - Sidebar Tags groups by kind.
  - When writing back, `person` tags can later map to XMP `Iptc4xmpExt:PersonInImage`.
- **Open questions:** Is face detection on the roadmap? If so, `person` should be designed to hold face regions later.

### TG-15 — Tests and small correctness nits
- **Category:** Code quality
- **Impact:** Low · **Effort:** S
- **Problem:**
  - There are zero tests for `exifwriter.js`, `recommend.js` and `extractKeywords`. The suite (`test/`) covers hashing but not the write path it exists to protect.
  - An empty tag name returns `errorCode: 'INVALID_IMAGE_FORMAT'` (`server.js:305`).
  - The write-back format check is duplicated three times: client `isWritable` (`tagging.js:6-8`), server `canWriteBack` (`server.js:310`) and the writer (`exifwriter.js:44`). The client also ignores `config.formats.WRITEBACK`.
  - `stats().tags` excludes undated photos (`queries.js:111`), so sidebar counts disagree with filter results.
- **Proposal:**
  - Add `test/exifwriter.test.js` covering: hash unchanged, OffsetTime/GPS/Make/caption preserved, malformed EXIF refused, stale lock recovered, non-ASCII round-trip.
  - Add `test/keywords.test.js` with the TG-10 table.
  - Add `test/recommend.test.js`, including a more-than-32,766-photo folder case run against an in-memory DB.
  - Introduce a `VALIDATION_ERROR` code.
  - Expose `canWriteBack` in `photoDetail` so the client has a single source of truth.
  - Drop the `date_taken IS NOT NULL` condition from the tag counts.
- **Open questions:** None.

## Quick wins

High impact or a real bug, small effort:

- **TG-1:** stop wiping EXIF on parse failure.
- **TG-3:** content-hash and exifr equality check plus fsync before rename.
- **TG-5:** keyboard handling in the tag input, plus tagging shortcuts.
- **TG-6:** return success with a write warning instead of an error when the DB save succeeded.
- **TG-10:** Unicode-aware keyword splitting and stopwords.
- **TG-13:** sticky folder-tag removal and correct Undo.
- **TG-4 (partial):** map only `EEXIST` to `WRITE_LOCK_FAILED`, break stale locks, retry the rename on `EPERM/EBUSY`.
