// Every campaign on its own in search: when it goes on the air it is announced (the sitemap re-sent to Google Search
// Console, the address sent to IndexNow for Bing and the others), and Google is asked every day whether the page is in
// its index yet (URL Inspection API). The answer is kept on the campaign, so the admin and the campaign's own owner see it.
//   Google: a service account added as a user of the Search Console property. GSC_SA_JSON (its key, set as a secret
//   variable) and GSC_SITE ('sc-domain:giveil.com' or 'https://giveil.com/'). Without them nothing is sent to Google.
//   Google's Indexing API is only for job postings and live videos, so it is not used for campaigns.
const crypto = require('crypto');
const S = v => String(v ?? '').trim();
const TEST = process.env.GSC_TEST || '';   // tests: everything goes to a local stand-in
const at = (h, p) => TEST ? `${TEST}/${h}${p}` : `https://${h}${p}`;
let TOK = null;

function sa() { try { const j = JSON.parse(process.env.GSC_SA_JSON || ''); return j.client_email && j.private_key ? j : null; } catch { return null; } }
const site = () => S(process.env.GSC_SITE);
const googleOn = () => !!(sa() && site());

async function token() {
  if (TOK && TOK.exp > Date.now()) return TOK.v; const k = sa(); if (!k) throw new Error('אין חשבון שירות של Google');
  const now = Math.floor(Date.now() / 1000), b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const un = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iss: k.client_email, scope: 'https://www.googleapis.com/auth/webmasters https://www.googleapis.com/auth/siteverification', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const jwt = un + '.' + crypto.createSign('RSA-SHA256').update(un).sign(k.private_key, 'base64url');
  const r = await fetch(at('oauth2.googleapis.com', '/token'), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }) });
  const j = await r.json().catch(() => ({})); if (!j.access_token) throw new Error('Google לא אישר את חשבון השירות: ' + S(j.error_description || j.error || r.status));
  TOK = { v: j.access_token, exp: Date.now() + Math.max(60, (+j.expires_in || 3600) - 120) * 1000 }; return TOK.v;
}
async function g(method, host, path, body) {
  const r = await fetch(at(host, path), { method, headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = {}; try { j = t ? JSON.parse(t) : {}; } catch { }
  if (!r.ok) { const e = new Error('Google: ' + S((j.error && j.error.message) || r.status).slice(0, 200)); e.status = r.status; throw e; } return j;
}

// the sitemap, read again by Google (at most once an hour: it covers every campaign at once)
let lastSitemap = 0, sitemapDue = false;
async function sitemap(base) { if (!googleOn()) return false;
  if (Date.now() - lastSitemap < 3600e3) { sitemapDue = true; return false; }   // within the hour: it goes when the hour is up
  try { await g('PUT', 'www.googleapis.com', `/webmasters/v3/sites/${encodeURIComponent(site())}/sitemaps/${encodeURIComponent(base + '/sitemap.xml')}`); lastSitemap = Date.now(); sitemapDue = false; return true; }
  catch (e) { sitemapDue = true; throw e; } }
const sitemapWaiting = () => sitemapDue;

// what Google says about one address: in the index or not, and why
const VERD = { PASS: 'indexed', PARTIAL: 'indexed', NEUTRAL: 'not_indexed', FAIL: 'error', VERDICT_UNSPECIFIED: 'unknown' };
async function inspect(url) {
  const j = await g('POST', 'searchconsole.googleapis.com', '/v1/urlInspection/index:inspect', { inspectionUrl: url, siteUrl: site(), languageCode: 'he-IL' });
  const x = (j.inspectionResult || {}).indexStatusResult || {};
  return { state: VERD[x.verdict] || 'unknown', coverage: S(x.coverageState), crawled: S(x.lastCrawlTime), robots: S(x.robotsTxtState), page: S(x.pageFetchState), canonical: S(x.googleCanonical) };
}

// IndexNow (Bing, Yandex, Seznam, Naver): the address itself, at once. The key is a file on our own site.
const nowKey = secret => crypto.createHash('sha256').update('indexnow|' + secret).digest('hex').slice(0, 32);
async function indexnow(base, urls, secret) {
  const host = new URL(base).host; if (!urls.length || /localhost|127\.0\.0\.1/.test(host) && !TEST) return false;
  const r = await fetch(at('api.indexnow.org', '/indexnow'), { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify({ host, key: nowKey(secret), keyLocation: `${base}/${nowKey(secret)}.txt`, urlList: urls.slice(0, 1000) }) });
  return r.status >= 200 && r.status < 300;
}

// the service account made an owner of the site by itself (Site Verification API, a file on the site), so no person has
// to add it in Search Console: Google gives a file name, the site serves it, Google checks it
async function claim(base, put) {
  const site = { type: 'SITE', identifier: base.replace(/\/?$/, '/') };
  const t = await g('POST', 'www.googleapis.com', '/siteVerification/v1/token', { site, verificationMethod: 'FILE' });
  const name = S(t.token); if (!/^google[\w-]+\.html$/.test(name)) throw new Error('Google לא נתן קובץ אימות');
  put(name, 'google-site-verification: ' + name);
  const r = await g('POST', 'www.googleapis.com', '/siteVerification/v1/webResource?verificationMethod=FILE', { site });
  // an owner still has to add the property to its own Search Console list before the API answers for it
  await g('PUT', 'www.googleapis.com', `/webmasters/v3/sites/${encodeURIComponent(S(process.env.GSC_SITE) || site.identifier)}`);
  return { ok: true, id: r.id, owners: r.owners || [] };
}
module.exports = { claim, googleOn, sitemap, sitemapWaiting, inspect, indexnow, nowKey, _reset: () => { TOK = null; lastSitemap = 0; sitemapDue = false; } };
