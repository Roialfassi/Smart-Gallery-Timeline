'use strict';

const { getDb } = require('../db/database');
const { countries: countryPhrases } = require('./naming');
const { countryName } = require('./geocode');
const { catalogSignature } = require('./signature');
const { facets, library } = require('./library');

/**
 * Universal search: turns "Italy 2022" or "Paris favorites" into parts a person can
 * recognise (and remove one by one) and into the SQL that finds the photos. It all
 * happens on this computer.
 *
 * parse() reads the text left to right and always takes the longest phrase it knows:
 * dates, favourites, holidays, seasons, events, albums, countries, cities, cameras,
 * tags. Whatever is left over is looked up in file, folder, tag, city and event names.
 *
 * Parts are combined the way people mean it. Two countries, cities, cameras or years
 * are alternatives, because no photo is in both; everything else narrows the result.
 * "or" joins any two parts, a leading minus excludes, and quotes search literal text.
 */

/* ----------------------------------- words ----------------------------------- */

const fold = (s) => String(s == null ? '' : s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_OF = new Map();
MONTHS.forEach((m, i) => { MONTH_OF.set(m, i + 1); MONTH_OF.set(m.slice(0, 3), i + 1); });
MONTH_OF.set('sept', 9);

const FAVORITE = new Set(['favorite', 'favorites', 'favourite', 'favourites', 'fav', 'favs', 'starred']);
// Words that carry no meaning of their own in "photos from my trip in Italy".
const FILLER = new Set(`photo photos picture pictures pic pics image images from in at on of the a an my our with and
  taken during by shot near to for`.split(/\s+/));

// Holidays on fixed dates, as [first, last] month-day.
const HOLIDAYS = [
  { label: 'Christmas', names: ['christmas', 'xmas', 'christmas eve', 'christmas day'], from: '12-24', to: '12-26', text: 'christmas' },
  { label: "New Year's", names: ['new year', "new year's", 'new years', "new year's eve", 'new years eve', 'silvester'], from: '12-31', to: '01-01', text: 'new year' },
  { label: 'Halloween', names: ['halloween'], from: '10-31', to: '10-31', text: 'halloween' },
  { label: "Valentine's Day", names: ['valentine', 'valentines', "valentine's", 'valentines day', "valentine's day"], from: '02-14', to: '02-14', text: 'valentine' },
];
// Meteorological seasons in the north; photos south of the equator use the opposite one.
const SEASONS = {
  spring: ['Spring', [3, 4, 5]], summer: ['Summer', [6, 7, 8]],
  autumn: ['Autumn', [9, 10, 11]], fall: ['Autumn', [9, 10, 11]], winter: ['Winter', [12, 1, 2]],
};

const pad = (n) => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const isYear = (w) => /^(19|20)\d\d$/.test(w || '');

/* ----------------------------------- vocabulary ----------------------------------- */

const VISIBLE = "status = 'active' AND date_taken IS NOT NULL AND hidden = 0";
let vocabCache = { key: null, value: null };

/** Tags with how many visible photos each has, the user's own first. Counted here: joining takes SQLite 100 ms in a large library. */
function tagCounts(db, visible) {
  const tags = new Map(db.prepare('SELECT id, name FROM tags').raw().all().map(([id, name]) => [id, { name, count: 0, manual: 0 }]));
  for (const [photo, tag, source] of db.prepare('SELECT photo_id, tag_id, source FROM photo_tags').raw().iterate()) {
    if (!visible.has(photo)) continue;
    const t = tags.get(tag);
    t.count++;
    if (source === 'manual') t.manual = 1;
  }
  return [...tags.values()].filter((t) => t.count).sort((a, b) => b.manual - a.manual || b.count - a.count || (a.name < b.name ? -1 : 1));
}

/** Everything in this library that a search can name, with how many photos it has. */
function vocabulary(db = getDb()) {
  const key = `${db.name}|${catalogSignature(db)}`;
  if (vocabCache.key === key) return vocabCache.value;
  const f = facets(db);
  const visible = new Set();
  for (const p of library(db).rows) visible.add(p.id);
  const v = {
    ...f,
    countries: f.countries.map((r) => ({ ...r, code: r.name, name: countryName(r.name) })),
    tags: tagCounts(db, visible),
    albums: db.prepare(
      `SELECT a.id, a.name, COUNT(photos.id) count FROM albums a LEFT JOIN album_photos ap ON ap.album_id = a.id
       LEFT JOIN photos ON photos.id = ap.photo_id AND ${VISIBLE} GROUP BY a.id ORDER BY a.updated_at DESC`).all(),
    events: db.prepare(
      "SELECT photo_id id, step, title name, start_at, end_at FROM event_meta WHERE title IS NOT NULL AND title <> '' AND start_at IS NOT NULL").all(),
    favorites: db.prepare('SELECT id FROM photos WHERE favorite = 1').pluck().all().filter((id) => visible.has(id)).length,
  };
  // Phrase lookups for parse(), by folded text.
  const phrases = (list) => {
    const map = new Map();
    for (const e of list) if (!map.has(fold(e.name))) map.set(fold(e.name), e);
    return map;
  };
  v.by = { city: phrases(v.cities), tag: phrases(v.tags), album: phrases(v.albums), event: phrases(v.events), camera: phrases(v.cameras), make: phrases(v.makes) };
  // One lookup per phrase length would be slow with many tags, so know the longest.
  v.longest = Math.max(4, ...Object.values(v.by).flatMap((m) => [...m.keys()].map((k) => k.split(/\s+/).length)));
  vocabCache = { key, value: v };
  return v;
}

/* ----------------------------------- reading dates ----------------------------------- */

const range = (from, to, label) => ({ type: 'date', from, to, label });

/** A date at words[i]: { used, from, to, label } or a month without a year, or null. */
function readDate(words, i, now) {
  const w = words[i];
  const n = words[i + 1];
  const iso = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(w);
  if (iso && isYear(iso[1]) && +iso[2] >= 1 && +iso[2] <= 12) {
    const [, y, m, d] = iso;
    if (!d) return { used: 1, ...month(+y, +m) };
    return +d >= 1 && +d <= lastDay(+y, +m) ? { used: 1, ...day(+y, +m, +d) } : null;
  }
  const dayNo = (x) => { const m = /^(\d{1,2})(st|nd|rd|th)?$/.exec(x || ''); return m && +m[1] >= 1 && +m[1] <= 31 ? +m[1] : null; };
  const valid = (y, m, d) => d <= lastDay(y, m);
  if (MONTH_OF.has(w)) {
    const m = MONTH_OF.get(w);
    if (isYear(n)) return { used: 2, ...month(+n, m) };
    if (dayNo(n)) {
      const y = words[i + 2];
      if (isYear(y) && valid(+y, m, dayNo(n))) return { used: 3, ...day(+y, m, dayNo(n)) };
      if (valid(2024, m, dayNo(n))) return { used: 2, type: 'monthday', month: m, day: dayNo(n), label: `${cap(MONTHS[m - 1])} ${dayNo(n)}` };
    }
    return { used: 1, type: 'month', month: m, label: cap(MONTHS[m - 1]) };
  }
  if (dayNo(w) && MONTH_OF.has(n)) {
    const m = MONTH_OF.get(n);
    const y = words[i + 2];
    if (isYear(y) && valid(+y, m, dayNo(w))) return { used: 3, ...day(+y, m, dayNo(w)) };
    if (valid(2024, m, dayNo(w))) return { used: 2, type: 'monthday', month: m, day: dayNo(w), label: `${cap(MONTHS[m - 1])} ${dayNo(w)}` };
  }
  if (isYear(w)) {
    if (MONTH_OF.has(n) && !isYear(words[i + 2])) return { used: 2, ...month(+w, MONTH_OF.get(n)) };
    return { used: 1, ...range(w, w, w) };
  }
  if (w === 'today' || w === 'yesterday') {
    const d = new Date(now.getTime() - (w === 'yesterday' ? 86400000 : 0));
    return { used: 1, ...day(d.getFullYear(), d.getMonth() + 1, d.getDate()), label: cap(w) };
  }
  if ((w === 'last' || w === 'this') && (n === 'year' || n === 'month')) {
    const back = w === 'last' ? 1 : 0;
    const label = `${cap(w)} ${n}`;
    if (n === 'year') { const y = String(now.getFullYear() - back); return { used: 2, ...range(y, y, label) }; }
    const d = new Date(now.getFullYear(), now.getMonth() - back, 1);
    return { used: 2, ...month(d.getFullYear(), d.getMonth() + 1), label };
  }
  return null;
}
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const month = (y, m) => range(`${y}-${pad(m)}`, `${y}-${pad(m)}`, `${cap(MONTHS[m - 1])} ${y}`);
const day = (y, m, d) => range(`${y}-${pad(m)}-${pad(d)}`, `${y}-${pad(m)}-${pad(d)}`, `${cap(MONTHS[m - 1])} ${d}, ${y}`);

/** "2019-2021", "from May 2020 to June 2021", "since 2020", "before 2019": { used, ...range } or null. */
function readRange(words, i, now) {
  const both = /^((?:19|20)\d\d)[-–—]((?:19|20)\d\d)$/.exec(words[i]);
  if (both) return { used: 1, ...span({ from: both[1], label: both[1] }, { to: both[2], label: both[2] }) };
  const w = words[i];
  if (['since', 'after', 'before', 'until', 'till'].includes(w)) {
    const d = readDate(words, i + 1, now);
    if (!d || d.type !== 'date') return null;
    const label = `${cap(w)} ${d.label}`;
    if (w === 'since') return { used: 1 + d.used, ...range(d.from, null, label) };
    if (w === 'after') return { used: 1 + d.used, ...range(null, null, label), after: d.to };
    if (w === 'before') return { used: 1 + d.used, ...range(null, null, label), before: d.from };
    return { used: 1 + d.used, ...range(null, d.to, label) };
  }
  const lead = w === 'between' || w === 'from' ? 1 : 0;
  const a = readDate(words, i + lead, now);
  if (!a || a.type !== 'date') return null;
  const mid = words[i + lead + a.used];
  if (!['to', 'until', 'till', '-', '–', '—', ...(w === 'between' ? ['and'] : [])].includes(mid)) return null;
  const b = readDate(words, i + lead + a.used + 1, now);
  if (!b || b.type !== 'date') return null;
  return { used: lead + a.used + 1 + b.used, ...span(a, b) };
}
function span(a, b) {
  const [x, y] = String(a.from) <= String(b.to) ? [a, b] : [b, a];
  return range(x.from || x.to, y.to || y.from, `${x.label} – ${y.label}`);
}

/* ----------------------------------- parsing ----------------------------------- */

/** Words with their position in the text; a quoted phrase is one literal word. */
function tokenize(q) {
  const out = [];
  const re = /(-?)(?:(\w+):)?"([^"]*)"?|\S+/g;
  for (let m; (m = re.exec(q));) {
    const word = { start: m.index, end: m.index + m[0].length };
    if (m[3] !== undefined) out.push({ ...word, not: m[1] === '-', field: m[2] ? m[2].toLowerCase() : null, literal: m[3].trim() });
    else {
      let w = m[0].replace(/[,;]+$/, '');
      const not = /^-[^\d\s-]/.test(w);
      if (not) w = w.slice(1);
      const field = /^(tag|camera|folder|file|city|country|album|event):(.+)$/i.exec(w);
      const hash = /^#(.+)$/.exec(w);
      if (hash) out.push({ ...word, not, field: 'tag', literal: hash[1] });
      else if (field) out.push({ ...word, not, field: field[1].toLowerCase(), literal: field[2] });
      else if (w) out.push({ ...word, not, w: fold(w).replace(/[’`]/g, "'") });
    }
  }
  return out.filter((t) => t.w || t.literal);
}

/** The longest known phrase at words[i]: { used, type, label, ... } or null. */
function readPhrase(words, i, v) {
  for (let n = Math.min(v.longest, words.length - i); n > 0; n--) {
    const phrase = words.slice(i, i + n).join(' ');
    if (n === 1 && FILLER.has(phrase)) return null;
    const holiday = HOLIDAYS.find((h) => h.names.includes(phrase));
    if (holiday) return { used: n, type: 'holiday', label: holiday.label, holiday };
    const event = v.by.event.get(phrase);
    if (event) return { used: n, type: 'event', label: event.name, event };
    const album = v.by.album.get(phrase);
    if (album) return { used: n, type: 'album', label: album.name, album: album.id };
    const country = countryPhrases().find(([p]) => p.length === n && fold(p.join(' ')) === phrase);
    if (country) return { used: n, type: 'country', label: countryName(country[1]), code: country[1], phrase };
    const city = v.by.city.get(phrase);
    if (city) return { used: n, type: 'city', label: city.name, code: city.code, phrase };
    if (v.by.camera.has(phrase) || v.by.make.has(phrase)) {
      return { used: n, type: 'camera', label: (v.by.camera.get(phrase) || v.by.make.get(phrase)).name, phrase };
    }
    // "iphone" or "iphone 15" for "iPhone 15 Pro".
    if (phrase.length > 3 && v.cameras.some((c) => ` ${fold(c.name)} `.includes(` ${phrase} `))) {
      return { used: n, type: 'camera', label: words.slice(i, i + n).map(cap).join(' '), phrase };
    }
    const tag = v.by.tag.get(phrase);
    if (tag) return { used: n, type: 'tag', label: tag.name, tag: tag.name };
  }
  return null;
}

/** A part named outright, as in `tag:beach` or `"exact text"`. */
function readField({ field, literal }) {
  const base = { used: 1, phrase: fold(literal) };
  if (field === 'tag') return { ...base, type: 'tag', label: literal, tag: literal.toLowerCase() };
  if (field === 'camera') return { ...base, type: 'camera', label: literal };
  if (field === 'folder' || field === 'file') return { ...base, type: field, label: literal };
  if (field === 'city') return { ...base, type: 'city', label: literal };
  if (field === 'country') {
    const known = countryPhrases().find(([p, iso]) => fold(p.join(' ')) === base.phrase || iso.toLowerCase() === base.phrase);
    if (known) return { ...base, type: 'country', label: countryName(known[1]), code: known[1] };
  }
  return { ...base, type: 'text', label: literal };
}

/**
 * Read a query. Returns its parts in order; each says what kind it is, how to show
 * it, and what the query would be `without` it.
 */
function parse(q, { db = getDb(), now = new Date() } = {}) {
  const text = String(q || '').slice(0, 500);
  const v = vocabulary(db);
  const tokens = tokenize(text);
  const words = tokens.map((t) => (t.w ? t.w : '\0')); // literals never take part in phrases
  const parts = [];
  let join = null;
  for (let i = 0; i < tokens.length;) {
    if (words[i] === 'or' && parts.length) { join = 'or'; i++; continue; }
    let part = null;
    if (!tokens[i].w) part = readField(tokens[i]);
    else {
      const rest = tokens[i].not ? [words[i]] : words;
      const at = tokens[i].not ? 0 : i;
      const favorite = FAVORITE.has(words[i]) && { used: 1, type: 'favorite', label: 'Favorites' };
      // "Summer camp" and the like may be the name of an event, an album or a tag.
      const named = readPhrase(rest, at, v);
      const season = SEASONS[words[i]] && { used: 1, type: 'season', label: SEASONS[words[i]][0], months: SEASONS[words[i]][1], word: words[i] };
      part = (named && named.used > 1 && named) || readRange(rest, at, now) || readDate(rest, at, now) || favorite ||
        (named && !(season && named.type === 'tag') ? named : season || named);
      if (!part && FILLER.has(words[i])) { i++; continue; }
      if (!part) part = { used: 1, type: 'text', label: text.slice(tokens[i].start, tokens[i].end).replace(/^-/, ''), phrase: words[i] };
    }
    const first = tokens[i];
    const last = tokens[i + part.used - 1];
    parts.push({ ...part, not: !!first.not, or: join === 'or', start: first.start, end: last.end });
    join = null;
    i += part.used;
  }
  for (const p of parts) p.without = remove(text, p);
  return parts;
}

/** The query with one part cut out, along with an "or" that no longer joins anything. */
function remove(text, { start, end }) {
  return `${text.slice(0, start)} ${text.slice(end)}`
    .replace(/\s+/g, ' ').replace(/(^| )or( or)*(?= |$)/gi, (m, a, b, at, all) => (at === 0 || at + m.length === all.length ? '' : ' or'))
    .trim();
}

/* ----------------------------------- SQL ----------------------------------- */

const like = (s) => `%${s.replace(/[\\%_]/g, '\\$&')}%`;
const TAGGED = 'id IN (SELECT pt.photo_id FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE';

/** SQL condition for one part. `bind(value)` registers a parameter and returns its name. */
function condition(p, bind, v) {
  const has = (col, s) => `${col} LIKE ${bind(like(s))} ESCAPE '\\'`;
  const eventsNamed = (s) => v.events.filter((e) => fold(e.name).includes(s))
    .map((e) => `date_taken BETWEEN ${bind(e.start_at)} AND ${bind(e.end_at)}`);
  const anywhere = (s) => [
    has('file_name', s), has('folder_name', s), has('city', s), has('camera_model', s),
    `${TAGGED} t.name LIKE ${bind(like(s))} ESCAPE '\\')`, ...eventsNamed(s),
    // Half-typed countries count too, so that results appear while typing.
    ...v.countries.filter((c) => starts(c.name, s)).map((c) => `country_code = ${bind(c.code)}`),
  ];
  const any = (list) => (list.length > 1 ? `(${list.join(' OR ')})` : list[0]);
  switch (p.type) {
    case 'date': {
      // Compared as text prefixes: '~' sorts after every character a date can hold.
      const all = [];
      if (p.from) all.push(`date_local >= ${bind(p.from)}`);
      if (p.to) all.push(`date_local < ${bind(`${p.to}~`)}`);
      if (p.after) all.push(`date_local > ${bind(`${p.after}~`)}`);
      if (p.before) all.push(`date_local < ${bind(p.before)}`);
      return `(${all.join(' AND ')})`;
    }
    case 'month': return `substr(date_local, 6, 2) = ${bind(pad(p.month))}`;
    case 'monthday': return `substr(date_local, 6, 5) = ${bind(`${pad(p.month)}-${pad(p.day)}`)}`;
    case 'season': {
      const list = p.months.map((m) => bind(pad(m))).join(', ');
      const south = p.months.map((m) => bind(pad(((m + 5) % 12) + 1))).join(', ');
      return any([`substr(date_local, 6, 2) IN (${list}) AND COALESCE(latitude, 1) >= 0`,
        `(latitude < 0 AND substr(date_local, 6, 2) IN (${south}))`]);
    }
    case 'holiday': {
      const { from, to, text } = p.holiday;
      const md = 'substr(date_local, 6, 5)';
      const when = from <= to ? `${md} BETWEEN ${bind(from)} AND ${bind(to)}` : `(${md} >= ${bind(from)} OR ${md} <= ${bind(to)})`;
      return any([when, ...anywhere(text)]);
    }
    case 'favorite': return 'favorite = 1';
    case 'event': return `date_taken BETWEEN ${bind(p.event.start_at)} AND ${bind(p.event.end_at)}`;
    case 'album': return `id IN (SELECT photo_id FROM album_photos WHERE album_id = ${bind(p.album)})`;
    // A folder called "Italy 2019" says where its photos are when they have no location.
    case 'country': return any([`country_code = ${bind(p.code)}`, `(country_code IS NULL AND ${has('folder_name', p.phrase)})`]);
    case 'city': return any([has('city', p.phrase), `(city IS NULL AND ${has('folder_name', p.phrase)})`]);
    case 'camera': return any([has('camera_model', p.phrase), has('camera_make', p.phrase)]);
    case 'tag': return `${TAGGED} t.name = ${bind(p.tag)})`;
    case 'folder': return has('folder_name', p.phrase);
    case 'file': return has('file_name', p.phrase);
    default: return any(anywhere(p.phrase));
  }
}

// A photo has only one of each of these, so two of a kind are alternatives.
const EXCLUSIVE = new Set(['country', 'city', 'camera', 'date', 'month', 'monthday', 'season', 'holiday']);
const DIMENSION = { month: 'date', monthday: 'date' };

/** { where: string[], params } for a query, to be ANDed with other filters. */
function toSql(q, { db = getDb(), prefix = 'q' } = {}) {
  const v = vocabulary(db);
  const params = {};
  const bind = (value) => {
    const name = `${prefix}${Object.keys(params).length}`;
    params[name] = value;
    return `@${name}`;
  };
  const groups = []; // each a list of alternatives
  const byKind = new Map();
  for (const p of parse(q, { db })) {
    let sql = condition(p, bind, v);
    if (p.not) { groups.push([`NOT COALESCE(${sql}, 0)`]); continue; }
    // "Paris, France" is one place, not two alternatives; "April 2024" is already one date.
    const kind = DIMENSION[p.type] || p.type;
    const same = EXCLUSIVE.has(p.type) && !(p.type === 'month' && byKind.has('date') && byKind.get('date').type !== 'month') ? byKind.get(kind) : null;
    sql = `(${sql})`;
    if (p.or && groups.length) groups[groups.length - 1].push(sql);
    else if (same) same.list.push(sql);
    else {
      const list = [sql];
      groups.push(list);
      if (EXCLUSIVE.has(p.type)) byKind.set(kind, { list, type: p.type });
    }
  }
  return { where: groups.map((g) => (g.length > 1 ? `(${g.join(' OR ')})` : g[0])), params };
}

/* ----------------------------------- suggestions ----------------------------------- */

const starts = (name, s) => { const f = fold(name); return f.startsWith(s) ? 2 : f.includes(` ${s}`) ? 1 : 0; };
const quoteIf = (type, name) => (/[^\p{L}\p{N}\s.'-]/u.test(name) || type === 'folder' ? `${type}:"${name.replace(/"/g, '')}"` : name);

/**
 * Completions for the end of what has been typed. Each carries the whole `query` it
 * would produce, so choosing one never loses the words before it.
 */
function suggest(q, { db = getDb(), limit = 8 } = {}) {
  const text = String(q || '').slice(0, 500);
  const v = vocabulary(db);
  const words = text.split(/\s+/).filter(Boolean);
  const open = !/\s$/.test(text) && words.length > 0;
  if (!open) return [];
  const out = new Map();
  const add = (type, name, count, query, rank, extra) => {
    const key = `${type}|${fold(name)}`;
    if (count === 0 || out.has(key)) return; // null: not counted
    out.set(key, { type, label: name, count, query, rank, ...extra });
  };
  // The last three words, then two, then one: "new y" should find New York.
  for (let n = Math.min(3, words.length); n > 0; n--) {
    const typed = words.slice(-n).join(' ');
    const s = fold(typed);
    const before = words.slice(0, -n).join(' ');
    const full = (completion) => (before ? `${before} ${completion}` : completion);
    const from = (type, list, weight, value = (e) => quoteIf(type, e.name)) => {
      for (const e of list) {
        const hit = starts(e.name, s);
        if (hit) add(type, e.name, e.count, full(value(e)), n * 100 + hit * 10 + weight, e.code ? { code: e.code } : e.id ? { id: e.id } : null);
      }
    };
    if (s.length > 1 && 'favorites'.startsWith(s)) add('favorite', 'Favorites', v.favorites, full('favorites'), n * 100 + 28);
    from('event', v.events.map((e) => ({ name: e.name, count: null })), 7);
    from('country', v.countries, 9);
    from('city', v.cities, 8);
    from('album', v.albums, 6);
    from('date', v.years, 5, (e) => e.name);
    for (const h of HOLIDAYS) if (s.length > 1 && h.names[0].startsWith(s)) add('holiday', h.label, null, full(h.names[0]), n * 100 + 26);
    for (const [word, [label]] of Object.entries(SEASONS)) if (s.length > 2 && word.startsWith(s)) add('season', label, null, full(word), n * 100 + 22);
    MONTHS.forEach((name, i) => {
      const m = /^(\p{L}+)(?: (\d{0,4}))?$/u.exec(s);
      if (!m || !name.startsWith(m[1]) || m[1].length < 2) return;
      for (const e of v.months) {
        if (Number(e.name.slice(5)) !== i + 1 || !e.name.startsWith(m[2] || '')) continue;
        add('date', `${cap(name)} ${e.name.slice(0, 4)}`, e.count, full(`${cap(name)} ${e.name.slice(0, 4)}`), n * 100 + 24);
      }
    });
    if (s.length > 1) {
      from('tag', v.tags, 4);
      from('camera', v.cameras, 3);
      from('folder', v.folders, 1);
    }
  }
  // The same word is often a place, a folder and a tag; the place says it best.
  const seen = new Set();
  return [...out.values()].sort((a, b) => b.rank - a.rank || (a.type === 'date' && /^\d{4}$/.test(a.label) && b.type === 'date' ? Number(b.label) - Number(a.label) : b.count - a.count))
    .filter((e) => { const k = fold(e.label); return seen.has(k) ? false : seen.add(k); })
    .slice(0, limit).map(({ rank, ...e }) => e); // eslint-disable-line no-unused-vars
}

/** Get ready for the first search a moment after the library was shown, instead of during it. */
let warming = 0;
function warm() {
  clearTimeout(warming);
  warming = setTimeout(() => { try { vocabulary(); } catch (_) { /* closed meanwhile */ } }, 400);
  warming.unref();
}

/** Kinds of parts that say when, where or which, rather than what a photo shows. */
const FACTS = new Set(['date', 'country', 'city', 'camera', 'favorite', 'season', 'folder', 'file', 'near']);

/**
 * A query as facts to go by and words that describe a picture: "boats on a lake in Italy
 * 2023" is { words: 'boats on a lake', filter: 'Italy 2023' }. Tags, albums and events count as
 * facts when named outright (tag:beach) or by several words; a single word such as "beach" is
 * also something to look for. Without anything to look for, `words` is empty.
 */
function describe(q, { db = getDb() } = {}) {
  const text = String(q || '').slice(0, 500);
  const parts = parse(text, { db });
  const source = (p) => text.slice(p.start, p.end);
  const isFact = (p) => p.not || FACTS.has(p.type) || /^[a-z]+:/i.test(source(p)) || (p.type !== 'text' && /\s/.test(source(p).trim())) || /^"/.test(source(p));
  const facts = parts.filter(isFact);
  if (parts.some((p) => p.or) && facts.length) return { words: '', filter: text, parts }; // either-or is for facts; a picture is described in one phrase
  let rest = text;
  for (const p of [...facts].reverse()) rest = `${rest.slice(0, p.start)} | ${rest.slice(p.end)}`;
  // What joined a fact to the rest says nothing without it: "in", "from", "and".
  const pieces = rest.split('|').map((piece, i) => {
    const w = piece.trim().split(/\s+/).filter(Boolean);
    while (w.length && FILLER.has(fold(w[w.length - 1]))) w.pop();
    while (w.length > 1 && FILLER.has(fold(w[0])) && (i || !/^an?$|^the$/i.test(w[0]))) w.shift();
    return w.join(' ');
  }).filter(Boolean);
  return { words: pieces.join(' ').replace(/[^\p{L}\p{N}\s'-]/gu, ' ').replace(/\s+/g, ' ').trim(), filter: facts.map(source).join(' '), parts };
}

module.exports = { parse, describe, toSql, suggest, vocabulary, warm, HOLIDAYS };
