'use strict';

const { cleanText } = require('./options');

/** Dates, titles and file names shown to the viewer. Pure functions. */

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

/** Calendar date where the photo was taken: {y,m,d}, or null. */
function localDate(row) {
  let text = row.date_local;
  if (!text && row.date_taken) {
    const ms = Date.parse(row.date_taken);
    if (!Number.isFinite(ms)) return null;
    const tz = /^([+-])(\d{2}):?(\d{2})$/.exec(row.tz_offset || '');
    const shift = tz ? (tz[1] === '-' ? -1 : 1) * (Number(tz[2]) * 60 + Number(tz[3])) : 0;
    text = new Date(ms + shift * 60000).toISOString();
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text || '');
  if (!m || m[2] < '01' || m[2] > '12') return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

const num = (d) => d.y * 10000 + d.m * 100 + d.d;
const formatDate = (d) => (d ? `${d.d} ${MONTHS[d.m - 1]} ${d.y}` : '');

function formatRange(dates) {
  const known = dates.filter(Boolean).sort((a, b) => num(a) - num(b));
  if (!known.length) return '';
  const a = known[0];
  const b = known[known.length - 1];
  if (num(a) === num(b)) return formatDate(a);
  if (a.y !== b.y) return `${formatDate(a)} – ${formatDate(b)}`;
  if (a.m !== b.m) return `${a.d} ${MONTHS[a.m - 1]} – ${formatDate(b)}`;
  return `${a.d} – ${formatDate(b)}`;
}

function joinNames(names) {
  if (names.length <= 1) return names[0] || '';
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`;
  return `${names.slice(0, 2).join(', ')} & ${names.length - 2} more`;
}

function defaultTitle(countries, dates) {
  if (countries.length) return joinNames(countries);
  const known = dates.filter(Boolean).sort((a, b) => num(a) - num(b));
  if (!known.length) return 'My photos';
  const a = known[0];
  const b = known[known.length - 1];
  if (a.y !== b.y) return `${a.y} – ${b.y}`;
  return a.m === b.m ? `${MONTHS[a.m - 1]} ${a.y}` : String(a.y);
}

/** Closing card text: { heading: '62 photos', sub: 'about 1,240 km  ·  2 countries' }. */
function closingText(photos, km, countries) {
  const parts = [];
  // Straight-line distance between photos, so say "about".
  if (km >= 1) parts.push(`about ${Math.round(km).toLocaleString('en-US')} km`);
  if (countries > 1) parts.push(`${countries} countries`);
  return { heading: `${photos.toLocaleString('en-US')} ${photos === 1 ? 'photo' : 'photos'}`, sub: parts.join('  ·  ') };
}

/** `Italy-France_2024-05.mp4`: readable, and valid as a Windows file name. */
function videoFileName(title, dates) {
  const known = dates.filter(Boolean).sort((a, b) => num(a) - num(b));
  let base = cleanText(title)
    .replace(/[<>:"/\\|?*&,]+/g, ' ')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim().replace(/\s+/g, '-').replace(/-{2,}/g, '-');
  base = Array.from(base).slice(0, 60).join('').replace(/^[.\-]+|[.\-]+$/g, '');
  if (!base || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base)) base = `Video${base ? '-' + base : ''}`;
  const date = known.length ? `_${known[0].y}-${String(known[0].m).padStart(2, '0')}` : '';
  return `${base}${date}.mp4`;
}

module.exports = { localDate, formatDate, formatRange, joinNames, defaultTitle, closingText, videoFileName };
