// PayPal monthly gifts through the Subscriptions API v1 (read from developer.paypal.com, schema.json, Dec 2026).
//   One product per PayPal account ("GiveIL donations"), one infinite monthly plan per currency (a plan holds one
//   currency only), and each donation is a subscription that overrides the plan's price and number of months.
//   The donor approves on PayPal (links rel=approve) and comes back to /pay/paypal/sub/<token>.
//   Managing: GET subscription, suspend / activate / cancel (each with a reason). A new monthly sum needs the
//   donor's own approval at PayPal (revise), so it is not offered from here.
const crypto = require('crypto');
const { req } = require('./gateways');
const S = v => String(v ?? '').trim();
const host = cfg => (String(cfg.sandbox) === 'true' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com');
const h8 = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const dmy = v => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(S(v)); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
const TOK = new Map(), PLAN = new Map();

async function token(cfg) {
  const k = host(cfg) + '|' + S(cfg.clientId), t = TOK.get(k); if (t && t.exp > Date.now()) return t.v;
  const r = await req(host(cfg) + '/v1/oauth2/token', { headers: { Authorization: 'Basic ' + Buffer.from(S(cfg.clientId) + ':' + S(cfg.secret)).toString('base64'), Accept: 'application/json' }, form: { grant_type: 'client_credentials' } });
  if (!r.json || !r.json.access_token) throw new Error('PayPal: החיבור נדחה – בדקו את ה-Client ID וה-Secret (ואם זה חשבון Sandbox)');
  TOK.set(k, { v: r.json.access_token, exp: Date.now() + Math.max(60, (+r.json.expires_in || 600) - 120) * 1000 }); return r.json.access_token;
}
async function call(cfg, method, path, body, headers = {}) {
  const r = await req(host(cfg) + path, { method, headers: { Authorization: 'Bearer ' + await token(cfg), Accept: 'application/json', ...headers }, ...(body !== undefined ? { body } : {}) });
  if (r.status >= 400) { const j = r.json || {}, d = (j.details || [])[0] || {};
    const e = new Error('PayPal: ' + S(d.description || d.issue || j.message || j.error_description || 'HTTP ' + r.status).slice(0, 200)); e.status = r.status; e.code = j.name || d.issue; throw e; }
  return r.json || {};
}

// the product and the currency's plan, found again after a restart (by name) rather than made twice
async function planFor(cfg, cur) {
  const k = host(cfg) + '|' + S(cfg.clientId) + '|' + cur; if (PLAN.has(k)) return PLAN.get(k);
  const PROD = 'GiveIL donations', NAME = 'GiveIL monthly ' + cur;
  let prod = null;
  for (let page = 1; page <= 10 && !prod; page++) { const l = await call(cfg, 'GET', `/v1/catalogs/products?page_size=20&page=${page}`); prod = (l.products || []).find(p => p.name === PROD) || null; if ((l.products || []).length < 20) break; }
  if (!prod) prod = await call(cfg, 'POST', '/v1/catalogs/products', { name: PROD, type: 'SERVICE', description: 'Donations through GiveIL' }, { 'PayPal-Request-Id': 'gx-prod-' + h8(cfg.clientId) });
  let plan = null;
  for (let page = 1; page <= 10 && !plan; page++) { const l = await call(cfg, 'GET', `/v1/billing/plans?product_id=${encodeURIComponent(prod.id)}&page_size=20&page=${page}`); plan = (l.plans || []).find(p => p.name === NAME && p.status === 'ACTIVE') || null; if ((l.plans || []).length < 20) break; }
  if (!plan) plan = await call(cfg, 'POST', '/v1/billing/plans', { product_id: prod.id, name: NAME, status: 'ACTIVE', description: 'Monthly donation (' + cur + ')',
    billing_cycles: [{ frequency: { interval_unit: 'MONTH', interval_count: 1 }, tenure_type: 'REGULAR', sequence: 1, total_cycles: 0, pricing_scheme: { fixed_price: { value: '1', currency_code: cur } } }],
    payment_preferences: { auto_bill_outstanding: true, setup_fee_failure_action: 'CANCEL', payment_failure_threshold: 3 } }, { 'PayPal-Request-Id': 'gx-plan-' + cur + '-' + h8(cfg.clientId + prod.id) });
  PLAN.set(k, plan.id); return plan.id;
}

// a monthly gift: `per` every month for `months` months; the donor is sent to PayPal to approve it
async function subscribe({ cfg, donation: d, campaign: c, base, per, months, org }) {
  const cur = S(d.currency) || 'ILS', plan_id = await planFor(cfg, cur), nm = S(d.name).split(/\s+/);
  const x = await call(cfg, 'POST', '/v1/billing/subscriptions', { plan_id, custom_id: 'gx-d-' + d.id,
    plan: { billing_cycles: [{ sequence: 1, total_cycles: Math.min(999, Math.max(1, months)), pricing_scheme: { fixed_price: { value: (Math.round(per * 100) / 100).toFixed(2), currency_code: cur } } }] },
    subscriber: { ...(S(d.name) ? { name: { given_name: nm[0].slice(0, 140), ...(nm.length > 1 ? { surname: nm.slice(1).join(' ').slice(0, 140) } : {}) } } : {}), ...(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(S(d.email)) ? { email_address: S(d.email) } : {}) },
    application_context: { brand_name: S(org || c.title).slice(0, 127) || 'GiveIL', locale: c.lang === 'en' ? 'en-US' : 'he-IL', shipping_preference: 'NO_SHIPPING', user_action: 'SUBSCRIBE_NOW',
      return_url: `${base}/pay/paypal/sub/${d.token}`, cancel_url: `${base}/c/${c.slug}?cancel=1` } }, { 'PayPal-Request-Id': 'gx-sub-' + d.id + '-' + S(d.token).slice(0, 8) });
  const a = (x.links || []).find(l => l.rel === 'approve'); if (!a || !x.id) throw new Error('PayPal לא החזירה קישור לאישור המנוי');
  return { mode: 'redirect', url: a.href, ref: x.id };
}

const get = (cfg, id) => call(cfg, 'GET', '/v1/billing/subscriptions/' + encodeURIComponent(id) + '?fields=plan');
const regular = x => ((x.billing_info || {}).cycle_executions || []).find(e => e.tenure_type === 'REGULAR') || {};
const price = x => { const b = (((x.plan || {}).billing_cycles) || []).find(c => c.tenure_type === 'REGULAR' || c.sequence === 1); const v = b && b.pricing_scheme && b.pricing_scheme.fixed_price && b.pricing_scheme.fixed_price.value; return v === undefined ? undefined : +v; };

// back from PayPal (or the later check): counted only once PayPal reports the first payment, in the right currency
async function verify({ cfg, donation: d, input = {} }) {
  const id = S(d.ref) || S(input.subscription_id); if (!/^I-[A-Z0-9]+$/i.test(id)) return { state: 'pending', note: 'PayPal: אין מספר מנוי לבדיקה' };
  const x = await get(cfg, id), bi = x.billing_info || {}, lp = bi.last_payment;
  if (S(x.custom_id) !== 'gx-d-' + d.id) return { state: 'pending', note: '⚠ PayPal: המנוי ' + id + ' לא שייך לתרומה הזו – לא נספר' };
  if (lp && lp.amount) {
    if (S(lp.amount.currency_code) !== (S(d.currency) || 'ILS')) return { state: 'pending', ref: id, note: `⚠ PayPal גבתה ב-${S(lp.amount.currency_code)} ולא ב-${S(d.currency) || 'ILS'} – לא נספר. בדקו בחשבון ה-PayPal.` };
    return { state: 'paid', amount: +lp.amount.value, ref: id, verified: true, meta: { rec: { id } } };
  }
  if (x.status === 'CANCELLED' || x.status === 'EXPIRED') return { state: 'failed', note: 'PayPal: המנוי בוטל לפני החיוב הראשון' };
  return { state: 'pending', ref: id, note: x.status === 'APPROVAL_PENDING' ? 'PayPal: התורם עוד לא אישר את המנוי' : (+bi.failed_payments_count ? 'PayPal: החיוב הראשון נכשל, PayPal תנסה שוב' : 'PayPal: המנוי אושר, ממתינים לחיוב הראשון') };
}

// the standing-order adapter (lib/recurring.js)
const ST = { ACTIVE: 1, APPROVED: 1, SUSPENDED: 2, CANCELLED: 3, EXPIRED: 3 };
const adapter = { he: 'PayPal', caps: { cancel: 1, pause: 1, resume: 1, read: 1 },
  ready: cfg => !!S(cfg.clientId) && !!S(cfg.secret), need: 'Client ID ו-Secret של PayPal בהגדרות הסליקה של הקמפיין',
  id: (d, m) => S(m.rec && m.rec.id) || (/^I-[A-Z0-9]+$/i.test(S(d.ref)) ? S(d.ref) : null),
  async info({ cfg, id }) { const x = await get(cfg, id), e = regular(x), done = e.cycles_completed, total = e.total_cycles, amt = price(x), bi = x.billing_info || {};
    return { status: ST[x.status] || 0, ended: x.status === 'EXPIRED', amount: amt, success: done,
      left: total > 0 && e.cycles_remaining !== undefined ? +e.cycles_remaining : undefined,
      charged: done !== undefined && amt !== undefined ? Math.round(done * amt * 100) / 100 : undefined, next: dmy(bi.next_billing_time), raw: x.status }; },
  async act({ cfg, id, act }) {
    const path = act === 'delete' ? 'cancel' : act === 'freeze' ? 'suspend' : 'activate';
    await call(cfg, 'POST', `/v1/billing/subscriptions/${encodeURIComponent(id)}/${path}`, { reason: act === 'delete' ? 'Cancelled through GiveIL' : act === 'freeze' ? 'Paused through GiveIL' : 'Resumed through GiveIL' });
    return { ok: true }; } };

module.exports = { subscribe, verify, adapter, planFor, _reset: () => { TOK.clear(); PLAN.clear(); } };
