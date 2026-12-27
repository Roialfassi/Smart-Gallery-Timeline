'use strict';

const config = require('../config');
const { getDb } = require('../db/database');

/**
 * Folder-name keyword extraction (plan/features.md Section 3B).
 *
 * Extracts clean keywords from folder names for word clustering and the tag
 * recommendation engine. Filters dates, numbers, system strings (DCIM, IMG_01,
 * 100CANON), and stopwords (English defaults + user-defined).
 */

const DEFAULT_STOPWORDS = new Set([
  ...config.tagging.STOPWORDS,
  // common English stopwords
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'from',
  'my', 'our', 'new', 'old', 'misc', 'untitled', 'folder', 'day', 'copy', 'file', 'files',
  // generic photo-folder words
  'pictures', 'picture', 'photos', 'images', 'pics', 'video', 'videos', 'media', 'roll', 'album',
  'screenshot', 'screenshots', 'whatsapp', 'telegram', 'sent', 'received', 'download', 'downloads',
  'import', 'imported', 'imports', 'export', 'exported', 'exports', 'edited', 'edits', 'backup', 'backups',
  // devices
  'iphone', 'ipad', 'android', 'phone', 'samsung', 'nikon', 'sony', 'gopro', 'fujifilm', 'panasonic', 'olympus',
  // months: dates are already first-class in the app
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october',
  'november', 'december', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  // Hebrew function words and "photos"
  'של', 'עם', 'את', 'על', 'תמונות',
]);

// system / device noise patterns
const SYSTEM_RE = /^(dcim|img|dsc|dscn|dscf|pano|mvimg|vid|mov|gopr|pxl)$/;
// Camera-made folder names: three digits and five characters (100CANON, 101MSDCF).
const DCF_FOLDER_RE = /^\d{3}[A-Z0-9_]{5}$/;
// Letters with their combining marks; Hebrew geresh/gershayim stay inside a word.
const WORD_RE = /[\p{L}\p{M}]+(?:[׳״][\p{L}\p{M}]+)*/gu;
// Two-letter words are usually noise in these scripts but real words elsewhere.
const LONG_WORD_SCRIPT_RE = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]/u;

function extractKeywords(folderName, extraStopwords = []) {
  if (!folderName) return [];
  const name = String(folderName).normalize('NFC').trim();
  if (DCF_FOLDER_RE.test(name)) return [];
  const stop = new Set([...DEFAULT_STOPWORDS, ...extraStopwords.map((w) => w.normalize('NFC').toLowerCase())]);
  const isNoise = (w) => stop.has(w) || SYSTEM_RE.test(w);

  const out = new Set();
  for (const word of name.replace(/(\p{L})['’]s(?!\p{L})/gu, '$1').match(WORD_RE) || []) {
    if (isNoise(word.toLowerCase())) continue; // before splitting: "WhatsApp", "iPhone"
    const parts = word
      .replace(/(\p{Ll}\p{M}*)(?=\p{Lu})/gu, '$1 ')          // BeachTrip -> Beach Trip
      .replace(/(\p{Lu})(?=\p{Lu}\p{Ll})/gu, '$1 ')          // NYCTrip -> NYC Trip
      .split(' ');
    for (const part of parts) {
      const tok = part.toLowerCase().normalize('NFC');
      const letters = (tok.match(/\p{L}/gu) || []).length;
      if (letters < (LONG_WORD_SCRIPT_RE.test(tok) ? 3 : 2) || isNoise(tok)) continue;
      out.add(tok);
    }
  }
  return [...out];
}

const MAX_TAG_LENGTH = 64; // code points

function validationError(message, details) {
  const e = new Error(message);
  e.errorCode = 'VALIDATION_ERROR';
  e.details = details;
  return e;
}

/**
 * The stored form of one tag name: NFC, single spaces, trimmed, lowercase.
 * Invisible direction marks (often pasted with Hebrew or Arabic) are dropped.
 * Throws VALIDATION_ERROR if empty, too long, or containing control characters.
 */
function normalizeTagName(raw) {
  if (typeof raw !== 'string') throw validationError('A tag must be text', { reason: 'type' });
  const name = raw
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/\s+/gu, ' ').trim()
    .normalize('NFC').toLowerCase().normalize('NFC');
  if (!name) throw validationError('Tag name is required', { reason: 'empty' });
  if (/[\p{Cc}\ufffe\uffff]/u.test(name) || !name.isWellFormed()) {
    throw validationError('A tag cannot contain control characters', { reason: 'characters' });
  }
  if ([...name].length > MAX_TAG_LENGTH) {
    throw validationError(`A tag can be at most ${MAX_TAG_LENGTH} characters`, { reason: 'length', max: MAX_TAG_LENGTH });
  }
  return name;
}

/**
 * Split typed text on commas into unique normalized names. Blank parts are
 * ignored, so the result may be empty; an invalid part throws VALIDATION_ERROR.
 */
function parseTagInput(text) {
  if (typeof text !== 'string') throw validationError('A tag must be text', { reason: 'type' });
  return [...new Set(text.split(',').filter((part) => part.trim()).map(normalizeTagName))];
}

/**
 * (Re)generate automatic folder-keyword tags for all active photos.
 *
 * Each photo's automatic tags are reconciled to mirror its *current* folder name:
 * missing keywords are linked and keywords the folder no longer yields are
 * unlinked. This keeps a moved/renamed photo from carrying its old folder's
 * keyword tags forever (which would otherwise pollute search, clustering, and
 * recommendations). Manual links (photo_tags.source='manual') are never read or
 * removed here, whatever the tag's name. A folder tag the user removed from a
 * photo (photo_tag_suppressions) is not added back.
 */
function regenerateFolderTags({ photoIds } = {}) {
  const db = getDb();
  const select = "SELECT id, folder_name FROM photos WHERE status = 'active'";
  // After a small import only the photos it touched need looking at.
  const byId = photoIds && db.prepare(`${select} AND id = ?`);
  const photos = byId ? photoIds.map((id) => byId.get(id)).filter(Boolean) : db.prepare(select).all();

  const upsertTag = db.prepare(
    "INSERT INTO tags (name, type) VALUES (?, 'automatic') ON CONFLICT(name) DO NOTHING"
  );
  const getTagId = db.prepare('SELECT id FROM tags WHERE name = ?');
  // OR IGNORE: an existing manual link to the same tag stays manual.
  const link = db.prepare(
    "INSERT OR IGNORE INTO photo_tags (photo_id, tag_id, source) VALUES (?, ?, 'automatic')"
  );
  // Only links this pass created are ours to remove — never a user's link,
  // even when its tag name matches a folder keyword.
  const curAuto = db.prepare(
    "SELECT t.id, t.name FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id " +
    "WHERE pt.photo_id = ? AND pt.source = 'automatic'"
  );
  const unlink = db.prepare('DELETE FROM photo_tags WHERE photo_id = ? AND tag_id = ?');

  // Catalogs from before the suppressions table have nothing to respect.
  const hasSuppressions = !!db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'photo_tag_suppressions'"
  ).get();
  const suppressed = new Set(hasSuppressions
    ? db.prepare('SELECT s.photo_id, t.name FROM photo_tag_suppressions s JOIN tags t ON t.id = s.tag_id')
      .all().map((r) => `${r.photo_id}:${r.name}`)
    : []);

  let created = 0;
  const tx = db.transaction(() => {
    for (const p of photos) {
      const want = new Set(
        extractKeywords(p.folder_name).filter((kw) => !suppressed.has(`${p.id}:${kw}`))
      );
      // Drop automatic links the current folder name no longer implies.
      for (const t of curAuto.all(p.id)) {
        if (!want.has(t.name)) unlink.run(p.id, t.id);
      }
      // Add automatic links for any keyword the photo is missing.
      for (const kw of want) {
        upsertTag.run(kw);
        const tag = getTagId.get(kw);
        if (!tag) continue;
        if (link.run(p.id, tag.id).changes) created++;
      }
    }
    // Sweep automatic tags that now link to no photo (e.g. a renamed folder's old
    // keywords) so the tags table doesn't accumulate dead rows. Suppressed tags
    // stay: deleting one would cascade to the suppression and bring the tag back.
    db.prepare(
      "DELETE FROM tags WHERE type = 'automatic' AND id NOT IN (SELECT tag_id FROM photo_tags)" +
      (hasSuppressions ? ' AND id NOT IN (SELECT tag_id FROM photo_tag_suppressions)' : '')
    ).run();
  });
  tx();
  return created;
}

module.exports = { extractKeywords, regenerateFolderTags, normalizeTagName, parseTagInput, MAX_TAG_LENGTH };
