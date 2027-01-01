'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');

/**
 * Offline reverse geocoding: coordinate -> ISO country code, and coordinate ->
 * IANA time zone (plan/architecture.md Section 6.2). No network calls.
 *
 * Dataset (data/countries.json, built by scripts/build-countries.js):
 *   { generated, version, countries: [ { iso, name, bbox, polys: [ring, ...], approximate? } ] }
 *   ring = [ [lon,lat], ... ], outer rings only, so a country's ring also covers
 *   any enclave inside it. An iso can appear in several entries.
 *
 * Lookup:
 *   1. Of all rings containing the point, the smallest wins (Lesotho over South
 *      Africa, the Vatican over Italy).
 *   2. Otherwise the nearest border within FALLBACK_KM: harbours, beaches and
 *      bridges fall just outside the simplified coastline. When two countries are
 *      about equally near and neither is close, the answer is null, not a guess.
 */

const ALGORITHM_VERSION = 2;
const FALLBACK_KM = 25;
const SURE_KM = 3;          // this close to one border, don't demand a clear winner
const CLEAR_WINNER = 1.25;  // otherwise the runner-up must be this much farther away
const KM_PER_DEG = 111.2;
const CHUNK = 32;           // segments per bounding box inside a ring

let dataset = null;
let rings = null;     // [{ iso, area, pts: Float64Array [lon,lat,...], n, bbox, chunks }]
let isoToName = null;
const cells = new Map(); // 1-degree cell -> rings near it, smallest first (filled on demand)

function load() {
  if (dataset !== null) return dataset;
  const file = path.join(config.paths.dataDir, 'countries.json');
  try {
    dataset = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    dataset = { countries: [] };
  }
  isoToName = new Map();
  rings = [];
  for (const c of dataset.countries) {
    // First entry wins: 'Cyprus' must not be overwritten by 'Northern Cyprus'.
    if (c.iso && c.name && !isoToName.has(c.iso)) isoToName.set(c.iso, c.name);
    for (const r of c.polys) rings.push(prepareRing(c.iso, r));
  }
  rings.sort((a, b) => a.area - b.area);
  // The prepared rings replace the parsed arrays; don't keep both in memory.
  dataset = { generated: dataset.generated, version: dataset.version, count: dataset.countries.length };
  return dataset;
}

/** Flatten a ring and box every CHUNK segments, so a lookup skips most of them. */
function prepareRing(iso, ring) {
  const n = ring.length;
  const pts = new Float64Array(n * 2);
  const nChunks = Math.ceil((n - 1) / CHUNK);
  const chunks = new Float64Array(nChunks * 4); // minLon, minLat, maxLon, maxLat
  const bbox = [Infinity, Infinity, -Infinity, -Infinity];
  let twiceArea = 0;
  for (let i = 0; i < n; i++) {
    pts[2 * i] = ring[i][0];
    pts[2 * i + 1] = ring[i][1];
  }
  for (let k = 0; k < nChunks; k++) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const end = Math.min(n - 1, (k + 1) * CHUNK);
    for (let i = k * CHUNK; i <= end; i++) {
      const x = pts[2 * i], y = pts[2 * i + 1];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (i < end) twiceArea += x * pts[2 * i + 3] - pts[2 * i + 2] * y;
    }
    chunks.set([x0, y0, x1, y1], k * 4);
    bbox[0] = Math.min(bbox[0], x0); bbox[1] = Math.min(bbox[1], y0);
    bbox[2] = Math.max(bbox[2], x1); bbox[3] = Math.max(bbox[3], y1);
  }
  const midLat = ((bbox[1] + bbox[3]) / 2) * (Math.PI / 180);
  return { iso, pts, n, bbox, chunks, area: Math.abs(twiceArea) * Math.cos(midLat) };
}

/** Even-odd ray casting; only chunks the eastward ray can cross are read. */
function ringContains(r, lon, lat) {
  const b = r.bbox;
  if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) return false;
  const { pts, chunks, n } = r;
  let inside = false;
  for (let k = 0, c = 0; c < chunks.length; k++, c += 4) {
    if (lat < chunks[c + 1] || lat > chunks[c + 3] || lon > chunks[c + 2]) continue;
    const end = Math.min(n - 1, (k + 1) * CHUNK);
    for (let i = k * CHUNK; i < end; i++) {
      const xi = pts[2 * i], yi = pts[2 * i + 1], xj = pts[2 * i + 2], yj = pts[2 * i + 3];
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** Distance in km from the point to the ring, or Infinity when beyond `maxKm`. */
function ringDistance(r, lon, lat, maxKm) {
  const kx = KM_PER_DEG * Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  const near = (x0, y0, x1, y1, lim) => {
    const dx = Math.max(x0 - lon, 0, lon - x1) * kx;
    const dy = Math.max(y0 - lat, 0, lat - y1) * KM_PER_DEG;
    return dx * dx + dy * dy <= lim;
  };
  let best = maxKm * maxKm;
  let found = false;
  const b = r.bbox;
  if (!near(b[0], b[1], b[2], b[3], best)) return Infinity;
  const { pts, chunks, n } = r;
  for (let k = 0, c = 0; c < chunks.length; k++, c += 4) {
    if (!near(chunks[c], chunks[c + 1], chunks[c + 2], chunks[c + 3], best)) continue;
    const end = Math.min(n - 1, (k + 1) * CHUNK);
    for (let i = k * CHUNK; i < end; i++) {
      // Local flat projection centred on the point; accurate at this range.
      const ax = (pts[2 * i] - lon) * kx, ay = (pts[2 * i + 1] - lat) * KM_PER_DEG;
      const dx = (pts[2 * i + 2] - lon) * kx - ax, dy = (pts[2 * i + 3] - lat) * KM_PER_DEG - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      const px = ax + t * dx, py = ay + t * dy;
      const d2 = px * px + py * py;
      if (d2 <= best) { best = d2; found = true; }
    }
  }
  return found ? Math.sqrt(best) : Infinity;
}

/**
 * Rings whose bounding box comes within fallback range of the point's 1-degree
 * cell. Bounds a lookup to local rings instead of the whole world's.
 */
function ringsNear(lat, lon) {
  const y = Math.floor(lat), x = Math.floor(lon);
  const key = (y + 90) * 361 + (x + 180);
  let list = cells.get(key);
  if (!list) {
    const padLat = (FALLBACK_KM * CLEAR_WINNER) / KM_PER_DEG;
    const edge = Math.min(89, Math.max(Math.abs(y), Math.abs(y + 1)));
    const padLon = padLat / Math.cos((edge * Math.PI) / 180);
    list = rings.filter(({ bbox: b }) => y + 1 + padLat >= b[1] && y - padLat <= b[3] &&
      [0, 360, -360].some((o) => x + 1 + padLon + o >= b[0] && x - padLon + o <= b[2]));
    cells.set(key, list);
  }
  return list;
}

function nearestCountry(lat, lon, candidates) {
  // A point beside the antimeridian also has neighbours on the other side of it.
  const lons = [lon];
  if (lon > 178) lons.push(lon - 360);
  else if (lon < -178) lons.push(lon + 360);

  const byIso = new Map();
  for (const r of candidates) {
    for (const x of lons) {
      const d = ringDistance(r, x, lat, Math.min(FALLBACK_KM * CLEAR_WINNER, byIso.get(r.iso) ?? Infinity));
      if (d < (byIso.get(r.iso) ?? Infinity)) byIso.set(r.iso, d);
    }
  }
  let best = null, d1 = Infinity, d2 = Infinity;
  for (const [iso, d] of byIso) {
    if (d < d1) { d2 = d1; d1 = d; best = iso; } else if (d < d2) d2 = d;
  }
  if (d1 > FALLBACK_KM) return null;
  if (d1 > SURE_KM && d2 < d1 * CLEAR_WINNER) return null;
  return best;
}

/** True for a usable GPS fix: finite, in range, and not the 0,0 "no fix" value. */
function isValidCoord(latitude, longitude) {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return false;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return false;
  return !(Math.abs(latitude) < 1e-6 && Math.abs(longitude) < 1e-6);
}

/** ISO 2-letter country code for a coordinate, or null if unknown or open sea. */
function countryForCoord(latitude, longitude) {
  if (!isValidCoord(latitude, longitude)) return null;
  load();
  const candidates = ringsNear(latitude, longitude);
  for (const r of candidates) if (ringContains(r, longitude, latitude)) return r.iso; // smallest first
  return nearestCountry(latitude, longitude, candidates);
}

/* ------------------------------- time zones ------------------------------- */

// Countries on a single civil time today. Values are IANA zones, so DST and
// historical changes come from the ICU data in Intl.
const ONE_ZONE = {};
for (const line of `
AD Europe/Andorra;AE Asia/Dubai;AF Asia/Kabul;AG America/Antigua;AI America/Anguilla;AL Europe/Tirane
AM Asia/Yerevan;AO Africa/Luanda;AR America/Argentina/Buenos_Aires;AS Pacific/Pago_Pago;AT Europe/Vienna
AW America/Aruba;AX Europe/Mariehamn;AZ Asia/Baku;BA Europe/Sarajevo;BB America/Barbados;BD Asia/Dhaka
BE Europe/Brussels;BF Africa/Ouagadougou;BG Europe/Sofia;BH Asia/Bahrain;BI Africa/Bujumbura
BJ Africa/Porto-Novo;BL America/St_Barthelemy;BM Atlantic/Bermuda;BN Asia/Brunei;BO America/La_Paz
BS America/Nassau;BT Asia/Thimphu;BW Africa/Gaborone;BY Europe/Minsk;BZ America/Belize;CC Indian/Cocos
CF Africa/Bangui;CG Africa/Brazzaville;CH Europe/Zurich;CI Africa/Abidjan;CK Pacific/Rarotonga
CM Africa/Douala;CN Asia/Shanghai;CO America/Bogota;CR America/Costa_Rica;CU America/Havana
CV Atlantic/Cape_Verde;CW America/Curacao;CX Indian/Christmas;CY Asia/Nicosia;CZ Europe/Prague
DE Europe/Berlin;DJ Africa/Djibouti;DK Europe/Copenhagen;DM America/Dominica;DO America/Santo_Domingo
DZ Africa/Algiers;EE Europe/Tallinn;EG Africa/Cairo;EH Africa/El_Aaiun;ER Africa/Asmara
ET Africa/Addis_Ababa;FI Europe/Helsinki;FJ Pacific/Fiji;FK Atlantic/Stanley;FO Atlantic/Faroe
GA Africa/Libreville;GB Europe/London;GD America/Grenada;GE Asia/Tbilisi;GG Europe/Guernsey
GH Africa/Accra;GI Europe/Gibraltar;GM Africa/Banjul;GN Africa/Conakry;GQ Africa/Malabo;GR Europe/Athens
GS Atlantic/South_Georgia;GT America/Guatemala;GU Pacific/Guam;GW Africa/Bissau;GY America/Guyana
HK Asia/Hong_Kong;HN America/Tegucigalpa;HR Europe/Zagreb;HT America/Port-au-Prince;HU Europe/Budapest
IE Europe/Dublin;IL Asia/Jerusalem;IM Europe/Isle_of_Man;IN Asia/Kolkata;IO Indian/Chagos;IQ Asia/Baghdad
IR Asia/Tehran;IS Atlantic/Reykjavik;IT Europe/Rome;JE Europe/Jersey;JM America/Jamaica;JO Asia/Amman
JP Asia/Tokyo;KE Africa/Nairobi;KG Asia/Bishkek;KH Asia/Phnom_Penh;KM Indian/Comoro;KN America/St_Kitts
KP Asia/Pyongyang;KR Asia/Seoul;KW Asia/Kuwait;KY America/Cayman;LA Asia/Vientiane;LB Asia/Beirut
LC America/St_Lucia;LI Europe/Vaduz;LK Asia/Colombo;LR Africa/Monrovia;LS Africa/Maseru;LT Europe/Vilnius
LU Europe/Luxembourg;LV Europe/Riga;LY Africa/Tripoli;MA Africa/Casablanca;MC Europe/Monaco
MD Europe/Chisinau;ME Europe/Podgorica;MF America/Marigot;MG Indian/Antananarivo;MH Pacific/Majuro
MK Europe/Skopje;ML Africa/Bamako;MM Asia/Yangon;MO Asia/Macau;MP Pacific/Saipan;MR Africa/Nouakchott
MS America/Montserrat;MT Europe/Malta;MU Indian/Mauritius;MV Indian/Maldives;MW Africa/Blantyre
MY Asia/Kuala_Lumpur;MZ Africa/Maputo;NA Africa/Windhoek;NC Pacific/Noumea;NE Africa/Niamey
NF Pacific/Norfolk;NG Africa/Lagos;NI America/Managua;NO Europe/Oslo;NP Asia/Kathmandu;NR Pacific/Nauru
NU Pacific/Niue;OM Asia/Muscat;PA America/Panama;PE America/Lima;PH Asia/Manila;PK Asia/Karachi
PL Europe/Warsaw;PM America/Miquelon;PN Pacific/Pitcairn;PR America/Puerto_Rico;PS Asia/Hebron
PW Pacific/Palau;PY America/Asuncion;QA Asia/Qatar;RO Europe/Bucharest;RS Europe/Belgrade;RW Africa/Kigali
SA Asia/Riyadh;SB Pacific/Guadalcanal;SC Indian/Mahe;SD Africa/Khartoum;SE Europe/Stockholm
SG Asia/Singapore;SH Atlantic/St_Helena;SI Europe/Ljubljana;SK Europe/Bratislava;SL Africa/Freetown
SM Europe/San_Marino;SN Africa/Dakar;SO Africa/Mogadishu;SR America/Paramaribo;SS Africa/Juba
ST Africa/Sao_Tome;SV America/El_Salvador;SX America/Lower_Princes;SY Asia/Damascus;SZ Africa/Mbabane
TC America/Grand_Turk;TD Africa/Ndjamena;TG Africa/Lome;TH Asia/Bangkok;TJ Asia/Dushanbe;TL Asia/Dili
TM Asia/Ashgabat;TN Africa/Tunis;TO Pacific/Tongatapu;TR Europe/Istanbul;TT America/Port_of_Spain
TV Pacific/Funafuti;TW Asia/Taipei;TZ Africa/Dar_es_Salaam;UG Africa/Kampala;UY America/Montevideo
UZ Asia/Tashkent;VA Europe/Vatican;VC America/St_Vincent;VE America/Caracas;VG America/Tortola
VI America/St_Thomas;VN Asia/Ho_Chi_Minh;VU Pacific/Efate;WF Pacific/Wallis;WS Pacific/Apia
XK Europe/Belgrade;YE Asia/Aden;ZA Africa/Johannesburg;ZM Africa/Lusaka;ZW Africa/Harare
UA Europe/Kiev`.trim().split(/[;\n]/)) {
  const [iso, zone] = line.split(' ');
  ONE_ZONE[iso] = zone;
}

// Countries on several times. `sure` is set only where open sea separates the
// zones; everything drawn across land is a rough guess from the coordinate.
const sure = (zone) => ({ zone, certain: true });
const guess = (zone) => ({ zone, certain: false });
const byLon = (lon, table, last) => guess((table.find(([max]) => lon < max) || [0, last])[1]);

const MANY_ZONES = {
  ES: (lat, lon) => sure(lon < -12 ? 'Atlantic/Canary' : 'Europe/Madrid'),
  PT: (lat, lon) => sure(lon < -22 ? 'Atlantic/Azores' : lon < -12 ? 'Atlantic/Madeira' : 'Europe/Lisbon'),
  // The dataset files France's overseas departments under FR.
  FR: (lat, lon) => sure(
    lon < -57 ? 'America/Martinique' : lon < -45 ? 'America/Cayenne'
      : lat < -17 ? 'Indian/Reunion' : lat < 0 ? 'Indian/Mayotte' : 'Europe/Paris'),
  NL: (lat, lon) => sure(lon < -50 ? 'America/Curacao' : 'Europe/Amsterdam'),
  EC: (lat, lon) => sure(lon < -85 ? 'Pacific/Galapagos' : 'America/Guayaquil'),
  NZ: (lat, lon) => sure(lon < 0 ? 'Pacific/Chatham' : 'Pacific/Auckland'),
  KI: (lat, lon) => sure(lon > 0 ? 'Pacific/Tarawa' : lon < -166 ? 'Pacific/Enderbury' : 'Pacific/Kiritimati'),
  FM: (lat, lon) => sure(lon < 155 ? 'Pacific/Chuuk' : 'Pacific/Pohnpei'),
  CL: (lat, lon) => (lon < -100 ? sure('Pacific/Easter') : guess(lat < -49 ? 'America/Punta_Arenas' : 'America/Santiago')),
  PF: (lat, lon) => guess(lat > -11 ? 'Pacific/Marquesas' : lon > -136 ? 'Pacific/Gambier' : 'Pacific/Tahiti'),
  PG: (lat, lon) => guess(lon > 154.4 ? 'Pacific/Bougainville' : 'Pacific/Port_Moresby'),
  US: (lat, lon) => {
    if (lat < 24 && lon < -150) return sure('Pacific/Honolulu');
    if (lon > 0 || lon < -169.5) return guess('America/Adak');
    if (lat > 50) return guess('America/Anchorage');
    if (lat > 31.3 && lat < 37 && lon > -114.8 && lon < -109.05) return guess('America/Phoenix');
    return byLon(lon, [[-114.5, 'America/Los_Angeles'], [-102, 'America/Denver'], [-85.5, 'America/Chicago']], 'America/New_York');
  },
  CA: (lat, lon) => {
    if (lon > -59.4 && lat < 52) return guess('America/St_Johns');
    return byLon(lon, [
      [lat < 53 ? -115 : -120, 'America/Vancouver'], [-110, 'America/Edmonton'], [-101.6, 'America/Regina'],
      [-90, 'America/Winnipeg'], [-68, 'America/Toronto'],
    ], 'America/Halifax');
  },
  MX: (lat, lon) => (lat > 28 && lon < -112.8
    ? guess('America/Tijuana')
    : byLon(lon, [[-109, 'America/Hermosillo'], [-104.5, 'America/Mazatlan'], [-89.2, 'America/Mexico_City']], 'America/Cancun')),
  BR: (lat, lon) => (lon > -34 ? sure('America/Noronha')
    : byLon(lon, [[-69.5, 'America/Rio_Branco'], [-58, 'America/Manaus'], [lat < -8 ? -53 : -56, 'America/Cuiaba']], 'America/Sao_Paulo')),
  RU: (lat, lon) => (lon < 0 ? guess('Asia/Kamchatka') : byLon(lon, [
    [23, 'Europe/Kaliningrad'], [48, 'Europe/Moscow'], [54, 'Europe/Samara'], [71, 'Asia/Yekaterinburg'],
    [76, 'Asia/Omsk'], [96, 'Asia/Krasnoyarsk'], [116, 'Asia/Irkutsk'], [131, 'Asia/Yakutsk'],
    [145, 'Asia/Vladivostok'], [157, 'Asia/Magadan'],
  ], 'Asia/Kamchatka')),
  AU: (lat, lon) => {
    if (lon > 158) return lat < -50 ? guess('Australia/Hobart') : sure('Australia/Lord_Howe');
    if (lon < 129) return guess('Australia/Perth');
    if (lat > -26 && lon < 138) return guess('Australia/Darwin');
    if (lat < -26 && lon < 141) return guess('Australia/Adelaide');
    return guess(lat > -28.5 ? 'Australia/Brisbane' : 'Australia/Sydney');
  },
  ID: (lat, lon) => byLon(lon, [[lat < -5 ? 114.45 : 115, 'Asia/Jakarta'], [125.5, 'Asia/Makassar']], 'Asia/Jayapura'),
  MN: (lat, lon) => byLon(lon, [[93, 'Asia/Hovd']], 'Asia/Ulaanbaatar'),
  KZ: (lat, lon) => byLon(lon, [[60, 'Asia/Aqtobe']], 'Asia/Almaty'),
  CD: (lat, lon) => byLon(lon, [[22, 'Africa/Kinshasa']], 'Africa/Lubumbashi'),
  GL: (lat, lon) => (lon < -65 ? guess('America/Thule') : guess('America/Nuuk')),
};

/**
 * IANA zone for a coordinate in a known country: { zone, certain } or null.
 * `certain` is false when the country has several zones and the choice between
 * them is only an estimate.
 */
function zoneForCoord(latitude, longitude, iso) {
  if (!iso) return null;
  if (ONE_ZONE[iso]) return sure(ONE_ZONE[iso]);
  return MANY_ZONES[iso] ? MANY_ZONES[iso](latitude, longitude) : null;
}

/* ---------------------------- names and upgrades -------------------------- */

// Short, everyday forms for names the dataset stores in long form.
const SHORT_NAMES = {
  US: 'United States', RU: 'Russia', KR: 'South Korea', KP: 'North Korea',
  IR: 'Iran', VN: 'Vietnam', LA: 'Laos', SY: 'Syria', BO: 'Bolivia',
  VE: 'Venezuela', TZ: 'Tanzania', MD: 'Moldova', CD: 'DR Congo',
  CG: 'Congo', RS: 'Serbia', HK: 'Hong Kong', BS: 'Bahamas', FM: 'Micronesia',
  ST: 'São Tomé and Príncipe', AX: 'Åland', VI: 'US Virgin Islands',
};

/** Country name for an ISO code ('FR' -> 'France'); the code itself if unknown. */
function countryName(iso) {
  if (!iso) return null;
  if (SHORT_NAMES[iso]) return SHORT_NAMES[iso];
  load();
  return isoToName.get(iso) || iso;
}

/** ISO code -> name for every country in the dataset. */
function allCountryNames() {
  load();
  return new Map([...isoToName.keys()].map((iso) => [iso, countryName(iso)]));
}

function isLoaded() {
  return load().count > 0 || rings.length > 0;
}

/** Changes whenever the dataset or the lookup would give different answers. */
function geocodeVersion() {
  const ds = load();
  return `${ds.generated || 'none'}/d${ds.version || 1}/a${ALGORITHM_VERSION}`;
}

const META_KEY = 'geocode_version';

/**
 * Bring an existing catalog up to the current dataset: recompute every country
 * and drop 0,0 / out-of-range coordinates. Skips the work when the catalog's
 * `meta` row already carries this version, unless `force`. Rebuild the rollups
 * afterwards when anything changed.
 * @returns {{version, skipped, checked, changed, cleared}}
 */
function regeocodeAll(db, { force = false } = {}) {
  const version = geocodeVersion();
  const result = { version, skipped: false, checked: 0, changed: 0, cleared: 0 };
  if (!isLoaded()) return { ...result, skipped: true }; // never wipe countries for a missing file
  const hasMeta = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (hasMeta && !force) {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(META_KEY);
    if (row && row.value === version) return { ...result, skipped: true };
  }
  // Places the user gave keep their country, even for a town on the border.
  const placed = db.pragma('table_info(photos)').some((c) => c.name === 'placed') ? ' AND placed = 0' : '';
  db.transaction(() => {
    const rows = db.prepare(
      `SELECT id, latitude, longitude, country_code FROM photos WHERE (latitude IS NOT NULL OR longitude IS NOT NULL)${placed}`
    ).all();
    const setCountry = db.prepare('UPDATE photos SET country_code = ? WHERE id = ?');
    const clear = db.prepare('UPDATE photos SET latitude = NULL, longitude = NULL, country_code = NULL WHERE id = ?');
    for (const r of rows) {
      result.checked++;
      if (!isValidCoord(r.latitude, r.longitude)) { clear.run(r.id); result.cleared++; continue; }
      const iso = countryForCoord(r.latitude, r.longitude);
      if (iso !== r.country_code) { setCountry.run(iso, r.id); result.changed++; }
    }
    if (hasMeta) {
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(META_KEY, version);
    }
  })();
  return result;
}

module.exports = {
  countryForCoord, countryName, allCountryNames, isLoaded, isValidCoord, zoneForCoord,
  geocodeVersion, regeocodeAll, ONE_ZONE, MANY_ZONES,
};
