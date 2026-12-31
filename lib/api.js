// GiveIL API for outside systems: an organisation's own management system gets every donation of the campaigns
// connected to it - pushed the moment something changes (signed webhooks, retried until they arrive) and kept in a
// change feed it can read from any point, so nothing is lost when its server is down. A connection allowed to act can also
// cancel, pause, resume or change a standing order. Connections are made and tokens issued by the GiveIL admin only.
const crypto = require('crypto'), https = require('https'), http = require('http'), dns = require('dns'), net = require('net');

module.exports = function installApi(app, { db, J, bad, auth, admOnly, stats, SITE, logEvent, alert, kevaDo, REC, recEnsure = async d => d }) {
  db.exec(`CREATE TABLE IF NOT EXISTS api_clients(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, contact TEXT DEFAULT '', token_hash TEXT, token_hint TEXT DEFAULT '',
    secret TEXT, webhook_url TEXT DEFAULT '', active INTEGER DEFAULT 1, enq_after INTEGER DEFAULT 0, created TEXT DEFAULT (datetime('now')), created_by INTEGER,
    last_used TEXT, last_ok TEXT, alerted TEXT);
  CREATE UNIQUE INDEX IF NOT EXISTS api_clients_t ON api_clients(token_hash);
  CREATE TABLE IF NOT EXISTS api_links(client_id INTEGER, campaign_id INTEGER, external_id TEXT DEFAULT '', since_event INTEGER DEFAULT 0, created TEXT DEFAULT (datetime('now')), PRIMARY KEY(client_id, campaign_id));
  CREATE INDEX IF NOT EXISTS api_links_c ON api_links(campaign_id);
  CREATE TABLE IF NOT EXISTS api_events(id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER, donation_id INTEGER, type TEXT, at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), data TEXT, only_client INTEGER);
  CREATE INDEX IF NOT EXISTS api_events_c ON api_events(campaign_id, id);
  CREATE INDEX IF NOT EXISTS api_events_d ON api_events(donation_id, id);
  CREATE TABLE IF NOT EXISTS api_deliveries(id INTEGER PRIMARY KEY AUTOINCREMENT, client_id INTEGER, event_id INTEGER, status TEXT DEFAULT 'pending', attempts INTEGER DEFAULT 0,
    next_at INTEGER DEFAULT 0, code INTEGER, error TEXT, ms INTEGER, last_at TEXT, created TEXT DEFAULT (datetime('now')), UNIQUE(client_id, event_id));
  CREATE INDEX IF NOT EXISTS api_deliveries_due ON api_deliveries(status, next_at);
  CREATE INDEX IF NOT EXISTS api_deliveries_cl ON api_deliveries(client_id, id);`);
  try { db.exec('ALTER TABLE api_clients ADD COLUMN can_write INTEGER DEFAULT 0'); } catch { }
  try { db.exec('ALTER TABLE api_clients ADD COLUMN perms TEXT'); } catch { }
  // ---- what a connection may do, one by one. Without a choice made: everything to read, and the actions only if it was allowed to act
  const READ = ['donations', 'donor_contact', 'donor_id', 'campaigns', 'webhooks'], WRITE = ['cancel', 'pause', 'resume', 'change'];
  const permsOf = k => { const o = J(k.perms || 'null'), w = !!k.can_write, out = {};
    for (const x of READ) out[x] = o && o[x] !== undefined ? !!o[x] : true; for (const x of WRITE) out[x] = o && o[x] !== undefined ? !!o[x] : w; return out; };
  const permsIn = (b, cur) => { const o = { ...cur }; for (const x of [...READ, ...WRITE]) if (b && b[x] !== undefined) o[x] = !!b[x]; return o; };
  // a request sent twice with the same Idempotency-Key is done once: the second gets the first one's answer
  db.exec("CREATE TABLE IF NOT EXISTS api_idem(client_id INTEGER, key TEXT, status INTEGER, body TEXT, created TEXT DEFAULT (datetime('now')), PRIMARY KEY(client_id, key))");

  // ---- events: written by the database itself on every change to a donation of a connected campaign, so no road that
  // changes a donation can skip it. The type says what happened; each message carries the donation as it is now.
  // recorded for every connected campaign, also while a connection is turned off: its feed then still holds what happened meanwhile
  const LINKED = x => `EXISTS (SELECT 1 FROM api_links l WHERE l.campaign_id=${x}.campaign_id)`;
  const JV = (x, path) => `(CASE WHEN json_valid(${x}.meta) THEN json_extract(${x}.meta,'${path}') END)`;
  const EDITS = x => `(CASE WHEN json_valid(${x}.meta) THEN COALESCE(json_array_length(json_extract(${x}.meta,'$.kevaEdits')),0) ELSE 0 END)`;
  const SEEN = ['amount', 'currency', 'monthly', 'installments', 'team_id', 'level_id', 'ref', 'name', 'phone', 'email', 'id_number', 'dedication', 'ded_kind', 'anonymous', 'paid_at', 'provider', 'qty', 'parasha', 'params'];
  db.exec('DROP TRIGGER IF EXISTS api_ev_u'); db.exec('DROP TRIGGER IF EXISTS api_ev_i'); db.exec('DROP TRIGGER IF EXISTS api_ev_d');
  db.exec(`CREATE TRIGGER api_ev_i AFTER INSERT ON donations WHEN ${LINKED('NEW')} BEGIN INSERT INTO api_events(campaign_id,donation_id,type) VALUES(NEW.campaign_id, NEW.id, 'donation.created'); END`);
  db.exec(`CREATE TRIGGER api_ev_d AFTER DELETE ON donations WHEN ${LINKED('OLD')} BEGIN INSERT INTO api_events(campaign_id,donation_id,type,data) VALUES(OLD.campaign_id, OLD.id, 'donation.deleted', json_object('status',OLD.status,'amount',OLD.amount)); END`);
  db.exec(`CREATE TRIGGER api_ev_u AFTER UPDATE ON donations WHEN ${LINKED('NEW')} BEGIN INSERT INTO api_events(campaign_id,donation_id,type) SELECT NEW.campaign_id, NEW.id, t FROM (SELECT CASE
      WHEN OLD.status IS NOT NEW.status AND NEW.status='cancelled' AND ${JV('NEW', '$.kevaOff.act')}='cancel' THEN 'recurring.cancelled'
      WHEN OLD.status IS NOT NEW.status THEN CASE NEW.status WHEN 'paid' THEN 'donation.paid' WHEN 'failed' THEN 'donation.failed' WHEN 'cancelled' THEN 'donation.cancelled'
        WHEN 'refunded' THEN 'donation.refunded' WHEN 'recovered' THEN 'donation.merged' ELSE 'donation.updated' END
      WHEN COALESCE(${JV('OLD', '$.kevaOff.act')},'') IS NOT COALESCE(${JV('NEW', '$.kevaOff.act')},'') THEN CASE COALESCE(${JV('NEW', '$.kevaOff.act')},'')
        WHEN 'cancel' THEN 'recurring.cancelled' WHEN 'freeze' THEN 'recurring.paused' ELSE (CASE WHEN ${JV('OLD', '$.kevaOff.act')}='freeze' THEN 'recurring.resumed' ELSE 'donation.updated' END) END
      WHEN ${EDITS('NEW')} > ${EDITS('OLD')} THEN 'recurring.changed'
      WHEN ${SEEN.map(k => `OLD.${k} IS NOT NEW.${k}`).join(' OR ')} THEN 'donation.updated'
    END t) WHERE t IS NOT NULL; END`);
  const evIns = db.prepare('INSERT INTO api_events(campaign_id,donation_id,type,data,only_client) VALUES(?,?,?,?,?)');
  const linked = cid => !!db.prepare('SELECT 1 FROM api_links WHERE campaign_id=?').get(cid);
  // what the database cannot see by itself: a monthly charge that went through or was refused at Nedarim, an order never set up
  function event(d, type, data) { try { if (d && d.campaign_id && linked(d.campaign_id)) evIns.run(d.campaign_id, d.id, type, data ? JSON.stringify(data) : null, null); } catch (e) { console.error('api event', e.message); } }

  // ---- the donation as an outside system sees it
  const iso = v => { if (!v) return null; const s = String(v); const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z'); return isNaN(t) ? null : new Date(t).toISOString(); };
  const STATUS = { paid: 'paid', pending: 'pending', failed: 'failed', cancelled: 'cancelled', refunded: 'refunded', recovered: 'merged' };
  const teamQ = db.prepare('SELECT t.id,t.name,t.slug,t.group_id,g.name gname FROM teams t LEFT JOIN team_groups g ON g.id=t.group_id WHERE t.id=?');
  const levelQ = db.prepare('SELECT id,name,kind FROM levels WHERE id=?');
  const campQ = db.prepare('SELECT id,slug,title,currency FROM campaigns WHERE id=?');
  const verQ = db.prepare('SELECT MAX(id) v FROM api_events WHERE donation_id=?');
  const updQ = db.prepare('SELECT MAX(at) a FROM donation_log WHERE donation_id=?');
  function snapshot(d, link, ver, P) {
    const m = J(d.meta || '{}'), off = m.kevaOff || null, c = campQ.get(d.campaign_id) || {}, t = d.team_id ? teamQ.get(d.team_id) : null, lv = d.level_id ? levelQ.get(d.level_id) : null;
    const months = Math.max(1, +d.installments || 1), edits = m.kevaEdits || [], per = edits.length ? +edits[edits.length - 1].to.per : Math.round((+d.amount || 0) / months);
    const rc = REC && REC.of(d), hk = rc ? rc.id : null, note = String(d.note || '');
    const recurring = d.monthly ? {
      order_id: hk,
      // what may be asked through POST /donations/{id}/recurring: it depends on the payment provider behind the order
      // what the payment provider allows, and this connection too
      can: (() => { const z = { cancel: false, pause: false, resume: false, change: { per_month: false, months_left: false, next_charge: false } }; if (!rc || (off && off.act === 'cancel')) return z;
        const c = REC.can(rc); if (!P) return c; return { cancel: c.cancel && P.cancel, pause: c.pause && P.pause, resume: c.resume && P.resume, change: { per_month: c.change.per_month && P.change, months_left: c.change.months_left && P.change, next_charge: c.change.next_charge && P.change } }; })(),
      state: off && off.act === 'cancel' ? 'cancelled' : off && off.act === 'freeze' ? 'paused' : hk ? 'active' : d.status === 'paid' ? 'missing' : 'pending',
      per_month: per, months,
      first_month_charged_at_signup: !!m.hkFirst,
      needs_new_card: /^⚠ צריך לחייב מחדש/.test(note),
      paused_at: off && off.act === 'freeze' ? iso(off.at) : null,
      cancelled_at: off && off.act === 'cancel' ? iso(off.at) : null,
      charged_when_cancelled: off && off.act === 'cancel' ? (off.unknown ? null : +off.charged || 0) : null,
      amount_before_cancel: off && off.act === 'cancel' ? +off.prevAmount || 0 : null
    } : null;
    const params = J(d.params || '{}');
    return {
      id: d.id, version: ver ?? (verQ.get(d.id).v || 0),
      campaign: { id: d.campaign_id, external_id: link ? link.external_id || null : null, title: c.title || '', slug: c.slug || '' },
      status: STATUS[d.status] || d.status, test: !!d.test,
      amount: +d.amount || 0, shown_amount: d.shown != null && +d.shown > +d.amount ? +d.shown : +d.amount || 0, currency: d.currency || c.currency || 'ILS',
      type: d.monthly ? 'recurring' : months > 1 ? 'installments' : 'one_time', installments: d.monthly ? 1 : months,
      recurring,
      donor: { name: d.name || '', phone: P && !P.donor_contact ? null : d.phone || '', email: P && !P.donor_contact ? null : d.email || '', id_number: P && !P.donor_id ? null : d.id_number || '', anonymous: !!d.anonymous },
      dedication: d.dedication ? { kind: d.ded_kind || null, text: d.dedication } : null,
      ambassador: t ? { id: t.id, name: t.name, slug: t.slug, group: t.group_id ? { id: t.group_id, name: t.gname || '' } : null } : null,
      level: lv ? { id: lv.id, name: lv.name, kind: lv.kind || null } : null, quantity: +d.qty || 1, parasha: d.parasha || null,
      payment: { provider: d.provider || null, method: m.method || (d.provider === 'manual' ? 'manual' : 'card'), reference: d.ref && !/^import:/.test(d.ref) ? String(d.ref) : null, donor_paid_fee: +m.fee || 0 },
      merged_into: d.status === 'recovered' ? (db.prepare('SELECT id FROM donations WHERE resumed_from=? ORDER BY id DESC').get(d.id) || {}).id || null : null,
      params: params && typeof params === 'object' && !Array.isArray(params) ? params : {},
      created_at: iso(d.created), paid_at: d.status === 'paid' || d.paid_at ? iso(d.paid_at) : null, updated_at: iso((updQ.get(d.id) || {}).a) || iso(d.paid_at || d.created)
    };
  }
  const donQ = db.prepare('SELECT * FROM donations WHERE id=?');
  function eventBody(e, link, P) {
    const d = e.donation_id ? donQ.get(e.donation_id) : null, data = e.data ? J(e.data) : null;
    return { id: 'evt_' + e.id, sequence: e.id, type: e.type, created_at: e.at, campaign: { id: e.campaign_id, external_id: link ? link.external_id || null : null },
      test: d ? !!d.test : !!(data && (data.test || data.sample)), donation: d ? snapshot(d, link, e.id, P) : data && data.sample ? hide(data.sample, P) : e.type === 'donation.deleted' ? { id: e.donation_id, deleted: true } : null,
      data: data ? (data.sample ? data.extra || null : data) : null };
  }

  const hide = (x, P) => { if (!P || !x || !x.donor) return x; const o = { ...x, donor: { ...x.donor } }; if (!P.donor_contact) { o.donor.phone = null; o.donor.email = null; } if (!P.donor_id) o.donor.id_number = null; return o; };
  // ---- tokens: shown once, kept only as a hash; the webhook secret is kept to sign with
  const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
  const newToken = () => 'gvx_live_' + crypto.randomBytes(24).toString('base64url');
  const newSecret = () => 'whsec_' + crypto.randomBytes(24).toString('base64url');
  const clientQ = db.prepare('SELECT * FROM api_clients WHERE token_hash=? AND active=1');
  const HITS = new Map(), TEMP = new Map();
  const need = (req, res, x, what) => { if (req.perm[x]) return false; err(res, 'forbidden', `This connection is not allowed to ${what}. Permissions are set by GiveIL`, 403); return true; };
  function v1(req, res, next) {
    const h = String(req.headers.authorization || ''), tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    const tt = TEMP.get(tok), cl = tok && /^gvx_live_[\w-]{20,}$/.test(tok) ? clientQ.get(sha(tok)) : tt && tt.exp > Date.now() ? db.prepare('SELECT * FROM api_clients WHERE id=?').get(tt.id) : null;
    if (!cl) return res.status(401).json({ error: { code: 'unauthorized', message: 'Missing or invalid API token' } });
    const now = Date.now(), a = (HITS.get(cl.id) || []).filter(t => now - t < 60000); a.push(now); HITS.set(cl.id, a);
    if (a.length > 300) { res.set('Retry-After', '30'); return res.status(429).json({ error: { code: 'rate_limited', message: 'More than 300 requests a minute. Retry after 30 seconds' } }); }
    req.api = cl; req.perm = permsOf(cl); req.links = new Map(db.prepare('SELECT * FROM api_links WHERE client_id=?').all(cl.id).map(l => [l.campaign_id, l]));
    if (!cl.last_used || now - Date.parse(cl.last_used + 'Z') > 60000) db.prepare("UPDATE api_clients SET last_used=datetime('now') WHERE id=?").run(cl.id);
    res.set('Cache-Control', 'no-store'); next();
  }
  const err = (res, code, message, st = 400) => res.status(st).json({ error: { code, message } });
  const intQ = (v, d, lo, hi) => { const n = Math.floor(+v); return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

  app.get('/api/v1/me', v1, (req, res) => res.json({ name: req.api.name, campaigns: [...req.links.values()].map(l => ({ id: l.campaign_id, external_id: l.external_id || null })), webhook_url: req.api.webhook_url || null, can_write: WRITE.some(x => req.perm[x]), permissions: req.perm }));
  app.get('/api/v1/campaigns', v1, (req, res) => { if (need(req, res, 'campaigns', 'read campaigns and their totals')) return;
    const out = [];
    for (const l of req.links.values()) { const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(l.campaign_id); if (!c) continue; const test = c.status !== 'live' && c.status !== 'ended' ? 1 : 0, s = stats(c, test);
      out.push({ id: c.id, external_id: l.external_id || null, title: c.title, slug: c.slug, url: `${SITE()}/c/${c.slug}`, status: c.status, test_mode: !!test, currency: c.currency || 'ILS',
        goal: +c.goal || 0, bonus_goal: +c.bonus_goal || 0, starts_at: iso(c.start_at), ends_at: iso(c.end_at),
        totals: { shown: s.total, counted: s.counted, donations_shown: s.count, donations_counted: s.countedN } }); }
    res.json({ data: out });
  });
  // every donation of a campaign, for the first sync and for checking: in id order, a page at a time
  app.get('/api/v1/campaigns/:id/donations', v1, (req, res) => { if (need(req, res, 'donations', 'read donations')) return;
    const l = req.links.get(+req.params.id); if (!l) return err(res, 'not_found', 'No such campaign on this connection', 404);
    const after = intQ(req.query.after_id, 0, 0, 1e12), lim = intQ(req.query.limit, 100, 1, 500), st = String(req.query.status || '');
    const rows = db.prepare(`SELECT * FROM donations WHERE campaign_id=? AND id>? ${st ? 'AND status=?' : ''} ORDER BY id LIMIT ?`).all(...[l.campaign_id, after, ...(st ? [st === 'merged' ? 'recovered' : st] : []), lim + 1]);
    const more = rows.length > lim; const page = rows.slice(0, lim);
    res.json({ data: page.map(d => snapshot(d, l, undefined, req.perm)), has_more: more, next_after_id: page.length ? page[page.length - 1].id : after });
  });
  app.get('/api/v1/donations/:id', v1, (req, res) => { if (need(req, res, 'donations', 'read donations')) return;
    const d = donQ.get(+req.params.id), l = d && req.links.get(d.campaign_id); if (!d || !l) return err(res, 'not_found', 'No such donation on this connection', 404);
    const hist = db.prepare('SELECT at,who,kind,text FROM donation_log WHERE donation_id=? ORDER BY at,id').all(d.id).map(h => ({ at: iso(h.at), by: h.who || 'system', kind: h.kind, text: h.text }));
    res.json({ ...snapshot(d, l, undefined, req.perm), history: hist });
  });
  // the change feed: every event of the connected campaigns after a point, oldest first - the same events the webhooks send
  app.get('/api/v1/changes', v1, (req, res) => { if (need(req, res, 'donations', 'read donations')) return;
    const after = intQ(req.query.after, 0, 0, 1e12), lim = intQ(req.query.limit, 100, 1, 500), ids = [...req.links.keys()];
    if (!ids.length) return res.json({ data: [], has_more: false, next_after: after });
    const rows = db.prepare(`SELECT e.* FROM api_events e WHERE e.id>? AND e.campaign_id IN (${ids.map(() => '?').join(',')}) AND (e.only_client IS NULL OR e.only_client=?) AND e.id > COALESCE((SELECT since_event FROM api_links WHERE client_id=? AND campaign_id=e.campaign_id),0) ORDER BY e.id LIMIT ?`).all(after, ...ids, req.api.id, req.api.id, lim + 1);
    const more = rows.length > lim, page = rows.slice(0, lim);
    res.json({ data: page.map(e => eventBody(e, req.links.get(e.campaign_id), req.perm)), has_more: more, next_after: page.length ? page[page.length - 1].id : after });
  });
  // a day's (or all time's) sums per campaign, to check that both sides hold the same
  app.get('/api/v1/summary', v1, (req, res) => { if (need(req, res, 'campaigns', 'read campaigns and their totals')) return;
    const day = String(req.query.date || ''); if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return err(res, 'bad_request', 'date must be YYYY-MM-DD (Israel time)');
    const want = req.query.campaign_id ? [+req.query.campaign_id] : [...req.links.keys()]; const out = [];
    for (const cid of want) { const l = req.links.get(cid); if (!l) return err(res, 'not_found', 'No such campaign on this connection', 404);
      const R = day ? ilDay(day) : null, W = R ? 'AND paid_at>=? AND paid_at<?' : '';
      const r = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) s, SUM(monthly=1) rn, COALESCE(SUM(CASE WHEN monthly=1 THEN ROUND(amount*COALESCE(fx,1)) END),0) rs, SUM(monthly=0 AND installments>1) inn, COALESCE(SUM(CASE WHEN monthly=0 AND installments>1 THEN ROUND(amount*COALESCE(fx,1)) END),0) ins FROM donations WHERE campaign_id=? AND status='paid' AND test=0 ${W}`).get(...[cid, ...(R || [])]);
      out.push({ campaign: { id: cid, external_id: l.external_id || null }, date: day || null, paid: { count: r.n || 0, amount: r.s || 0 },
        by_type: { one_time: { count: (r.n || 0) - (r.rn || 0) - (r.inn || 0), amount: (r.s || 0) - (r.rs || 0) - (r.ins || 0) }, installments: { count: r.inn || 0, amount: r.ins || 0 }, recurring: { count: r.rn || 0, amount: r.rs || 0 } } }); }
    res.json({ data: out, note: 'Real (non-test) paid donations. Dates are Israel time.' });
  });
  // ---- actions on a standing order, for a connection allowed to act: done at Nedarim through the same road as the admin's buttons,
  // so the history, the reports, the totals and the messages all follow. Idempotency-Key makes a repeated request safe.
  const RUNNING = new Set();
  app.post('/api/v1/donations/:id/recurring', v1, async (req, res) => {
    if (!WRITE.some(x => req.perm[x])) return err(res, 'forbidden', 'This connection may read only. Actions on standing orders need permission from GiveIL', 403);
    const d = donQ.get(+req.params.id), l = d && req.links.get(d.campaign_id); if (!d || !l) return err(res, 'not_found', 'No such donation on this connection', 404);
    const b = req.body || {}, action = String(b.action || ''), key = String(req.get('Idempotency-Key') || '').trim().slice(0, 100), dry = /^(1|true)$/i.test(String(req.get('X-GiveIL-Dry-Run') || ''));
    const A = { cancel: 'cancel', pause: 'freeze', resume: 'resume', change: 'edit' }[action]; if (!A) return err(res, 'bad_request', 'action must be cancel, pause, resume or change');
    if (!req.perm[action]) return err(res, 'forbidden', `This connection is not allowed to ${action} standing orders. Permissions are set by GiveIL`, 403);
    if (key) { const old = db.prepare('SELECT * FROM api_idem WHERE client_id=? AND key=?').get(req.api.id, key); if (old) { res.set('Idempotent-Replayed', 'true'); return res.status(old.status).json(J(old.body)); }
      if (RUNNING.has(req.api.id + ':' + key)) return err(res, 'in_progress', 'A request with this Idempotency-Key is still running', 409); }
    const rc = REC.of(await recEnsure(d)); if (!rc) return err(res, 'not_recurring', 'This donation has no standing order at the payment provider', 422);
    const cn = REC.can(rc), okAct = { cancel: cn.cancel, pause: cn.pause, resume: cn.resume, change: cn.change.per_month || cn.change.months_left || cn.change.next_charge }[action];
    if (!okAct) return err(res, 'not_supported', `The payment provider (${rc.he}) does not allow "${action}" through its API. See recurring.can on the donation`, 422);
    let body = { action: A };
    if (A === 'edit') { // what is not sent stays as it is at the payment provider
      const per = b.per_month ?? undefined, left = b.months_left ?? undefined, nx = b.next_charge == null ? '' : String(b.next_charge);
      if (per === undefined && left === undefined && !nx) return err(res, 'bad_request', 'change needs per_month, months_left or next_charge');
      if (per !== undefined && !(typeof per === 'number' && per >= 1 && per <= 1e6)) return err(res, 'bad_request', 'per_month must be a number from 1 to 1000000');
      if (left !== undefined && !(Number.isInteger(left) && left >= 1 && left <= 120)) return err(res, 'bad_request', 'months_left must be a whole number from 1 to 120');
      if (nx && !/^\d{4}-\d{2}-\d{2}$/.test(nx)) return err(res, 'bad_request', 'next_charge must be YYYY-MM-DD');
      body = { action: 'edit', per, left, next: nx || undefined }; }
    // a dry run: every check above passed; the payment provider is not asked and nothing changes
    if (dry) { const m = J(d.meta || '{}'), off = m.kevaOff || {}, st = off.act === 'cancel' ? 'cancelled' : off.act === 'freeze' ? 'paused' : 'active';
      const clash = st === 'cancelled' ? 'The standing order is already cancelled' : action === 'pause' && st === 'paused' ? 'The standing order is already paused' : action === 'resume' && st !== 'paused' ? 'The standing order is not paused' : '';
      if (clash) return err(res, 'rejected', clash, 409);
      return res.json({ ok: true, dry_run: true, action, provider: rc.key || null, message: 'All checks passed. Nothing was changed and the payment provider was not asked', donation: snapshot(d, l, undefined, req.perm) }); }
    const k = req.api.id + ':' + key; if (key) RUNNING.add(k);
    try {
      const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id);
      const r = await kevaDo(c, d.id, body, { name: 'API · ' + req.api.name, id: null, api: req.api.id });
      let st = r.s, out;
      if (st === 200) out = { ok: true, action, result: r.j, donation: snapshot(donQ.get(d.id), l, undefined, req.perm) };
      else if (st === 202) out = { ok: false, pending_approval: true, message: (r.j && r.j.error) || 'pending approval at the payment provider', donation: snapshot(donQ.get(d.id), l, undefined, req.perm) }; // nothing changed yet
      else { const msg = (r.j && r.j.error) || 'refused'; st = [404, 422, 502].includes(st) ? st : 409; out = { error: { code: { 404: 'not_found', 422: 'not_supported', 502: 'provider_error' }[st] || 'rejected', message: msg } }; }
      logEvent('api.write', { cid: d.campaign_id, msg: `API "${req.api.name}": ${action} הוראת קבע #${d.id} – ${st === 200 ? 'בוצע' : st === 202 ? 'ממתין לאישור אצל ספק הסליקה' : 'נדחה: ' + (out.error && out.error.message)}`, meta: { client: req.api.id, did: d.id, action, status: st } });
      if (key && st !== 502) db.prepare('INSERT OR REPLACE INTO api_idem(client_id,key,status,body) VALUES(?,?,?,?)').run(req.api.id, key, st, JSON.stringify(out)); // a provider error may be tried again
      res.status(st).json(out);
    } finally { RUNNING.delete(k); }
  });
  setInterval(() => { try { db.prepare("DELETE FROM api_idem WHERE created < datetime('now','-2 days')").run(); } catch { } }, 6 * 3600e3).unref();
  // an Israel calendar day as UTC times, the way paid_at is kept ('YYYY-MM-DD HH:MM:SS')
  function ilDay(day) { const noon = new Date(day + 'T12:00:00Z'), h = +new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', hourCycle: 'h23' }).format(noon), off = h - 12;
    const from = new Date(Date.parse(day + 'T00:00:00Z') - off * 3600e3), to = new Date(from.getTime() + 864e5), f = x => x.toISOString().slice(0, 19).replace('T', ' '); return [f(from), f(to)]; }
  app.use('/api/v1', (req, res) => err(res, 'not_found', 'No such endpoint. See ' + SITE() + '/developers', 404));

  // ---- webhooks: signed, sent in order, retried with growing waits for 3 days, and logged
  const WAITS = [60, 300, 1800, 7200, 21600, 43200, 86400, 86400], MAXA = WAITS.length + 1;
  const LOCAL_OK = process.env.API_ALLOW_LOCAL === '1';
  const privateIp = ip => { if (net.isIPv6(ip)) { const v = ip.toLowerCase(); if (v.startsWith('::ffff:')) return privateIp(v.slice(7)); return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80'); }
    const p = ip.split('.').map(Number); return p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224; };
  function urlOk(u) { let x; try { x = new URL(String(u || '')); } catch { return 'כתובת לא תקינה'; } if (x.username || x.password) return 'בלי שם משתמש וסיסמה בכתובת';
    const host = x.hostname.replace(/^\[|\]$/g, ''); if (!LOCAL_OK && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || (net.isIP(host) && privateIp(host)))) return 'הכתובת מובילה לרשת פנימית';
    if (x.protocol === 'https:') return ''; if (x.protocol === 'http:' && LOCAL_OK && ['localhost', '127.0.0.1'].includes(x.hostname)) return ''; return 'הכתובת חייבת להתחיל ב-https://'; }
  const lookup = (host, o, cb) => dns.lookup(host, { all: true }, (e, list) => { if (e) return cb(e); const ok = (list || []).filter(a => LOCAL_OK || !privateIp(a.address)); if (!ok.length) return cb(new Error('הכתובת מובילה לרשת פנימית')); if (o && o.all) return cb(null, ok); cb(null, ok[0].address, ok[0].family); });
  const sign = (secret, ts, body) => crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  function post(cl, deliveryId, body) {
    return new Promise(resolve => {
      const u = new URL(cl.webhook_url), ts = Math.floor(Date.now() / 1000), t0 = Date.now(), lib = u.protocol === 'https:' ? https : http;
      // an address written as a number is not looked up, so it is checked here; a name is checked when it is looked up
      const bad0 = urlOk(cl.webhook_url); if (bad0) return resolve({ code: 0, text: bad0, ms: 0 });
      const rq = lib.request(u, { method: 'POST', lookup, timeout: 10000, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'GiveIL-Webhooks/1.0',
        'X-GiveIL-Delivery': String(deliveryId), 'X-GiveIL-Event': JSON.parse(body).type, 'X-GiveIL-Timestamp': String(ts), 'X-GiveIL-Signature': `t=${ts},v1=${sign(cl.secret, ts, body)}` } }, r => {
        let n = 0, txt = ''; r.on('data', ch => { if (n < 600) { txt += ch.toString('utf8'); n += ch.length; } }); r.on('end', () => resolve({ code: r.statusCode, text: txt.slice(0, 300), ms: Date.now() - t0 }));
      });
      rq.on('timeout', () => rq.destroy(new Error('לא ענו תוך 10 שניות'))); rq.on('error', e => resolve({ code: 0, text: String(e.message || e).slice(0, 300), ms: Date.now() - t0 })); rq.end(body);
    });
  }
  let busy = false;
  async function tick() {
    if (busy) return; busy = true;
    try {
      // 1. new events become deliveries for each connection with an address
      for (const cl of db.prepare("SELECT * FROM api_clients WHERE active=1 AND webhook_url<>''").all()) { if (!permsOf(cl).webhooks) continue;
        const ids = db.prepare('SELECT campaign_id, since_event FROM api_links WHERE client_id=?').all(cl.id); if (!ids.length) continue;
        const ev = db.prepare(`SELECT id, campaign_id, only_client FROM api_events WHERE id>? AND campaign_id IN (${ids.map(() => '?').join(',')}) ORDER BY id LIMIT 2000`).all(cl.enq_after, ...ids.map(l => l.campaign_id));
        if (!ev.length) continue; const since = new Map(ids.map(l => [l.campaign_id, l.since_event]));
        db.transaction(() => { const ins = db.prepare('INSERT OR IGNORE INTO api_deliveries(client_id,event_id,next_at) VALUES(?,?,?)');
          for (const e of ev) if ((e.only_client == null || e.only_client === cl.id) && e.id > (since.get(e.campaign_id) || 0)) ins.run(cl.id, e.id, Date.now());
          db.prepare('UPDATE api_clients SET enq_after=? WHERE id=?').run(ev[ev.length - 1].id, cl.id); })();
      }
      // samples and pings made for one connection only
      for (const e of db.prepare('SELECT e.id, e.only_client FROM api_events e WHERE e.only_client IS NOT NULL AND NOT EXISTS (SELECT 1 FROM api_deliveries x WHERE x.event_id=e.id) AND e.id > (SELECT COALESCE(MAX(event_id),0)-5000 FROM api_deliveries)').all())
        db.prepare('INSERT OR IGNORE INTO api_deliveries(client_id,event_id,next_at) VALUES(?,?,?)').run(e.only_client, e.id, Date.now());
      // 2. send what is due, oldest first; a connection that is down does not hold up the others
      const due = db.prepare("SELECT x.*, k.webhook_url, k.secret, k.name, k.active, k.perms, k.can_write FROM api_deliveries x JOIN api_clients k ON k.id=x.client_id WHERE x.status='pending' AND x.next_at<=? AND k.active=1 AND k.webhook_url<>'' ORDER BY x.event_id LIMIT 40").all(Date.now());
      const per = new Map(); for (const x of due) { if (!per.has(x.client_id)) per.set(x.client_id, []); per.get(x.client_id).push(x); }
      await Promise.all([...per.values()].map(async list => { for (const x of list.slice(0, 15)) {
        const e = db.prepare('SELECT * FROM api_events WHERE id=?').get(x.event_id); if (!e) { db.prepare("UPDATE api_deliveries SET status='failed', error='האירוע לא נמצא' WHERE id=?").run(x.id); continue; }
        const link = db.prepare('SELECT * FROM api_links WHERE client_id=? AND campaign_id=?').get(x.client_id, e.campaign_id);
        const body = JSON.stringify(eventBody(e, link, permsOf(x))), r = await post(x, x.id, body), ok = r.code >= 200 && r.code < 300, n = x.attempts + 1;
        if (ok) { db.prepare("UPDATE api_deliveries SET status='sent', attempts=?, code=?, error=NULL, ms=?, last_at=datetime('now') WHERE id=?").run(n, r.code, r.ms, x.id); db.prepare("UPDATE api_clients SET last_ok=datetime('now'), alerted=NULL WHERE id=?").run(x.client_id);
          // it answers again: what waited for it goes now, not at its own retry time
          db.prepare("UPDATE api_deliveries SET next_at=? WHERE client_id=? AND status='pending' AND attempts>0 AND next_at>?").run(Date.now(), x.client_id, Date.now()); }
        else { const gone = n >= MAXA; db.prepare("UPDATE api_deliveries SET status=?, attempts=?, code=?, error=?, ms=?, next_at=?, last_at=datetime('now') WHERE id=?").run(gone ? 'failed' : 'pending', n, r.code || null, (r.code ? `HTTP ${r.code}: ` : '') + r.text, r.ms, gone ? 0 : Date.now() + WAITS[n - 1] * 1000, x.id);
          if (n >= 3) warn(x.client_id, r); if (r.code === 0 || r.code >= 500 || r.code === 429) break; } // the server is down or busy: the rest of its queue waits for the next round
      } }));
    } catch (e) { console.error('api webhooks', e.message); } finally { busy = false; }
  }
  // a connection whose webhooks keep failing: the GiveIL admin and the connection's contact are told, at most every 6 hours
  function warn(cid, r) { const cl = db.prepare('SELECT * FROM api_clients WHERE id=?').get(cid); if (!cl) return; if (cl.alerted && Date.now() - Date.parse(cl.alerted + 'Z') < 6 * 3600e3) return;
    db.prepare("UPDATE api_clients SET alerted=datetime('now') WHERE id=?").run(cid); const pend = db.prepare("SELECT COUNT(*) n FROM api_deliveries WHERE client_id=? AND status='pending'").get(cid).n;
    const why = r.code ? `השרת ענה HTTP ${r.code}` : r.text; logEvent('api.webhook_failing', { level: 'error', msg: `החיבור "${cl.name}": ההודעות לא מגיעות (${why}). ממתינות ${pend}. הן יישלחו שוב אוטומטית`, meta: { client: cid } });
    try { alert && alert(cl, `ההודעות לחיבור "${cl.name}" לא מגיעות`, `<p>שלחנו הודעות לכתובת <b dir="ltr">${esc(cl.webhook_url)}</b> והן לא התקבלו: ${esc(why)}.</p><p>ממתינות כרגע ${pend} הודעות. הן יישלחו שוב אוטומטית במשך 3 ימים, ואפשר גם למשוך אותן מה-API (GET /api/v1/changes). שום תרומה לא הולכת לאיבוד.</p>`); } catch { } }
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const timer = setInterval(tick, +process.env.API_TICK_MS || 3000); timer.unref && timer.unref();
  // old messages: the feed keeps 90 days, the delivery log 60
  setInterval(() => { try { db.prepare("DELETE FROM api_deliveries WHERE status<>'pending' AND created < datetime('now','-60 days')").run(); db.prepare("DELETE FROM api_events WHERE at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 days')").run(); } catch { } }, 6 * 3600e3).unref();

  // ---- the GiveIL admin: connections, tokens, campaigns, the log
  const A = '/api/admin/api';
  const clientOut = k => { const links = db.prepare('SELECT l.*, c.title, c.slug, c.status FROM api_links l LEFT JOIN campaigns c ON c.id=l.campaign_id WHERE l.client_id=? ORDER BY l.created').all(k.id);
    const q = db.prepare("SELECT SUM(status='pending') p, SUM(status='failed') f, SUM(status='sent') s FROM api_deliveries WHERE client_id=?").get(k.id);
    const P = permsOf(k); return { id: k.id, can_write: WRITE.some(x => P[x]), perms: P, name: k.name, contact: k.contact, token_hint: k.token_hint, webhook_url: k.webhook_url, active: !!k.active, created: k.created, last_used: k.last_used, last_ok: k.last_ok, links, pending: q.p || 0, failed: q.f || 0, sent: q.s || 0 }; };
  const getK = (req, res) => { const k = db.prepare('SELECT * FROM api_clients WHERE id=?').get(+req.params.id); if (!k) bad(res, 'not found', 404); return k; };
  const audit = (req, k, msg) => logEvent('api.admin', { uid: req.user.id, msg: `חיבור API "${k.name}": ${msg}`, meta: { client: k.id } });
  app.get(A, auth, admOnly, (req, res) => res.json(db.prepare('SELECT * FROM api_clients ORDER BY id DESC').all().map(clientOut)));
  app.post(A, auth, admOnly, (req, res) => { const b = req.body || {}, name = String(b.name || '').trim().slice(0, 80); if (name.length < 2) return bad(res, 'נא לתת שם לחיבור');
    const url = String(b.webhook_url || '').trim(); if (url) { const e = urlOk(url); if (e) return bad(res, e); }
    const tok = newToken(), sec = newSecret();
    const P0 = permsIn(b.perms, permsOf({ can_write: b.can_write ? 1 : 0 }));
    const r = db.prepare('INSERT INTO api_clients(name,contact,token_hash,token_hint,secret,webhook_url,created_by,can_write,perms) VALUES(?,?,?,?,?,?,?,?,?)').run(name, String(b.contact || '').trim().slice(0, 120), sha(tok), tok.slice(0, 13) + '…' + tok.slice(-4), sec, url, req.user.id, WRITE.some(x => P0[x]) ? 1 : 0, JSON.stringify(P0));
    const k = db.prepare('SELECT * FROM api_clients WHERE id=?').get(r.lastInsertRowid); audit(req, k, 'נוצר');
    res.json({ ...clientOut(k), token: tok, secret: sec }); });
  app.put(A + '/:id', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; const b = req.body || {}, f = {};
    if (b.name !== undefined) { f.name = String(b.name).trim().slice(0, 80); if (f.name.length < 2) return bad(res, 'נא לתת שם לחיבור'); }
    if (b.contact !== undefined) f.contact = String(b.contact).trim().slice(0, 120);
    if (b.webhook_url !== undefined) { f.webhook_url = String(b.webhook_url).trim(); if (f.webhook_url) { const e = urlOk(f.webhook_url); if (e) return bad(res, e); } }
    if (b.active !== undefined) f.active = b.active ? 1 : 0;
    if (b.can_write !== undefined || b.perms) { const cur = permsOf(k); if (b.can_write !== undefined && !b.perms) for (const x of WRITE) cur[x] = !!b.can_write; const P = permsIn(b.perms, cur); f.perms = JSON.stringify(P); f.can_write = WRITE.some(x => P[x]) ? 1 : 0; }
    // a connection that gets an address (or is turned on) starts from now: what came before is in the feed, not in a flood of webhooks
    if ((f.webhook_url && !k.webhook_url) || (f.active === 1 && !k.active)) f.enq_after = (db.prepare('SELECT MAX(id) m FROM api_events').get().m || 0);
    const ks = Object.keys(f); if (ks.length) db.prepare(`UPDATE api_clients SET ${ks.map(x => x + '=@' + x).join(',')} WHERE id=@id`).run({ ...f, id: k.id });
    const PL = { donations: 'תרומות', donor_contact: 'טלפון ומייל', donor_id: 'ת.ז.', campaigns: 'קמפיינים וסכומים', webhooks: 'Webhooks', cancel: 'ביטול', pause: 'השהיה', resume: 'חידוש', change: 'שינוי' };
    const was = permsOf(k), now = f.perms ? J(f.perms) : was, diff = Object.keys(PL).filter(x => was[x] !== now[x]).map(x => (now[x] ? '+' : '−') + PL[x]);
    const w0 = WRITE.some(x => was[x]), w1 = WRITE.some(x => now[x]);
    audit(req, k, 'עודכן: ' + ks.filter(x => x !== 'perms' && x !== 'can_write').join(', ') + (diff.length ? ' · הרשאות: ' + diff.join(' ') : '') + (w1 && !w0 ? ' · הורשה לבצע פעולות בהוראות קבע' : !w1 && w0 ? ' · הוחזר לקריאה בלבד' : '')); res.json(clientOut(db.prepare('SELECT * FROM api_clients WHERE id=?').get(k.id))); });
  app.delete(A + '/:id', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; db.transaction(() => { db.prepare('DELETE FROM api_links WHERE client_id=?').run(k.id); db.prepare('DELETE FROM api_deliveries WHERE client_id=?').run(k.id); db.prepare('DELETE FROM api_clients WHERE id=?').run(k.id); })(); audit(req, k, 'נמחק'); res.json({ ok: true }); });
  app.post(A + '/:id/token', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; const tok = newToken(); db.prepare('UPDATE api_clients SET token_hash=?, token_hint=? WHERE id=?').run(sha(tok), tok.slice(0, 13) + '…' + tok.slice(-4), k.id); audit(req, k, 'הונפק טוקן חדש (הישן הפסיק לעבוד)'); res.json({ token: tok }); });
  app.post(A + '/:id/secret', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; const sec = newSecret(); db.prepare('UPDATE api_clients SET secret=? WHERE id=?').run(sec, k.id); audit(req, k, 'הונפק סוד חתימה חדש'); res.json({ secret: sec }); });
  app.get(A + '/:id/secret', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; audit(req, k, 'הוצג סוד החתימה'); res.json({ secret: k.secret }); });
  app.post(A + '/:id/links', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; const cid = +(req.body || {}).campaign_id, c = db.prepare('SELECT id,title FROM campaigns WHERE id=?').get(cid); if (!c) return bad(res, 'קמפיין לא נמצא');
    const ext = String((req.body || {}).external_id || '').trim().slice(0, 80); if (db.prepare('SELECT 1 FROM api_links WHERE client_id=? AND campaign_id=?').get(k.id, cid)) return bad(res, 'הקמפיין כבר מחובר');
    // the feed of a campaign starts when it is connected; its donations from before are read with GET /campaigns/:id/donations
    db.prepare('INSERT INTO api_links(client_id,campaign_id,external_id,since_event) VALUES(?,?,?,?)').run(k.id, cid, ext, db.prepare('SELECT MAX(id) m FROM api_events').get().m || 0);
    audit(req, k, `חובר הקמפיין #${cid} ${c.title}`); res.json(clientOut(db.prepare('SELECT * FROM api_clients WHERE id=?').get(k.id))); });
  app.put(A + '/:id/links/:cid', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; const ext = String((req.body || {}).external_id || '').trim().slice(0, 80);
    const r = db.prepare('UPDATE api_links SET external_id=? WHERE client_id=? AND campaign_id=?').run(ext, k.id, +req.params.cid); if (!r.changes) return bad(res, 'not found', 404); res.json(clientOut(db.prepare('SELECT * FROM api_clients WHERE id=?').get(k.id))); });
  app.delete(A + '/:id/links/:cid', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; db.prepare('DELETE FROM api_links WHERE client_id=? AND campaign_id=?').run(k.id, +req.params.cid); audit(req, k, `נותק הקמפיין #${req.params.cid}`); res.json(clientOut(db.prepare('SELECT * FROM api_clients WHERE id=?').get(k.id))); });
  app.get(A + '-campaigns', auth, admOnly, (req, res) => { const q = '%' + String(req.query.q || '').trim() + '%';
    res.json(db.prepare("SELECT c.id,c.title,c.slug,c.status,u.org_name org FROM campaigns c LEFT JOIN users u ON u.id=c.user_id WHERE c.title LIKE ? OR c.slug LIKE ? OR CAST(c.id AS TEXT)=? OR u.org_name LIKE ? ORDER BY c.status='live' DESC, c.id DESC LIMIT 30").all(q, q, String(req.query.q || '').trim(), q)); });
  app.get(A + '/:id/deliveries', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; const st = String(req.query.status || '');
    res.json(db.prepare(`SELECT x.id,x.event_id,x.status,x.attempts,x.next_at,x.code,x.error,x.ms,x.last_at,x.created,e.type,e.donation_id,e.campaign_id FROM api_deliveries x LEFT JOIN api_events e ON e.id=x.event_id WHERE x.client_id=? ${st ? 'AND x.status=?' : ''} ORDER BY x.id DESC LIMIT 200`).all(...[k.id, ...(st ? [st] : [])])); });
  app.post(A + '/:id/deliveries/:did/retry', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; const r = db.prepare("UPDATE api_deliveries SET status='pending', next_at=?, attempts=CASE WHEN status='failed' THEN 0 ELSE attempts END WHERE id=? AND client_id=?").run(Date.now(), +req.params.did, k.id); if (!r.changes) return bad(res, 'not found', 404); setTimeout(tick, 50); res.json({ ok: true }); });
  app.post(A + '/:id/retry-failed', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; const r = db.prepare("UPDATE api_deliveries SET status='pending', next_at=?, attempts=0 WHERE client_id=? AND status='failed'").run(Date.now(), k.id); setTimeout(tick, 50); res.json({ ok: true, n: r.changes }); });
  // a ping, or a sample of every kind of message (marked sample, with an invented donation) - to this connection only
  app.post(A + '/:id/test', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; if (!k.webhook_url) return bad(res, 'קודם צריך כתובת Webhook');
    const all = (req.body || {}).all, one = String((req.body || {}).type || ''), l0 = db.prepare('SELECT * FROM api_links WHERE client_id=? ORDER BY created').get(k.id), cid = l0 ? l0.campaign_id : 0;
    if (one && one !== 'ping' && !TYPES.includes(one)) return bad(res, 'סוג לא מוכר');
    if (!permsOf(k).webhooks) return bad(res, 'לחיבור הזה אין הרשאה לקבל Webhooks');
    const types = one ? [one] : all ? TYPES : ['ping'], ids = [];
    const EX = { 'recurring.charged': { transaction_id: '87654321', amount: 45, charged_at: new Date().toISOString() }, 'recurring.failed': { reason: 'סירוב' }, 'donation.deleted': { status: 'paid', amount: 180 } };
    for (const t of types) ids.push({ type: t, event_id: evIns.run(cid, null, t, JSON.stringify({ sample: t === 'donation.deleted' ? { id: 0, sample: true, deleted: true } : sample(t, cid, l0), extra: EX[t] || null }), k.id).lastInsertRowid });
    setTimeout(tick, 50); audit(req, k, all ? 'נשלחו דוגמאות מכל סוג' : one ? 'נשלחה דוגמה: ' + one : 'נשלחה הודעת בדיקה'); res.json({ ok: true, n: types.length, events: ids }); });
  // what became of test messages: by event id
  app.get(A + '/:id/test-status', auth, admOnly, (req, res) => { const k = getK(req, res); if (!k) return; const ids = String(req.query.events || '').split(',').map(Number).filter(Boolean).slice(0, 50);
    if (!ids.length) return res.json([]); res.json(db.prepare(`SELECT x.event_id, x.status, x.attempts, x.code, x.error, x.ms FROM api_deliveries x WHERE x.client_id=? AND x.event_id IN (${ids.map(() => '?').join(',')})`).all(k.id, ...ids)); });
  // the API itself, tried as this connection: every read, with what it may see, and every action on a standing order as a dry run
  app.post(A + '/:id/selftest', auth, admOnly, async (req, res) => { const k = getK(req, res); if (!k) return;
    const tok = 'gvx_test_' + crypto.randomBytes(18).toString('base64url'); TEMP.set(tok, { id: k.id, exp: Date.now() + 90e3 });
    const base = `http://127.0.0.1:${process.env.PORT || 3000}/api/v1`, P = permsOf(k), out = [];
    const call = async (method, path, body, h = {}) => { const t0 = Date.now(); try { const r = await fetch(base + path, { method, headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', ...h }, body: body ? JSON.stringify(body) : undefined });
      const j = await r.json().catch(() => ({})); return { s: r.status, j, ms: Date.now() - t0 }; } catch (e) { return { s: 0, j: { error: { message: e.message } }, ms: Date.now() - t0 }; } };
    const add = (group, name, path, r, ok, note) => out.push({ group, name, path, status: r.s, ms: r.ms, ok, note: note || (r.j && r.j.error ? r.j.error.message : '') });
    try {
      let r = await call('GET', '/me'); add('read', 'פרטי החיבור', 'GET /me', r, r.s === 200, r.s === 200 ? `${(r.j.campaigns || []).length} קמפיינים מחוברים` : '');
      const camps = (r.j.campaigns || []).map(c => c.id);
      r = await call('GET', '/campaigns'); add('read', 'קמפיינים וסכומים', 'GET /campaigns', r, P.campaigns ? r.s === 200 : r.s === 403, r.s === 200 ? `${r.j.data.length} קמפיינים` : P.campaigns ? '' : 'חסום כמו שצריך – אין הרשאה');
      let did = null, recId = null;
      for (const cid of camps.slice(0, 3)) { r = await call('GET', `/campaigns/${cid}/donations?limit=50`); if (cid === camps[0]) add('read', 'תרומות של קמפיין', `GET /campaigns/${cid}/donations`, r, P.donations ? r.s === 200 : r.s === 403, r.s === 200 ? `${r.j.data.length} תרומות בעמוד${r.j.has_more ? ' (יש עוד)' : ''}` : P.donations ? '' : 'חסום כמו שצריך – אין הרשאה');
        if (r.s === 200) for (const d of r.j.data) { if (!did) did = d.id; if (!recId && d.recurring && d.recurring.order_id && d.status === 'paid') recId = d.id; } }
      if (did) { r = await call('GET', `/donations/${did}`); const dn = r.j.donor || {};
        add('read', 'תרומה אחת עם היסטוריה', `GET /donations/${did}`, r, r.s === 200, r.s === 200 ? `${(r.j.history || []).length} שורות היסטוריה` : '');
        if (r.s === 200) { add('read', 'טלפון ומייל של התורם', 'donor.phone / donor.email', r, P.donor_contact ? dn.phone !== null : dn.phone === null && dn.email === null, P.donor_contact ? 'נשלחים' : 'מוסתרים (null) כמו שצריך');
          add('read', 'ת.ז. של התורם', 'donor.id_number', r, P.donor_id ? dn.id_number !== null : dn.id_number === null, P.donor_id ? 'נשלחת' : 'מוסתרת (null) כמו שצריך'); } }
      else if (P.donations && camps.length) out.push({ group: 'read', name: 'תרומה אחת עם היסטוריה', path: 'GET /donations/{id}', status: null, ok: null, note: 'אין עדיין תרומות בקמפיינים המחוברים' });
      r = await call('GET', '/changes?limit=5'); add('read', 'פיד השינויים', 'GET /changes', r, P.donations ? r.s === 200 : r.s === 403, r.s === 200 ? `${r.j.data.length} אירועים אחרונים` : P.donations ? '' : 'חסום כמו שצריך – אין הרשאה');
      r = await call('GET', '/summary'); add('read', 'סיכום להתאמה', 'GET /summary', r, P.campaigns ? r.s === 200 : r.s === 403, r.s === 200 ? r.j.data.map(x => `#${x.campaign.id}: ${x.paid.count} תרומות`).join(' · ') : P.campaigns ? '' : 'חסום כמו שצריך – אין הרשאה');
      for (const [a, name, b] of [['cancel', 'ביטול הוראת קבע', {}], ['pause', 'השהיה', {}], ['resume', 'חידוש', {}], ['change', 'שינוי סכום', { per_month: 50 }]]) {
        if (!recId) { out.push({ group: 'write', name, path: `POST /donations/{id}/recurring · ${a}`, status: null, ok: null, note: P[a] ? 'אין הוראת קבע פעילה בקמפיינים המחוברים לבדוק עליה' : 'אין הרשאה' }); continue; }
        r = await call('POST', `/donations/${recId}/recurring`, { action: a, ...b }, { 'X-GiveIL-Dry-Run': 'true' });
        const ok = !P[a] ? r.s === 403 : r.s === 200 || r.s === 409 || (r.s === 422 && r.j.error && r.j.error.code === 'not_supported');
        add('write', name, `POST /donations/${recId}/recurring · ${a}`, r, ok, r.s === 200 ? 'תעבוד (בדיקה בלבד, שום דבר לא השתנה)' : !P[a] && r.s === 403 ? 'חסום כמו שצריך – אין הרשאה' : r.s === 409 ? 'מותר, אבל לא במצב הנוכחי: ' + ((r.j.error || {}).message || '') : r.s === 422 ? 'ספק הסליקה לא מאפשר' : ''); }
    } finally { TEMP.delete(tok); }
    audit(req, k, 'הורצה בדיקת API מלאה'); res.json({ perms: P, results: out }); });
  const TYPES = ['donation.created', 'donation.paid', 'donation.failed', 'donation.updated', 'recurring.charged', 'recurring.failed', 'recurring.paused', 'recurring.resumed', 'recurring.changed', 'recurring.cancelled', 'recurring.missing', 'donation.refunded', 'donation.merged', 'donation.deleted'];
  function sample(t, cid, l) { if (t === 'ping') return { ping: true, message: 'GiveIL webhook test' };
    const rec = t.startsWith('recurring.'), now = new Date().toISOString();
    return { id: 0, sample: true, version: 0, campaign: { id: cid, external_id: l ? l.external_id || null : null, title: 'Sample', slug: 'sample' }, status: t === 'donation.failed' ? 'failed' : t === 'donation.created' ? 'pending' : t === 'donation.refunded' ? 'refunded' : t === 'donation.merged' ? 'merged' : 'paid', test: true,
      amount: rec ? 540 : 180, shown_amount: rec ? 540 : 180, currency: 'ILS', type: rec ? 'recurring' : 'one_time', installments: 1,
      recurring: rec ? { order_id: '1234567', state: t === 'recurring.cancelled' ? 'cancelled' : t === 'recurring.paused' ? 'paused' : t === 'recurring.missing' ? 'missing' : 'active', per_month: 45, months: 12, first_month_charged_at_signup: true, needs_new_card: t === 'recurring.failed', paused_at: t === 'recurring.paused' ? now : null, cancelled_at: t === 'recurring.cancelled' ? now : null, charged_when_cancelled: t === 'recurring.cancelled' ? 90 : null, amount_before_cancel: t === 'recurring.cancelled' ? 540 : null } : null,
      donor: { name: 'Sample Donor', phone: '0500000000', email: 'donor@example.org', id_number: '', anonymous: false }, dedication: null, ambassador: null, level: null, quantity: 1, parasha: null,
      payment: { provider: 'nedarim', method: 'card', reference: rec ? 'HK1234567' : '87654321', donor_paid_fee: 0 }, merged_into: t === 'donation.merged' ? 1 : null, params: { ref: 'CONTACT-1' }, created_at: now, paid_at: now, updated_at: now }; }

  return { event, snapshot, tick, urlOk, sign };
};
