// Daily ceilings for paid AI calls (campaign builder, translation): one per person and one for the whole site.
// Counted in memory per calendar day (Israel time); a restart starts the day's count again. Tunable through env vars.
const N = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };
const LIMITS = {
  site: () => N(process.env.AI_SITE_CALLS_PER_DAY, 300),
  build: () => N(process.env.AI_BUILD_PER_USER_PER_DAY, 40),
  translate: () => N(process.env.AI_TRANSLATE_PER_USER_PER_DAY, 15),
};
let day = '', counts = new Map();
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
const roll = () => { const d = today(); if (d !== day) { day = d; counts = new Map(); } };

/** Counts one call for `who` under `kind`, or returns why it may not run: 'user' (this person's daily cap) or 'site'. */
function take(kind, who) {
  roll();
  const site = counts.get('site') || 0;
  if (site >= LIMITS.site()) return 'site';
  const k = kind + ':' + (who || '-');
  const mine = counts.get(k) || 0;
  if (mine >= LIMITS[kind]()) return 'user';
  counts.set('site', site + 1); counts.set(k, mine + 1);
  return null;
}
/** The call failed before reaching the model (or the model refused): it did not cost anything, give it back. */
function refund(kind, who) {
  roll();
  const k = kind + ':' + (who || '-');
  if (counts.get(k) > 0) counts.set(k, counts.get(k) - 1);
  if (counts.get('site') > 0) counts.set('site', counts.get('site') - 1);
}
const message = scope => scope === 'user' ? 'הגעתם למכסה היומית של ה-AI. אפשר להמשיך מחר.' : 'ה-AI עמוס היום. נסו שוב מחר.';
const usage = () => { roll(); return { day, site: counts.get('site') || 0, siteLimit: LIMITS.site() }; };
module.exports = { take, refund, message, usage };
