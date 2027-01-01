'use strict';

const { countryName, allCountryNames } = require('./geocode');

/**
 * Shared labelling for timeline groups and spatial clusters, so a place reads the
 * same everywhere.
 *
 *   place(photos)               -> { name: "New York, United States", share: 0.9 }
 *   placeName(photos)           -> name only; "France & Italy"; "Area" if nothing is known
 *   dateRangeLabel(start, end)  -> "May 4–7, 2024" | "Jun 28 – Jul 3, 2024" | "2024"
 *
 * Folder names are read as whole phrases, not words: "New York 2023" is "New York",
 * "Los Angeles" is never "Los". Dates and filler ("trip", "vacation") are trimmed
 * from the ends, and folders that are never places ("Camera Roll") are ignored.
 */

/* ------------------------------ word lists ------------------------------- */

const words = (s) => new Set(s.trim().split(/\s+/));

// Trimmed from either end of a folder name.
const FILLER = words(`
  trip trips vacation vacations holiday holidays adventure adventures weekend weekends getaway
  travel travels tour visit visiting roadtrip journey excursion`);
// Removed together with the filler word after them: "road trip", "city break".
const FILLER_PREFIX = words('road day city long business family summer winter spring autumn fall our my');
const SEASON = words('spring summer autumn fall winter');
const MONTH = words(`jan january feb february mar march apr april may jun june jul july aug august
  sep sept september oct october nov november dec december`);
const PREPOSITION = words('to in at of from the a an and & with');

// Apps, devices and housekeeping. Never places; trimmed from the ends too.
const NOISE = words(`
  camera roll dcim whatsapp telegram instagram facebook messenger snapchat signal viber tiktok
  screenshot screenshots download downloads export exports exported import imports imported
  upload uploads backup backups sync icloud dropbox onedrive lightroom iphone ipad android samsung
  pixel gopro canon nikon sony phone mobile photo photos picture pictures pic pics image images img
  video videos media jpg jpeg png heic raw raws edited edits originals selects`);
// Say nothing on their own, but may be part of a real name ("New York", "Old Town").
const VAGUE = words(`
  new old misc miscellaneous untitled folder album albums my our the a an and of stuff temp tmp test
  recent recents favorites favourites unsorted sorted various other others all saved documents desktop
  family friends kids me us home day dump google copy inbox shared archive euro europe asia abroad`);
const SYSTEM_RE = /^(\d+[a-z_]*|dsc[a-z]?|mvimg|pano|vid|mov|wa|p)$/i;

// What people write for a country besides its dataset name.
const ALIASES = {
  US: ['usa', 'us', 'america', 'united states of america', 'the us', 'the usa'],
  GB: ['uk', 'great britain', 'britain', 'england', 'the uk'],
  AE: ['uae'], CZ: ['czech republic'], NL: ['holland', 'the netherlands'], TR: ['türkiye', 'turkiye'],
  KR: ['korea'], CI: ["côte d'ivoire"], MM: ['burma'], TL: ['timor-leste'], CV: ['cape verde'],
  VA: ['vatican'], BA: ['bosnia'], MK: ['macedonia'], PH: ['the philippines'], MV: ['the maldives'],
};

let countryPhrases = null; // [lowercase phrase words, iso]
function countries() {
  if (countryPhrases) return countryPhrases;
  countryPhrases = [];
  for (const [iso, name] of allCountryNames()) {
    for (const phrase of [name, ...(ALIASES[iso] || [])]) countryPhrases.push([phrase.toLowerCase().split(' '), iso]);
  }
  countryPhrases.sort((a, b) => b[0].length - a[0].length);
  return countryPhrases;
}

/* ----------------------------- folder phrases ---------------------------- */

const isNumber = (w) => /^\d+$/.test(w);
const lc = (t) => t.w.toLowerCase();

/**
 * Split a folder name into words with dates and bracketed copy numbers removed.
 * `gap` marks a word that follows a separator or a removed date; `dated` one with
 * a removed date right after it.
 */
function tokenize(folderName) {
  const text = String(folderName || '')
    .normalize('NFC')
    .replace(/[([]\d+[)\]]/g, ' ; ')                                             // "Paris (2)"
    .replace(/(?<!\d)(?:19|20)\d{2}[-_. ]?(?:0[1-9]|1[0-2])(?:[-_. ]?(?:0[1-9]|[12]\d|3[01]))?(?!\d)/g, ' | ')
    .replace(/(?<!\d)\d{1,2}[-_./]\d{1,2}[-_./](?:\d{4}|\d{2})(?!\d)/g, ' | ')   // 12-05-2024
    .replace(/(?<!\d)(?:19|20)\d{2}(?!\d)/g, ' | ')
    .replace(/_+/g, ' ')
    .replace(/(\p{L}{2,})(\d+)/gu, '$1 $2');                                     // "Paris2" -> "Paris 2"

  // A hyphen inside a name is kept ("Aix-en-Provence") unless the parts read as
  // separate words ("paris-france", "tokyo-trip").
  const countryWords = new Set(countries().filter(([p]) => p.length === 1).map(([p]) => p[0]));
  const separate = (w) => FILLER.has(w) || NOISE.has(w) || SEASON.has(w) || countryWords.has(w) || isNumber(w);
  const out = [];
  let gap = true;
  for (const chunk of text.split(/\s+/)) {
    if (!chunk) continue;
    if (chunk === '|' && out.length) out[out.length - 1].dated = true;
    const parts = chunk.split('-');
    const pieces = parts.length > 1 && parts.some((p) => separate(p.toLowerCase())) ? parts : [chunk];
    pieces.forEach((piece, i) => {
      let w = piece.replace(/^[^\p{L}\p{N}&]+|[^\p{L}\p{M}\p{N}&.]+$/gu, '');
      if (!/\..*\.$/.test(w)) w = w.replace(/\.+$/, ''); // keep "D.C.", not a stray full stop
      if (!w) { gap = true; return; }
      out.push({ w, gap: gap || i > 0 });
      gap = /[,;:|)\]]$/.test(piece);
    });
  }
  return out.map((t, i) => ({ ...t, last: i === out.length - 1 || out[i + 1].gap }));
}

const PLACE_NUMBER = words('route highway hwy interstate area pier gate studio district section camp stage');

/** Drop day/month numbers and "Day 3", keeping numbers that are part of a name. */
function dropDates(tokens) {
  const out = [];
  let gap = false;
  tokens.forEach((t, i) => {
    const prev = i ? lc(tokens[i - 1]) : '';
    const next = tokens[i + 1] ? lc(tokens[i + 1]) : '';
    const w = lc(t);
    const day = (x) => /^\d{1,2}(st|nd|rd|th)?$/.test(x);
    const drop =
      (/^\d/.test(w) && !PLACE_NUMBER.has(prev) && (isNumber(w) || day(w))) ||
      (w === 'day' && isNumber(next)) ||
      // "May 2024", "12 May", "Rome March"; but "Viña del Mar", "Mar Vista", "May Bay".
      (MONTH.has(w) && prev !== 'del' && (day(prev) || day(next) || t.dated || (t.last && w.length > 3))) ||
      (MONTH.has(w) && tokens.length === 1);
    if (drop) { gap = true; return; }
    out.push({ ...t, gap: t.gap || gap });
    gap = false;
  });
  return out;
}

const matchAt = (tokens, i, phrase) =>
  i >= 0 && i + phrase.length <= tokens.length && phrase.every((w, k) => lc(tokens[i + k]) === w);

/** Trim filler, noise and the photo's own country from both ends. */
function trim(tokens, iso) {
  let t = tokens.slice();
  for (let changed = true; changed && t.length;) {
    changed = false;
    const last = lc(t[t.length - 1]);
    if (FILLER.has(last)) {
      t.pop();
      while (t.length && FILLER_PREFIX.has(lc(t[t.length - 1]))) t.pop();
      changed = true;
    } else if (NOISE.has(last) || PREPOSITION.has(last) || SEASON.has(last)) {
      t.pop(); changed = true;
    } else {
      const own = countries().find(([p, c]) => c === iso && matchAt(t, t.length - p.length, p));
      // "Gulf of Mexico" keeps its country; "Trip to Mexico" and "Tokyo Japan" don't.
      const rest = own ? t.slice(0, -own[0].length) : null;
      const dangling = rest && rest.length > 1 && PREPOSITION.has(lc(rest[rest.length - 1])) &&
        !FILLER.has(lc(rest[rest.length - 2])) && !SEASON.has(lc(rest[rest.length - 2]));
      if (rest && !dangling) { t = rest; changed = true; }
    }
    if (!t.length || changed) continue;

    const first = lc(t[0]);
    const second = t[1] ? lc(t[1]) : '';
    if (FILLER.has(first) || NOISE.has(first)
      || (FILLER_PREFIX.has(first) && FILLER.has(second))
      || ((first === 'my' || first === 'our') && second)
      || (SEASON.has(first) && t[1] && (t[1].gap || PREPOSITION.has(second)))) {
      t.shift(); changed = true;
      while (t.length > 1 && PREPOSITION.has(lc(t[0])) && !(lc(t[0]) === 'the')) t.shift();
    } else {
      // "Japan - Kyoto" but not "Mexico City": only before a separator.
      const own = countries().find(([p, c]) => c === iso && matchAt(t, 0, p) && t[p.length] && t[p.length].gap);
      if (own) { t = t.slice(own[0].length); changed = true; }
    }
  }
  return t;
}

/** Original casing, except that an all-lower or all-upper name is title-cased. */
function display(tokens) {
  const text = tokens.map((t) => t.w).join(' ').replace(/[&\s]+$/, '');
  const letters = text.replace(/[^\p{L}]/gu, '');
  const flat = text === text.toLowerCase() || (text === text.toUpperCase() && letters.length > 4);
  if (!flat) return text;
  return text.toLowerCase().split(' ')
    .map((w, i) => (i && PREPOSITION.has(w) ? w : w.replace(/^\p{L}/u, (c) => c.toUpperCase())))
    .join(' ');
}

/**
 * The name a folder gives its photos, or null when it says nothing about where
 * or what they are. `iso` is the photos' own country, whose name is left out.
 * @returns {{name: string, isCountry?: boolean} | null}
 */
function folderPhrase(folderName, iso = null) {
  const key = `${iso}|${folderName}`;
  if (!phraseCache.has(key)) {
    if (phraseCache.size > 5000) phraseCache.clear();
    phraseCache.set(key, readFolder(folderName, iso));
  }
  return phraseCache.get(key);
}
const phraseCache = new Map(); // regrouping on every slider step asks about the same folders

function readFolder(folderName, iso) {
  const tokens = dropDates(tokenize(folderName));
  if (!tokens.length) return null;
  const says = (t) => !(NOISE.has(lc(t)) || VAGUE.has(lc(t)) || FILLER.has(lc(t)) || SEASON.has(lc(t)) ||
    PREPOSITION.has(lc(t)) || FILLER_PREFIX.has(lc(t)) || SYSTEM_RE.test(t.w));
  if (!tokens.some(says)) return null;
  const core = trim(tokens, iso);
  if (core.some(says)) return { name: display(core) };
  // Nothing left but the country itself: "Italy 2023".
  return iso && tokens.length > core.length ? { name: countryName(iso), isCountry: true } : null;
}

/** ISO codes of the countries a phrase names. */
function countriesNamed(name) {
  const tokens = name.split(/[\s,-]+/).map((w) => ({ w }));
  const named = (p, i) => matchAt(tokens, i, p) && !(i && lc(tokens[i - 1]) === 'new'); // not "New Mexico"
  return countries().filter(([p]) => tokens.some((_, i) => named(p, i))).map(([, iso]) => iso);
}

/* --------------------------------- places -------------------------------- */

// A folder names a group only when it covers this much of it.
const MIN_SHARE = 0.6;
// A country this small a part of the located photos is a stray, not a stop.
const MIN_COUNTRY_SHARE = 0.1;

/** Countries of a photo set: [[iso, count], ...] in order of first appearance. */
function countryCounts(photos) {
  const counts = new Map();
  for (const p of photos) if (p.country_code) counts.set(p.country_code, (counts.get(p.country_code) || 0) + 1);
  return [...counts];
}

/** The country holding at least MIN_SHARE of the located photos, or null. */
function mainCountry(counts) {
  const total = counts.reduce((a, [, n]) => a + n, 0);
  const top = counts.reduce((a, b) => (b[1] > a[1] ? b : a), [null, 0]);
  return top[1] > 0 && top[1] >= MIN_SHARE * total ? top[0] : null;
}

/** "France", "France & Italy", "France, Italy & Spain", "France, Italy & 3 more". */
function countriesLabel(counts) {
  const total = counts.reduce((a, [, n]) => a + n, 0);
  let kept = counts.filter(([, n]) => n >= MIN_COUNTRY_SHARE * total);
  if (!kept.length) kept = counts;
  const names = [...new Set(kept.map(([iso]) => countryName(iso)))];
  if (names.length <= 1) return names[0] || null;
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`;
  return `${names[0]}, ${names[1]} & ${names.length - 2} more`;
}

/**
 * A human place label for a set of photos, and how much of the set its folder name
 * covers (`share`, 0..1). A folder covering less than 60% never names the set; the
 * label is then its countries with share 0, or "Area" when none are known.
 * `except` is a folder whose name says nothing about these photos in particular.
 */
function place(photos, { except = null } = {}) {
  // Each distinct folder is read once, against its own photos' country.
  const folders = new Map();
  for (const p of photos) {
    const key = p.folder_name && p.folder_name !== except ? p.folder_name : '';
    if (!folders.has(key)) folders.set(key, []);
    folders.get(key).push(p);
  }
  const all = countryCounts(photos);
  const phrases = new Map(); // lowercase name -> { name, isCountry, members }
  for (const [folder, members] of folders) {
    const own = countryCounts(members);
    const phrase = folderPhrase(folder, own.length ? mainCountry(own) : mainCountry(all));
    if (!phrase) continue;
    const key = phrase.name.toLowerCase();
    if (!phrases.has(key)) phrases.set(key, { ...phrase, members: [] });
    phrases.get(key).members.push(...members);
  }

  // "Paris" also speaks for "Paris Louvre"; on a tie the fuller name wins.
  let best = null;
  for (const [key, ph] of phrases) {
    const covered = [];
    for (const [k, other] of phrases) if (k === key || k.startsWith(key + ' ')) covered.push(...other.members);
    if (!best || covered.length > best.covered.length ||
      (covered.length === best.covered.length && key.startsWith(best.key + ' '))) {
      best = { key, name: ph.name, isCountry: ph.isCountry, covered };
    }
  }

  if (best && best.covered.length >= MIN_SHARE * photos.length) {
    const share = best.covered.length / photos.length;
    if (best.isCountry) return { name: best.name, share };
    // Add a country only when these very photos are mostly in it and the name
    // doesn't already carry one.
    const iso = mainCountry(countryCounts(best.covered));
    const pair = iso && !countriesNamed(best.name).length;
    return { name: pair ? `${best.name}, ${countryName(iso)}` : best.name, share };
  }
  return { name: countriesLabel(all) || 'Area', share: 0 };
}

function placeName(photos) {
  return place(photos).name;
}

/* ---------------------------------- dates -------------------------------- */

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_MS = 24 * 3600 * 1000;
const DAY_RANGE_MAX = 45; // days; longer spans are labelled by month
const TROPICS = 23.5;

/** The calendar day a date string itself states; any zone suffix is ignored. */
function calendarDay(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? { y: +m[1], m: m[2] - 1, d: +m[3], t: Date.UTC(+m[1], m[2] - 1, +m[3]) } : null;
}

/** Season number (0 = Dec–Feb) and the year it starts in. */
const seasonOf = ({ y, m }) => ({ i: Math.floor(((m + 1) % 12) / 3), y: m < 2 ? y - 1 : y });
const NORTH = ['Winter', 'Spring', 'Summer', 'Autumn'];

/**
 * Compact date label for a span. Pass wall-clock `date_local` values; each string
 * is read at face value, so a UTC `date_taken` would label the UTC day.
 *
 * Seasons are named only when the caller gives a `latitude` outside the tropics,
 * because June is not summer in Sydney; otherwise long spans read "Jun – Aug 2024".
 */
function dateRangeLabel(start, end, { latitude = null } = {}) {
  let a = calendarDay(start);
  if (!a) return '';
  let b = calendarDay(end) || a;
  // Flying east to west can put the last photo's local day before the first's.
  if (b.t < a.t) [a, b] = [b, a];
  const days = Math.round((b.t - a.t) / DAY_MS);
  const sameYear = a.y === b.y;

  if (days === 0) return `${MON[a.m]} ${a.d}, ${a.y}`;
  if (sameYear && a.m === b.m) return `${MON[a.m]} ${a.d}–${b.d}, ${a.y}`;
  if (days < DAY_RANGE_MAX) {
    const from = `${MON[a.m]} ${a.d}${sameYear ? '' : `, ${a.y}`}`;
    return `${from} – ${MON[b.m]} ${b.d}, ${b.y}`;
  }
  const sa = seasonOf(a), sb = seasonOf(b);
  if (latitude != null && Math.abs(latitude) > TROPICS && sa.i === sb.i && sa.y === sb.y) {
    const name = NORTH[latitude < 0 ? (sa.i + 2) % 4 : sa.i];
    return sa.i === 0 ? `${name} ${sa.y}–${String(sa.y + 1).slice(2)}` : `${name} ${sa.y}`;
  }
  if (sameYear) {
    return a.m === 0 && b.m === 11 && days > 300 ? String(a.y) : `${MON[a.m]} – ${MON[b.m]} ${a.y}`;
  }
  if (days > 330 * (b.y - a.y)) return `${a.y}–${b.y}`;
  return `${MON[a.m]} ${a.y} – ${MON[b.m]} ${b.y}`;
}

const LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** The months of a span in words: "March 2016", "March – April 2016", "December 2016 – January 2017". */
function monthsLabel(start, end) {
  let a = calendarDay(start);
  if (!a) return '';
  let b = calendarDay(end) || a;
  if (b.t < a.t) [a, b] = [b, a];
  if (a.y !== b.y) return `${LONG[a.m]} ${a.y} – ${LONG[b.m]} ${b.y}`;
  return a.m === b.m ? `${LONG[a.m]} ${a.y}` : `${LONG[a.m]} – ${LONG[b.m]} ${a.y}`;
}

module.exports = { placeName, place, folderPhrase, dateRangeLabel, monthsLabel, countries };
