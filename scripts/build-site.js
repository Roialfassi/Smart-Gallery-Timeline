'use strict';

/*
 * Makes the website ready for GitHub Pages: copies site/ and fills in the newest release, so
 * that nobody has to change the download link by hand. Used by .github/workflows/pages.yml.
 *
 *   node scripts/build-site.js <folder to write to>
 *
 * The newest finished version is offered; while there is none, the newest test version. If GitHub
 * can't be asked, the page keeps the release that is written in site/index.html.
 */

const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, '..', 'site');
const REPO = process.env.GITHUB_REPOSITORY || 'Roialfassi/Smart-Gallery-Timeline';

/** What the page says about the release to offer, or null when none has an installer. */
function offer(releases) {
  const ready = releases.filter((r) => !r.draft).map((r) => ({ r, file: r.assets.find((a) => a.name.endsWith('.exe') && a.state !== 'starter') })).filter((x) => x.file)
    .sort((a, b) => (a.r.published_at < b.r.published_at ? 1 : -1));
  const best = ready.find((x) => !x.r.prerelease) || ready[0];
  if (!best) return null;
  const { r, file } = best;
  const sha = /^sha256:([0-9a-f]{64})$/.exec(file.digest || '');
  return {
    url: file.browser_download_url, file: file.name, version: r.tag_name.replace(/^v/, ''), test: r.prerelease, sha: sha ? sha[1] : null,
    size: `${Math.round(file.size / 1048576)} MB`,
    date: new Date(r.published_at).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }),
  };
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Put a release into the page: links by data-release="download", words by data-release="version" and so on. */
function fill(html, o) {
  let out = html.replace(/(<a [^>]*data-release="download"[^>]*href=")[^"]*"/g, (_, start) => `${start}${esc(o.url)}"`);
  for (const key of ['version', 'size', 'date', 'file']) out = out.replace(new RegExp(`(data-release="${key}">)[^<]*`, 'g'), (_, start) => start + esc(o[key]));
  if (!o.test) out = out.replace(/<span data-release="kind">[^<]*<\/span>/g, '');
  // No checksum is better than the one of another file.
  return o.sha ? out.replace(/(data-release="sha">)[^<]*/g, (_, start) => start + o.sha) : out.replace(/<details data-release="check">[\s\S]*?<\/details>\s*/, '');
}

async function main(to) {
  fs.cpSync(SITE, to, { recursive: true });
  let releases;
  try {
    const headers = { accept: 'application/vnd.github+json', 'user-agent': 'build-site', ...(process.env.GITHUB_TOKEN && { authorization: `Bearer ${process.env.GITHUB_TOKEN}` }) };
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=30`, { headers, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
    releases = await r.json();
  } catch (e) {
    console.log(`::warning::The release in site/index.html is used, because GitHub could not be asked: ${e.message}`);
    return;
  }
  const o = offer(releases);
  if (!o) { console.log('::warning::No release has an installer. The release in site/index.html is used.'); return; }
  const file = path.join(to, 'index.html');
  fs.writeFileSync(file, fill(fs.readFileSync(file, 'utf8'), o));
  console.log(`The site offers ${o.version}: ${o.url}`);
}

module.exports = { offer, fill };
if (require.main === module) {
  const to = process.argv[2];
  if (!to) { console.error('Usage: node scripts/build-site.js <folder to write to>'); process.exit(1); }
  main(path.resolve(to)).catch((e) => { console.error(e); process.exit(1); });
}
