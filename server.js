const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const cookieParser = require('cookie-parser');
const { db, DATA_DIR } = require('./lib/db');
const providers = require('./lib/providers');
const REC = require('./lib/recurring')(providers); // standing orders at every provider, behind one shape
const CUR = require('./lib/currency'), CURS = CUR.CODES, CSYM = CUR.sym;
const bw = n => (/^[A-Za-z]/.test(String(n)) ? '-' : '') + n;
// a provider whose order number is found later (Kesher: from the transaction): looked up once it is needed, then kept on the donation
async function recEnsure(d) { try { if (!d || !d.monthly || d.status !== 'paid' || REC.of(d)) return d; const A = REC.A[d.provider]; if (!A || !A.findId) return d;
  const c = db.prepare('SELECT provider FROM campaigns WHERE id=?').get(d.campaign_id), cfg = PV_(c && c.provider); if (cfg.type !== d.provider || !A.ready(cfg)) return d;
  const id = await A.findId({ cfg, d }); if (!id) return d; const m = J(d.meta || '{}'); m.rec = { id, found: new Date().toISOString() };
  db.prepare('UPDATE donations SET meta=? WHERE id=?').run(JSON.stringify(m), d.id); return db.prepare('SELECT * FROM donations WHERE id=?').get(d.id); } catch (e) { console.log('rec find', d && d.id, e.message); return d; } } // "ב-Grow", "בנדרים"

const app = express();
app.set('trust proxy', 1);
// ---- one public address: everything on giveil.com, never the raw railway.app host ----
const CANON = (() => { const b = (process.env.PUBLIC_URL || process.env.BASE_URL || '').replace(/\/$/, ''); return !b || /\.up\.railway\.app/i.test(b) ? 'https://giveil.com' : b; })();
const isRailHost = h => /\.up\.railway\.app$/i.test(String(h || '').split(':')[0]);
app.use((req, res, next) => { if (isRailHost(req.get('host')) && (req.method === 'GET' || req.method === 'HEAD') && process.env.RAILWAY_ENVIRONMENT) return res.redirect(301, CANON + req.originalUrl); next(); });
app.disable('x-powered-by');
// gzip everything except live streams (SSE must flush unbuffered)
app.use(require('compression')({ threshold: 1024, filter: (req, res) => !/\/stream$/.test(req.path) && !String(res.getHeader('Content-Type') || '').includes('event-stream') && require('compression').filter(req, res) }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin'); res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (process.env.RAILWAY_ENVIRONMENT) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  const embedOk = req.query && req.query.embed !== undefined && /^\/c\/[^/]+(\/[^/]+)?$/.test(req.path); // the donation form on an organization's own site
  if (!embedOk && !/^\/c\/[^/]+\/(widget|screen)/.test(req.path) && !req.path.startsWith('/pay/')) res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});
// the live streams open now, so an update can close them at once (the pages reconnect to the new server by themselves)
const STREAMS = new Set();
app.use((req, res, next) => { if (req.method === 'GET' && /\/stream$/.test(req.path)) { STREAMS.add(res); res.on('close', () => STREAMS.delete(res)); } next(); });
const mail = require('./lib/mail');
const CERT = require('./lib/cert');
const PARASHA = CERT.PARASHOT;
const TB = require('./lib/torahbook')(db);   // the living book: where each letter that was sold is written
const contract = require('./lib/contract');
const sumit = require('./lib/sumit');
app.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { if (req.url && req.url.startsWith('/pay/')) req.rawBody = buf.toString('utf8'); } }));
app.use(express.urlencoded({ extended: true, verify: (req, _res, buf) => { if (req.url && req.url.startsWith('/pay/')) req.rawBody = buf.toString('utf8'); } }));
app.use(cookieParser());
// cross-site write protection: a logged-in browser may only change things from our own pages
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || !req.path.startsWith('/api/') || !req.cookies.sid) return next();
  const o = req.get('origin'); if (!o) return next();
  try { const h = new URL(o).host; if (h === req.get('host') || h === req.get('x-forwarded-host') || (process.env.BASE_URL && h === new URL(process.env.BASE_URL).host) || h.replace(/^www\./, '') === String(req.get('host')).replace(/^www\./, '')) return next(); } catch { }
  logEvent('security.origin', { level: 'warn', ip: req.ip, msg: req.method + ' ' + req.path + ' ← ' + String(o).slice(0, 80) }); return bad(res, 'origin', 403);
});

// ---------- helpers ----------
const SECRET = process.env.SECRET || (() => { const f = path.join(DATA_DIR, 'secret.txt'); try { return fs.readFileSync(f, 'utf8'); } catch { const s = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(f, s); return s; } })();
const hmac = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
const sign = o => { const p = Buffer.from(JSON.stringify(o)).toString('base64url'); return p + '.' + hmac(p); };
const verify = t => { if (!t || typeof t !== 'string') return null; const [p, s] = t.split('.'); if (!p || !s) return null; const h = hmac(p); if (h.length !== s.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(s))) return null; try { const o = JSON.parse(Buffer.from(p, 'base64url')); return o.exp > Date.now() ? o : null; } catch { return null; } };
const hashPw = pw => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex'); };
const checkPw = (pw, h) => { const [salt, k] = (h || '').split(':'); if (!salt || !k || k.length !== 64) return false; try { return crypto.timingSafeEqual(Buffer.from(k, 'hex'), crypto.scryptSync(pw, salt, 32)); } catch { return false; } };
const J = s => { try { return JSON.parse(s || '{}'); } catch { return {}; } };
// ---------- processor secrets: AES-256-GCM at rest, only last 4 chars ever leave the server ----------
const DATA_KEYS = (() => { const ks = []; if (process.env.DATA_KEY) ks.push(crypto.createHash('sha256').update(process.env.DATA_KEY).digest()); const f = path.join(DATA_DIR, 'data.key'); let fk; try { fk = Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex'); } catch { } if (!fk || fk.length !== 32) { fk = crypto.randomBytes(32); try { fs.writeFileSync(f, fk.toString('hex'), { mode: 0o600 }); } catch { } } ks.push(fk); return ks; })();
const ENC = 'enc1:';
const encS = v => { const iv = crypto.randomBytes(12), ci = crypto.createCipheriv('aes-256-gcm', DATA_KEYS[0], iv); const e = Buffer.concat([ci.update(String(v), 'utf8'), ci.final()]); return ENC + Buffer.concat([iv, ci.getAuthTag(), e]).toString('base64'); };
const decS = v => { if (typeof v !== 'string' || !v.startsWith(ENC)) return v; const b = Buffer.from(v.slice(ENC.length), 'base64'); for (const k of DATA_KEYS) { try { const d = crypto.createDecipheriv('aes-256-gcm', k, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); } catch { } } return ''; };
const SECRET_KEYS = new Set(['apiPassword', 'apiKey', 'secretKey', 'secret', 'password', 'key', 'passp', 'token', 'sellerId', 'apiSecret', 'pw', ...Object.values(providers).flatMap(p => p.fields || []).filter(f => f.secret).map(f => f.k)]);
const MASK = '••••';
const isMasked = v => typeof v === 'string' && v.startsWith(MASK);
// a secret field, also of an extra provider kept beside the main one ("paypal.secret")
const isSec = k => SECRET_KEYS.has(k) || SECRET_KEYS.has(String(k).split('.').pop());
// read: decrypted provider config (used everywhere the server talks to a processor)
const PV_ = s => { const o = J(s); for (const k of Object.keys(o)) if (isSec(k)) o[k] = decS(o[k]); return o; };
// write: encrypt secret fields
const provEnc = o => { const r = { ...(o || {}) }; for (const k of Object.keys(r)) if (isSec(k) && r[k] && !String(r[k]).startsWith(ENC)) r[k] = encS(r[k]); return JSON.stringify(r); };
// a provider added beside the main one (PayPal for donors abroad): its fields are kept as "<type>.<field>" in the
// campaign's provider settings, and it handles only the methods the main provider does not offer
const EXTRA_TYPES = ['paypal'];
const extraCfg = (p, type) => { if (!EXTRA_TYPES.includes(type) || !p || p.type === type || String(p[type + '.on']) !== 'true') return null;
  const o = { type }; for (const k of Object.keys(p)) if (k.startsWith(type + '.') && k !== type + '.on') o[k.slice(type.length + 1)] = p[k]; return o; };
// the settings of the provider a donation was made with: the main one, or an extra one beside it
const cfgFor = (c, type) => { const p = PV_(c && c.provider); return !type || p.type === type ? p : extraCfg(p, type) || p; };
// out: mask secrets for the browser
const provMask = o => { const r = { ...(o || {}) }; for (const k of Object.keys(r)) if (isSec(k) && r[k]) { const s = String(r[k]); r[k] = MASK + (s.length > 6 ? s.slice(-4) : ''); } return r; };
try { const up = db.prepare('UPDATE campaigns SET provider=? WHERE id=?'); let n = 0; for (const r of db.prepare("SELECT id, provider FROM campaigns WHERE provider IS NOT NULL AND provider!='' AND provider!='{}'").all()) { const o = J(r.provider); if (Object.keys(o).some(k => SECRET_KEYS.has(k) && o[k] && !String(o[k]).startsWith(ENC))) { up.run(provEnc(o), r.id); n++; } } if (n) console.log('encrypted processor secrets in', n, 'campaigns'); } catch (e) { console.error('secret migration', e.message); }
const slugify = s => { const t = String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40); return t.length >= 2 ? t : 'p-' + crypto.randomBytes(2).toString('hex'); };
const base = req => (process.env.RAILWAY_ENVIRONMENT || process.env.BASE_URL || process.env.PUBLIC_URL) ? CANON : `${req.protocol}://${req.get('host')}`;
const bad = (res, m, c = 400) => res.status(c).json({ error: m });

// ---------- activity log (everything that moves on the site) ----------
db.exec("CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT DEFAULT (datetime('now')), type TEXT, level TEXT DEFAULT 'info', user_id INTEGER, campaign_id INTEGER, ip TEXT DEFAULT '', msg TEXT DEFAULT '', meta TEXT DEFAULT '{}')");
db.exec("CREATE TABLE IF NOT EXISTS visitors(vid TEXT PRIMARY KEY, first_at TEXT DEFAULT (datetime('now')), last_at TEXT DEFAULT (datetime('now')), src TEXT DEFAULT '', landing TEXT DEFAULT '', ref TEXT DEFAULT '', device TEXT DEFAULT '', ua TEXT DEFAULT '', ip TEXT DEFAULT '', uid INTEGER, stage INTEGER DEFAULT 1, pages INTEGER DEFAULT 0, acts INTEGER DEFAULT 0)");
db.exec("CREATE INDEX IF NOT EXISTS vis_last ON visitors(last_at)"); db.exec("CREATE INDEX IF NOT EXISTS vis_uid ON visitors(uid)");
db.exec("CREATE TABLE IF NOT EXISTS vev(id INTEGER PRIMARY KEY AUTOINCREMENT, vid TEXT, at TEXT DEFAULT (datetime('now')), type TEXT, label TEXT DEFAULT '', path TEXT DEFAULT '')");
db.exec("CREATE INDEX IF NOT EXISTS vev_vid ON vev(vid, id)");
db.exec("CREATE INDEX IF NOT EXISTS ev_type ON events(type, id)"); db.exec("CREATE INDEX IF NOT EXISTS ev_at ON events(at)");
for (const col of ["blocked INTEGER DEFAULT 0", "block_note TEXT DEFAULT ''", "tv INTEGER DEFAULT 0", "last_seen TEXT DEFAULT ''", "last_ip TEXT DEFAULT ''", "logins INTEGER DEFAULT 0"]) { try { db.exec('ALTER TABLE users ADD COLUMN ' + col); } catch { } }
try { db.exec('ALTER TABLE donations ADD COLUMN resumed_from INTEGER'); } catch { }
try { db.exec('ALTER TABLE donations ADD COLUMN likes INTEGER NOT NULL DEFAULT 0'); } catch { }
try { db.exec('ALTER TABLE donations ADD COLUMN reminded_at TEXT'); } catch { }
// What a donation adds to the totals people see (campaign, ambassador, group), when it is more than what it is counted at now:
// a standing order cancelled or lowered at Nedarim keeps what it showed, so a total on the page never goes down; the reports
// tell the counted sum and this gap apart. NULL = the same as amount.
try { db.exec('ALTER TABLE donations ADD COLUMN shown INTEGER'); } catch { }
// a donation paid in a currency other than the campaign's: one unit of its currency in the campaign's, on the day it was made. NULL = same currency
try { db.exec('ALTER TABLE donations ADD COLUMN fx REAL'); } catch { }
// the parameters on the link the donor came by (?ref=…&utm_campaign=…), kept for the organisation's own systems (API)
try { db.exec('ALTER TABLE donations ADD COLUMN params TEXT'); } catch { }
// the API for outside systems, installed further down; until then its events go nowhere
let API = { event() { } };
// ---- a donation's history: every change, written by the database itself on each update, so nothing that changes a donation can
// skip it - status, sum, kind, ambassador, reference, donor details, and each note as it was written (the note field keeps only the
// last one). Who did it: the person signed in to the admin when it was their action (don_actor, set for the request), else the system.
db.exec("CREATE TABLE IF NOT EXISTS donation_log(id INTEGER PRIMARY KEY AUTOINCREMENT, donation_id INTEGER, campaign_id INTEGER, at TEXT DEFAULT (datetime('now')), who TEXT, kind TEXT DEFAULT 'change', text TEXT)");
db.exec('CREATE INDEX IF NOT EXISTS donation_log_d ON donation_log(donation_id, id)');
db.exec('CREATE TABLE IF NOT EXISTS don_actor(k TEXT PRIMARY KEY, v TEXT)'); db.exec('DELETE FROM don_actor');
{ const ST = x => `CASE ${x}.status WHEN 'paid' THEN 'שולמה' WHEN 'pending' THEN 'ממתינה' WHEN 'failed' THEN 'נכשלה' WHEN 'refunded' THEN 'הוחזרה' WHEN 'cancelled' THEN 'בוטלה' WHEN 'recovered' THEN 'הושלמה בתרומה אחרת' ELSE ${x}.status END`;
  const KIND = x => `CASE WHEN ${x}.monthly=1 THEN 'הוראת קבע ' || ${x}.installments || ' חודשים' WHEN ${x}.installments>1 THEN ${x}.installments || ' תשלומים' ELSE 'חד-פעמית' END`;
  const CUR = x => `(CASE WHEN ${x}.currency='USD' THEN '$' ELSE '₪' END)`, M = (x, v) => `${CUR(x)} || printf('%,d', ${x}.${v})`, NL = 'char(10)';
  const TEAM = id => `COALESCE((SELECT name FROM teams WHERE id=${id}),'ללא שגריר')`, WHO = "(SELECT v FROM don_actor WHERE k='who')";
  db.exec('DROP TRIGGER IF EXISTS don_hist_u'); db.exec('DROP TRIGGER IF EXISTS don_hist_i'); db.exec('DROP TRIGGER IF EXISTS don_hist_d');
  db.exec(`CREATE TRIGGER don_hist_u AFTER UPDATE ON donations BEGIN INSERT INTO donation_log(donation_id,campaign_id,who,kind,text) SELECT NEW.id, NEW.campaign_id, ${WHO}, 'change', t FROM (SELECT rtrim(
    CASE WHEN OLD.status IS NOT NEW.status THEN 'הסטטוס: ' || ${ST('OLD')} || ' ← ' || ${ST('NEW')} || ${NL} ELSE '' END ||
    CASE WHEN OLD.amount IS NOT NEW.amount THEN 'הסכום: ' || ${M('OLD', 'amount')} || ' ← ' || ${M('NEW', 'amount')} || ${NL} ELSE '' END ||
    CASE WHEN OLD.monthly IS NOT NEW.monthly OR OLD.installments IS NOT NEW.installments THEN 'סוג התרומה: ' || ${KIND('OLD')} || ' ← ' || ${KIND('NEW')} || ${NL} ELSE '' END ||
    CASE WHEN OLD.team_id IS NOT NEW.team_id THEN 'השגריר: ' || ${TEAM('OLD.team_id')} || ' ← ' || ${TEAM('NEW.team_id')} || ${NL} ELSE '' END ||
    CASE WHEN OLD.ref IS NOT NEW.ref AND COALESCE(NEW.ref,'')<>'' THEN 'אסמכתא: ' || COALESCE(NULLIF(OLD.ref,''),'—') || ' ← ' || NEW.ref || ${NL} ELSE '' END ||
    CASE WHEN OLD.name IS NOT NEW.name THEN 'השם: ' || COALESCE(OLD.name,'') || ' ← ' || COALESCE(NEW.name,'') || ${NL} ELSE '' END ||
    CASE WHEN OLD.phone IS NOT NEW.phone OR OLD.email IS NOT NEW.email OR OLD.id_number IS NOT NEW.id_number THEN 'פרטי הקשר של התורם עודכנו' || ${NL} ELSE '' END ||
    CASE WHEN OLD.dedication IS NOT NEW.dedication THEN 'ההקדשה עודכנה' || ${NL} ELSE '' END ||
    CASE WHEN OLD.anonymous IS NOT NEW.anonymous THEN (CASE WHEN NEW.anonymous=1 THEN 'סומנה כאנונימית בדף' ELSE 'השם מוצג שוב בדף' END) || ${NL} ELSE '' END ||
    CASE WHEN OLD.paid_at IS NOT NEW.paid_at AND OLD.paid_at IS NOT NULL AND OLD.status IS NEW.status THEN 'תאריך התרומה שונה' || ${NL} ELSE '' END ||
    CASE WHEN OLD.reminded_at IS NOT NEW.reminded_at AND NEW.reminded_at IS NOT NULL THEN 'נשלחה לתורם תזכורת להשלים את התרומה' || ${NL} ELSE '' END ||
    CASE WHEN OLD.note IS NOT NEW.note AND COALESCE(NEW.note,'')<>'' THEN 'הערה: ' || NEW.note || ${NL} ELSE '' END, ${NL}) t) WHERE t<>''; END`);
  db.exec(`CREATE TRIGGER don_hist_i AFTER INSERT ON donations BEGIN INSERT INTO donation_log(donation_id,campaign_id,who,kind,text) VALUES(NEW.id, NEW.campaign_id, ${WHO}, 'new',
    CASE NEW.provider WHEN 'manual' THEN 'התרומה נוספה ידנית בניהול: ' WHEN 'import' THEN 'התרומה יובאה מקובץ: ' ELSE 'התורם התחיל תרומה בדף: ' END || ${M('NEW', 'amount')} || ', ' || ${KIND('NEW')} || CASE WHEN NEW.team_id IS NOT NULL THEN ', דרך ' || ${TEAM('NEW.team_id')} ELSE '' END); END`);
  db.exec(`CREATE TRIGGER don_hist_d AFTER DELETE ON donations BEGIN INSERT INTO donation_log(donation_id,campaign_id,who,kind,text) VALUES(OLD.id, OLD.campaign_id, ${WHO}, 'deleted', 'התרומה נמחקה (' || ${ST('OLD')} || ', ' || ${M('OLD', 'amount')} || ')'); END`); }
// the person behind the request's changes, until the current piece of work ends (cleared before any other request can run)
const ACT_SET = db.prepare("INSERT INTO don_actor(k,v) VALUES('who',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v"), ACT_CLR = db.prepare('DELETE FROM don_actor');
function actor(who) { ACT_SET.run(String(who || 'מנהל').slice(0, 60)); queueMicrotask(() => ACT_CLR.run()); }
const actorOf = u => u ? String(u.name || 'מנהל').trim() + (u.role === 'admin' ? ' (GiveIL)' : '') : 'מנהל';
const donLog = (d, text, who, kind = 'info') => { try { db.prepare('INSERT INTO donation_log(donation_id,campaign_id,who,kind,text) VALUES(?,?,?,?,?)').run(d.id, d.campaign_id, who || null, kind, String(text).slice(0, 1000)); } catch (e) { console.error('donation log', e.message); } };
// once: the history that can be told from what each donation already holds, for donations from before the log existed
try { if (!db.prepare("SELECT 1 FROM kv WHERE k='donlog_past'").get()) { const ins = db.prepare("INSERT INTO donation_log(donation_id,campaign_id,at,who,kind,text) VALUES(?,?,?,?,'past',?)"), nm = {}, uName = e => e ? (nm[e] ??= (db.prepare('SELECT name FROM users WHERE email=?').get(e) || {}).name || 'מנהל') : null, ts = v => v ? String(v).replace('T', ' ').slice(0, 19) : null;
  const cur = d => CSYM(d.currency), money = (d, v) => cur(d) + (+v || 0).toLocaleString('en-US');
  db.transaction(() => { for (const d of db.prepare("SELECT * FROM donations WHERE id NOT IN (SELECT donation_id FROM donation_log)").all()) { const m = J(d.meta), ev = [];
    ev.push([d.created, null, (d.provider === 'manual' ? 'התרומה נוספה ידנית בניהול: ' : d.provider === 'import' ? 'התרומה יובאה מקובץ: ' : 'התורם התחיל תרומה בדף: ') + money(d, (m.kevaOff || {}).prevAmount || d.amount)]);
    if (d.paid_at && (d.status === 'paid' || m.kevaOff)) ev.push([m.manualAt ? ts(m.manualAt) : d.paid_at, m.manualBy ? uName(m.manualBy) : null, m.manualBy ? 'סומנה כשולמה ידנית בניהול' : 'שולמה']);
    for (const e of m.kevaEdits || []) ev.push([ts(e.at), e.by, `הוראת הקבע שונתה בנדרים: ${money(d, e.from.per)} ← ${money(d, e.to.per)} לחודש, ${e.from.left} ← ${e.to.left} חיובים נשארו. נספרת ${money(d, e.from.amount)} ← ${money(d, e.to.amount)}`]);
    if (m.kevaLinked) ev.push([ts(m.kevaLinked.at), m.kevaLinked.by, `חוברה להוראת קבע #${m.kevaLinked.kevaId} בנדרים`]);
    if (m.kevaOff) ev.push([ts(m.kevaOff.at), m.kevaOff.by, m.kevaOff.act === 'freeze' ? 'הוראת הקבע הוקפאה בנדרים' : `הוראת הקבע בוטלה בנדרים. נגבו ${money(d, m.kevaOff.charged)} מתוך ${money(d, m.kevaOff.prevAmount)}`]);
    if (d.note) ev.push([null, null, 'הערה: ' + d.note]);
    let last = d.created; for (const [at, who, text] of ev) { const a = at || last; last = a > last ? a : last; ins.run(d.id, d.campaign_id, a, who, text); } }
    db.prepare("INSERT INTO kv(k,v) VALUES('donlog_past','1')").run(); })(); console.log('donation history: written from what the donations hold'); } } catch (e) { console.error('donation history past', e.message); }
// once: #1337 and #1342 are the same standing order (2689155), the first matched to it by mistake - both stay counted, as the
// organisation asked, and both say so plainly
try { if (!db.prepare("SELECT 1 FROM kv WHERE k='dup_1337'").get()) { const a = db.prepare('SELECT id,note,ref FROM donations WHERE id=1337').get(), b = db.prepare('SELECT id,note,ref FROM donations WHERE id=1342').get();
  if (a && b && a.ref === 'HK2689155' && b.ref === 'HK2689155') { ACT_SET0('המערכת (תיקון)'); const keep = n => String(n || '').trim();
    db.prepare('UPDATE donations SET note=? WHERE id=1337').run(('⚠ כפולה של #1342: אותה הוראת קבע בנדרים (2689155), אותה תורמת. התורמת פתחה את התרומה הזו ולא סיימה, ואז השלימה את #1342; הבדיקה האוטומטית חיברה בטעות את ההוראה גם לכאן. בנדרים יש הוראה אחת בלבד – ₪540 על 12 חודשים. התרומה נשארת בספירה בדף לבקשת העמותה. · ' + keep(a.note)).slice(0, 600));
    db.prepare('UPDATE donations SET note=? WHERE id=1342').run(('⚠ התרומה #1337 היא כפולה של זו: אותה הוראת קבע (2689155). זו התרומה האמיתית. · ' + keep(b.note)).slice(0, 600)); db.prepare('DELETE FROM don_actor').run(); }
  db.prepare("INSERT INTO kv(k,v) VALUES('dup_1337','1')").run(); } } catch (e) { console.error('dup 1337', e.message); }
function ACT_SET0(w) { db.prepare("INSERT INTO don_actor(k,v) VALUES('who',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(w); }
try { for (const d of db.prepare("SELECT id,amount,meta FROM donations WHERE shown IS NULL AND meta LIKE '%\"kevaOff\":{\"act\":\"cancel\"%'").all()) { const p = +(J(d.meta).kevaOff || {}).prevAmount || 0; if (!(p > d.amount || p > 0 && J(d.meta).kevaOff.charged === 0)) continue;
  const n0 = String(db.prepare('SELECT note FROM donations WHERE id=?').get(d.id).note || ''), sh = '₪' + p.toLocaleString('he-IL');
  const n1 = n0.replace(/; התרומה נספרת עכשיו ב-([^.]*)\.$/, `. בדוחות התרומה נספרת ב-$1; בדף הקמפיין ובמונים היא ממשיכה להופיע ב-${sh}.`).replace(/\. התרומה ירדה מהספירה \(הייתה [^)]*\)\.$/, `. בדוחות היא לא נספרת (נגבו ₪0); בדף הקמפיין ובמונים היא ממשיכה להופיע ב-${sh}.`);
  db.prepare('UPDATE donations SET shown=?, note=? WHERE id=?').run(p, n1, d.id); } } catch (e) { console.error('shown backfill', e.message); }
// selling letters in a Torah scroll: how many units this gift bought, where, and its certificate
try { db.exec("ALTER TABLE levels ADD COLUMN kind TEXT DEFAULT ''"); } catch { }
for (const col of ['qty INTEGER NOT NULL DEFAULT 1', 'parasha TEXT', 'ded_kind TEXT', 'cert_no INTEGER', 'cert_at TEXT'])
  try { db.exec('ALTER TABLE donations ADD COLUMN ' + col); } catch {}
// one heart per visitor per donation: the visitor id is the cookie the page already carries
db.exec('CREATE TABLE IF NOT EXISTS likes(donation_id INTEGER NOT NULL, vid TEXT NOT NULL, at TEXT NOT NULL DEFAULT (datetime(\'now\')), PRIMARY KEY(donation_id,vid))');
try { db.exec('CREATE INDEX IF NOT EXISTS d_team ON donations(team_id, status, test)'); db.exec('CREATE INDEX IF NOT EXISTS d_camp ON donations(campaign_id, status, test)'); db.exec('CREATE INDEX IF NOT EXISTS t_camp ON teams(campaign_id)'); db.exec('CREATE INDEX IF NOT EXISTS d_level ON donations(level_id, status, test)'); db.exec('CREATE INDEX IF NOT EXISTS d_team_amt ON donations(team_id, status, test, amount)'); db.exec('CREATE INDEX IF NOT EXISTS d_camp_amt ON donations(campaign_id, status, test, amount)'); db.exec('CREATE INDEX IF NOT EXISTS d_feed ON donations(campaign_id, status, test, paid_at)'); } catch { }
const EVT = db.prepare('INSERT INTO events(type,level,user_id,campaign_id,ip,msg,meta) VALUES(?,?,?,?,?,?,?)');
function logEvent(type, o = {}) { try { EVT.run(type, o.level || 'info', o.uid || null, o.cid || null, String(o.ip || '').slice(0, 64), String(o.msg || '').slice(0, 300), JSON.stringify(o.meta || {}).slice(0, 2000)); } catch { } if (NOTIFY_T[type]) setImmediate(() => adminNotify(type, o).catch(e => console.error('notify', e.message))); }
// ---- email to the platform owner on important events (super-admin → הגדרות → "עדכונים למייל") ----
const NOTIFY_T = { 'user.signup': '🆕 נרשמה עמותה חדשה', 'campaign.create': '📣 נפתח קמפיין חדש', 'campaign.status': '🔄 שינוי סטטוס קמפיין', 'contract.sign': '✍️ נחתם הסכם', 'billing.claim': '💰 עמותה דיווחה על תשלום', 'billing.paid': '💳 התקבל תשלום בכרטיס', 'billing.renew': '🔁 חידוש מנוי', 'lead.abandoned': '📞 התחילו הרשמה ועצרו באמצע', 'billing.quote': '📝 בקשת הצעת מחיר לקמפיין גדול', 'billing.big': '📈 קמפיין עבר את תקרת המחירון' };
const NOTIFY_DEF = { 'user.signup': true, 'campaign.create': true, 'campaign.status': true, 'contract.sign': true, 'billing.claim': true, 'billing.paid': true, 'billing.renew': false, 'lead.abandoned': true, 'billing.quote': true, 'billing.big': true };
async function adminNotify(type, o) {
  if (!mail.enabled()) return; const cfg = getKV('notify'); const on = { ...NOTIFY_DEF, ...(cfg.types || {}) };
  if (cfg.off || !on[type]) return; if (type === 'campaign.status' && !/→ (live|ended)/.test(o.msg || '')) return; // only going live / ending
  const to = String(cfg.email || '').split(/[,\s;]+/).filter(x => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
  const list = to.length ? to : db.prepare("SELECT email FROM users WHERE role='admin' AND blocked=0").all().map(r => r.email);
  if (!list.length) return null;
  const u = o.uid ? db.prepare('SELECT id,name,email,phone,org_name,org,org_number FROM users WHERE id=?').get(o.uid) : null;
  const c = o.cid ? db.prepare('SELECT id,title,slug,goal,status FROM campaigns WHERE id=?').get(o.cid) : null;
  const site = CANON; const e = mail.esc;
  const msg = String(o.msg || '').replace(/: test → live/, ': עלה לאוויר 🟢').replace(/: live → ended/, ': הסתיים').replace(/: (\w+) → (\w+)/, ': $1 ← $2');
  const rows = [['מה קרה', msg], u && ['עמותה', u.org_name || u.org || '—'], u?.org_number && ['מספר עמותה', u.org_number], u && ['איש קשר', `${u.name || ''} · ${u.email}${u.phone ? ' · ' + u.phone : ''}`], c && ['קמפיין', `${c.title} · יעד ₪${(+c.goal || 0).toLocaleString('he-IL')}`], ...(Array.isArray(o.rows) ? o.rows : [])].filter(Boolean);
  const body = `<table style="width:100%;border-collapse:collapse;font-size:15px">${rows.map(([k, v]) => `<tr><td style="padding:8px 0;color:#64748b;width:110px;vertical-align:top">${e(k)}</td><td style="padding:8px 0"><b>${e(v)}</b></td></tr>`).join('')}</table>
  <p style="margin-top:18px">${c ? `<a href="${site}/c/${encodeURIComponent(c.slug)}" style="margin-left:14px">לדף הקמפיין</a> <a href="${site}/app#/admin/camp/${c.id}" style="margin-left:14px">בדיקת תקינות</a>` : ''}${u ? `<a href="${site}/app#/admin/users">למשתמשים בניהול</a>` : ''}${type === 'lead.abandoned' ? `<a href="${site}/app#/admin/todo">לרשימה בניהול</a>` : ''}</p>`;
  const org = u ? (u.org_name || u.org || u.email) : String(o.subj || ''); const subject = `${NOTIFY_T[type]}${c || org ? ' – ' : ''}${c ? c.title + (org ? ' · ' + org : '') : org}`;
  return mail.send({ to: list, subject, html: mail.layout(NOTIFY_T[type], body, 'קיבלת את ההודעה כי את/ה מנהל/ת GiveIL. אפשר לשנות בניהול-על ← הגדרות ← עדכונים למייל.') });
}
const ev = (req, type, o = {}) => { if (!req.user?.imp) { vLink(req, req.user?.id); const vt = type === 'campaign.status' && /→ live/.test(o.msg || '') ? 'campaign.live' : type === 'campaign.create' ? type : null; if (vt) vEvent(req.cookies?.gv, vt, o.msg || ''); } return logEvent(type, { uid: req.user?.imp ? req.user.imp : req.user?.id, ip: req.ip, ...o, meta: { ...(o.meta || {}), ...(req.user?.imp ? { as: req.user.id } : {}) } }); };
setInterval(() => { try { db.prepare("DELETE FROM events WHERE at < datetime('now','-120 day')").run(); db.prepare("DELETE FROM vev WHERE at < datetime('now','-60 day')").run(); db.prepare("DELETE FROM visitors WHERE last_at < datetime('now','-60 day') AND uid IS NULL").run(); } catch { } }, 6 * 3600e3).unref();
const setSid = (res, uid, extra = {}) => { const tv = (db.prepare('SELECT tv FROM users WHERE id=?').get(uid) || {}).tv || 0; res.cookie('sid', sign({ uid, tv, exp: Date.now() + 90 * 864e5, ...extra }), { httpOnly: true, sameSite: 'lax', maxAge: 90 * 864e5, secure: !!process.env.RAILWAY_ENVIRONMENT }); };
const seen = new Map();
const user = req => {
  const s = verify(req.cookies.sid); if (!s) return null;
  const u = db.prepare('SELECT id,email,name,phone,org,role,org_verified,blocked,tv,parent_id,perms,acct FROM users WHERE id=?').get(s.uid);
  if (!u || u.blocked || (u.tv || 0) !== (s.tv || 0)) return null; // blocked users and sessions from before a password change are out
  if (u.parent_id) { // team member: acts inside the owner's account, limited by perms
    const o = db.prepare('SELECT id,blocked,org_verified,org,role,acct FROM users WHERE id=?').get(u.parent_id); if (!o || o.blocked) return null; u.acct = o.acct;
    u.oid = o.id; u.org_verified = o.org_verified; u.org = o.org; u.role = 'user'; u.sub = subPerms(u.perms);
  } else u.oid = u.id;
  delete u.parent_id; delete u.perms;
  const now = Date.now(); if (!(seen.get(u.id) > now - 60000)) { seen.set(u.id, now); try { db.prepare("UPDATE users SET last_seen=datetime('now'), last_ip=? WHERE id=?").run(String(req.ip || '').slice(0, 64), u.id); } catch { } }
  // a fundraising coordinator working inside one of his nonprofits: everything is that nonprofit's (campaigns, donors,
  // settings, billing, contract); `me` is the coordinator himself (his login, his name, his mail)
  if (s.ws && u.oid === u.id && u.role !== 'admin') { const o = db.prepare('SELECT id,blocked,org_verified,org FROM users WHERE id=? AND manager_id=?').get(s.ws, u.id);
    if (o && !o.blocked) { u.me = u.id; u.id = o.id; u.oid = o.id; u.org_verified = o.org_verified; u.org = o.org; u.acct = 'org'; u.ws = o.id; } }
  delete u.blocked; delete u.tv; if (s.imp) u.imp = s.imp; return u;
};
// ---- team members: which permission each authenticated API needs ('' = any member, missing = owner only) ----
const PERM_KEYS = ['edit', 'donations', 'teams', 'messages'];
const subPerms = s => { const o = J(s); return { camps: Array.isArray(o.camps) ? o.camps.map(Number).filter(Boolean) : 'all', ...Object.fromEntries(PERM_KEYS.map(k => [k, !!o[k]])) }; };
const SUB_RULES = [
  ['GET', /^\/api\/campaigns$/, ''], ['GET', /^\/api\/home$/, ''], ['GET', /^\/api\/campaigns\/\d+$/, ''], ['PUT', /^\/api\/campaigns\/\d+$/, 'edit'],
  ['GET', /^\/api\/campaigns\/\d+\/(channels|updates)$/, ''],
  ['POST|DELETE', /^\/api\/campaigns\/\d+\/updates(\/\d+)?$/, 'messages'],
  ['GET', /^\/api\/campaigns\/\d+\/donations$/, ''],
  ['GET|POST|PATCH|DELETE', /^\/api\/campaigns\/\d+\/(donations(\.xlsx|\.csv|\/import|\/bulk|\/\d+(\/keva)?)?|unfinished|clear-test|reconcile)$/, 'donations'],
  ['GET|POST|PUT|DELETE', /^\/api\/campaigns\/\d+\/(teams(\.xlsx|\/\d+)?|groups(\/\d+)?)$/, 'teams'],
  ['GET|POST', /^\/api\/campaigns\/\d+\/(recipients|messages|messages\/log|mail-preview|mail-test)$/, 'messages'], ['GET', /^\/api\/msg-channels$/, 'messages'],
  ['GET|POST|PUT|DELETE', /^\/api\/campaigns\/\d+\/events(\/\d+(\/(pledges(\.xlsx|\/\d+(\/show)?)?|screen|duplicate))?)?$/, 'donations'],
  ['GET|POST|PUT|DELETE', /^\/api\/campaigns\/\d+\/rewards(\/\d+)?$/, 'donations|teams'],
  ['GET', /^\/api\/campaigns\/\d+\/report\.xlsx$/, 'donations'], ['GET', /^\/api\/reports\/income\.xlsx$/, 'donations'],
  ['GET', /^\/api\/me\/bell$/, ''], ['POST', /^\/api\/me\/bell\/seen$/, ''],
  ['POST', /^\/api\/assist$/, ''], ['POST', /^\/api\/me\/password$/, ''], ['POST', /^\/api\/me\/logout-all$/, ''], ['PUT', /^\/api\/me$/, ''], ['POST', /^\/api\/upload$/, '']
];
const subAllowed = (u, method, p) => { const r = SUB_RULES.find(([m, re]) => m.split('|').includes(method) && re.test(p)); if (!r) return false; return !r[2] || r[2].split('|').some(k => u.sub[k]); };
const auth = (req, res, next) => { req.user = user(req); if (!req.user) return bad(res, 'auth', 401); if (req.user.sub && !subAllowed(req.user, req.method, req.path)) return bad(res, 'אין לך הרשאה לפעולה הזו. פנו למנהל החשבון בעמותה.', 403); next(); };
const subOut = (req, o) => { if (!req.user.sub || !o) return o; o.provider = { type: o.provider?.type || 'test' }; if (!req.user.sub.teams && Array.isArray(o.teams)) o.teams = o.teams.map(t => ({ ...t, phone: '', email: '', key: '' })); return o; };
const own = (req, res, next) => {
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(req.params.id);
  if (!c || (c.user_id !== req.user.oid && req.user.role !== 'admin')) return bad(res, 'not found', 404);
  if (req.user.sub && req.user.sub.camps !== 'all' && !req.user.sub.camps.includes(c.id)) return bad(res, 'not found', 404);
  req.c = c; next();
};

// SSE hub per campaign
const subs = new Map(); const sseIp = new Map();
let evHook = null; // set by lib/events.js: live donations also go to connected event screens
// Live updates go out in small batches: each viewer gets one write every quarter second instead of one per event, and a
// gift's campaign totals (stats: LAZY) are counted once per batch instead of once per gift. In a rush of gifts the page stays live.
const LAZY = Symbol('stats'), SSE_MS = 250, sseQ = new Map();
const flushSse = cid => {
  const q = sseQ.get(cid); sseQ.delete(cid); const set = subs.get(cid); if (!q || !set || !set.size) return;
  const st = {}; let msg = '';
  // in a flood (hundreds of gifts a second) a viewer gets the latest 25 gifts of each batch; the totals still count every gift,
  // and the full list is there on the next page load. Nobody reads 900 names a second, and a phone cannot download them.
  const dons = q.filter(x => x[0] === 'donation'), likes = q.filter(x => x[0] === 'like');
  const skip = new Set([...dons.slice(0, Math.max(0, dons.length - 25)), ...likes.slice(0, Math.max(0, likes.length - 25))]);
  for (const [ev, data] of q.filter(x => !skip.has(x))) {
    if (data && data.stats === LAZY) { const k = data.__test ? 1 : 0; if (!(k in st)) { const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(cid); st[k] = c ? stats(c, k) : null; } data.stats = st[k]; delete data.__test; }
    msg += `event: ${ev}\ndata: ${ev === 'started' ? '{}' : JSON.stringify(data)}\n\n`;
  }
  // a viewer that stopped reading (a phone on a weak signal) is let go once 1MB waits for it; its browser reconnects by itself
  for (const r of set) { try { if (r.writableLength > 1048576) { r.destroy(); set.delete(r); continue; } r.write(msg); } catch { } }
};
const queueSse = (cid, ev, data) => {
  const set = subs.get(cid); if (!set || !set.size) return;
  let q = sseQ.get(cid); if (!q) { q = []; sseQ.set(cid, q); setTimeout(() => flushSse(cid), SSE_MS); }
  if (ev === 'started' && q.some(x => x[0] === 'started')) return; // one "gift in progress" per batch is enough
  if (ev === 'viewers') { const i = q.findIndex(x => x[0] === 'viewers'); if (i >= 0) q.splice(i, 1); } // only the latest count matters
  q.push([ev, data]);
};
const emit = (cid, ev, data) => { if (ev !== 'viewers') { try { for (const [k, v] of pubCache) if (v.cid === cid) pubCache.delete(k); } catch { } } if (ev === 'donation' && data && data.donation && evHook) evHook(cid, data); queueSse(cid, ev, data); };
// the full ambassadors leaderboard is heavy: during a donation rush send it at most once every 2s per campaign
const teamTimers = new Map();
const emitTeams = (c, test) => { if (!subs.get(c.id)?.size || teamTimers.has(c.id)) return; teamTimers.set(c.id, setTimeout(() => { teamTimers.delete(c.id); try { const cc = db.prepare('SELECT * FROM campaigns WHERE id=?').get(c.id); if (cc) emit(c.id, 'refresh', { stats: stats(cc, test), teams: teamStats(cc, test) }); } catch { } }, 2000)); };

function stats(c, test) {
  const t = test ? 1 : 0;
  // the total shown never goes down when a standing order is cancelled or lowered (see "shown"); counted = what the donations add up to now
  const r = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(${SHOWN_AMT('')}),0) s, COALESCE(SUM(CASE WHEN status='paid' THEN ROUND(amount*COALESCE(fx,1)) ELSE 0 END),0) a, SUM(status='paid') pn FROM donations WHERE campaign_id=? AND ${SHOWN_IN('')} AND test=?`).get(c.id, t);
  const mult = 1; // multipliers removed from the product
  return { count: r.n, raised: r.s, total: Math.round(r.s * mult), goal: c.goal, bonus_goal: c.bonus_goal, multiplier: mult, pct: c.goal ? Math.min(999, Math.round(r.s * mult / c.goal * 1000) / 10) : 0, counted: Math.round(r.a), countedN: r.pn || 0 };
}
// a donation in the totals people see: paid, or a standing order cancelled before any charge (it showed, so it stays shown)
function SHOWN_IN(p) { return `(${p}status='paid' OR (${p}status='cancelled' AND ${p}shown IS NOT NULL))`; }
// in the campaign's own currency: a donation paid in another currency counts by the rate it was made at (fx)
function SHOWN_AMT(p) { return `ROUND(COALESCE(${p}shown,${p}amount)*COALESCE(${p}fx,1))`; }
const inCamp = d => Math.round((+d.amount || 0) * (+d.fx || 1));
function publicDonation(d) { return { id: d.id, name: d.anonymous ? '' : d.name, amount: d.amount, currency: d.currency, ...(d.fx && d.fx !== 1 ? { camp: inCamp(d) } : {}), dedication: d.dedication, team_id: d.team_id, anonymous: !!d.anonymous, created: d.paid_at || d.created, monthly: !!d.monthly, months: d.monthly && d.installments > 1 ? d.installments : undefined, likes: d.likes || 0 }; }
function markPaid(id, { ref = '', meta = {}, amount } = {}) {
  const d = db.prepare('SELECT * FROM donations WHERE id=?').get(id); if (!d) return null;
  if (d.status === 'paid') return d;
  if (!db.prepare('SELECT 1 FROM don_actor').get()) actor(meta.manualBy ? 'מנהל' : ({ nedarim: 'נדרים פלוס', meshulam: 'Grow', paypal: 'PayPal', test: 'מצב בדיקה', manual: 'ניהול' }[d.provider] || 'המערכת'));
  const verified = meta.verified === undefined ? 1 : (meta.verified ? 1 : 0);
  db.prepare("UPDATE donations SET status='paid', ref=?, meta=?, amount=COALESCE(?,amount), verified=?, paid_at=datetime('now') WHERE id=?").run(String(ref), JSON.stringify(meta).slice(0, 4000), amount || null, verified, id);
  const nd = db.prepare('SELECT * FROM donations WHERE id=?').get(id);
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id);
  emit(c.id, 'donation', { donation: publicDonation(nd), stats: LAZY, __test: nd.test }); emitTeams(c, nd.test);
  logEvent(nd.test ? 'donation.test' : 'donation.paid', { cid: c.id, msg: `${nd.name || 'ללא שם'}${nd.anonymous ? ' (אנונימי בדף)' : ''} ·₪${nd.amount}${nd.monthly ? ' (הו״ק)' : ''} · ${c.title}`, meta: { did: nd.id, provider: nd.provider } });
  if (nd.resumed_from) { db.prepare("UPDATE donations SET status='recovered' WHERE id=? AND status IN ('pending','failed')").run(nd.resumed_from); logEvent('donation.recovered', { cid: c.id, msg: `${nd.name} · ₪${nd.amount} · ${c.title}`, meta: { did: nd.id, from: nd.resumed_from } }); }
  if (nd.parasha && nd.level_id) { try {
    const lv = db.prepare('SELECT kind FROM levels WHERE id=?').get(nd.level_id);
    const twin = lv && lv.kind === 'portion' && db.prepare("SELECT d.id, d.name FROM donations d JOIN levels l ON l.id=d.level_id WHERE d.campaign_id=? AND d.test=? AND d.status='paid' AND l.kind='portion' AND d.parasha=? AND d.id!=? ORDER BY d.id LIMIT 1").get(c.id, nd.test, nd.parasha, nd.id);
    if (twin) { db.prepare('UPDATE donations SET note=? WHERE id=?').run(`⚠ פרשת ${nd.parasha} כבר נרכשה בתרומה #${twin.id} (${twin.name || ''}). צרו קשר עם התורם כדי לבחור פרשה אחרת או להחזיר את התרומה.`.slice(0, 300), nd.id); logEvent('torah.conflict', { level: 'warn', cid: c.id, msg: `פרשת ${nd.parasha} נרכשה פעמיים (#${twin.id}, #${nd.id}) · ${c.title}`, meta: { did: nd.id } }); }
  } catch { } }
  // the gift is written into the book before the certificate goes out, so the certificate can say where
  if (nd.level_id && TORAH(c).on) { try {
    const rs = TB.assign(c, nd);
    if (rs && rs.length) emit(c.id, 'torah', { marks: rs.map(([p, l]) => [p, l, nd.id]), who: { [nd.id]: [nd.anonymous ? '' : String(nd.name || '').slice(0, 60), [nd.ded_kind, nd.dedication].filter(Boolean).join(' ').slice(0, 120), nd.tname || '', nd.paid_at] } });
  } catch (e) { logEvent('torah.place', { level: 'warn', cid: c.id, msg: String(e?.message || e).slice(0, 200), meta: { did: nd.id } }); } }
  if (!nd.test) setImmediate(() => { try { bigOvershoot(c); } catch { } });
  thankMail(c, nd).catch(() => { });
  thankSms(c, nd).catch(() => { });
  ownerNotify(c, nd).catch(e => console.error('ownerNotify', e.message));
  certMail(c, nd).catch(e => logEvent('cert.error', { level: 'warn', cid: c.id, msg: String(e?.message || e).slice(0, 200) }));
  ambassadorFlow(c, nd).catch(e => logEvent('wa.error', { level: 'warn', cid: c.id, msg: String(e?.message || e).slice(0, 200) }));
  return nd;
}
// ---- the organisation's own updates: a mail when a donation comes in, when a new donor appears, and so on ----
try { db.exec("CREATE TABLE IF NOT EXISTS org_notify(org INTEGER PRIMARY KEY, cfg TEXT DEFAULT '{}')"); } catch { }
const CN_DEF = { donation: false, donor: false, monthly: false, big: 0, goal: true, daily: false, to: '' };
const CN_LABEL = { donation: 'תרומה חדשה', donor: 'תורם חדש', monthly: 'הוראת קבע חדשה', big: 'תרומה גדולה', goal: 'חצי מהיעד והיעד כולו', daily: 'סיכום יומי' };
const ADDR_OK = x => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x);
const orgNotify = oid => ({ ...CN_DEF, ...J((db.prepare('SELECT cfg FROM org_notify WHERE org=?').get(oid) || {}).cfg) });
// a nonprofit run from a coordinator's account has no address of its own: its mail goes to the coordinator
const OWNER_MAIL_Q = 'SELECT COALESCE(NULLIF(u.email,\'\'), m.email) email FROM users u LEFT JOIN users m ON m.id=u.manager_id WHERE u.id=?';
const mailOf = id => (db.prepare(OWNER_MAIL_Q).get(id) || {}).email || '';
const cnTo = (c, cfg) => { const list = String(cfg.to || '').split(/[,;\s]+/).filter(ADDR_OK).slice(0, 5); if (list.length) return list; const o = db.prepare(OWNER_MAIL_Q).get(c.user_id); return o && o.email ? [o.email] : []; };
const cnSent = new Map();   // campaign → times of the last mails, so a busy hour cannot flood an inbox
async function ownerNotify(c, d) {
  if (d.test || !mail.enabled()) return; const cfg = orgNotify(c.user_id); const why = [];
  if (cfg.donation) why.push('donation');
  if (cfg.monthly && d.monthly) why.push('monthly');
  if (+cfg.big > 0 && inCamp(d) >= +cfg.big) why.push('big');
  if (cfg.donor) { const k = db.prepare(`SELECT ${donKey} k FROM donations d WHERE d.id=?`).get(d.id).k; const n = db.prepare(`SELECT COUNT(*) n FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE c.user_id=? AND d.status='paid' AND d.test=0 AND ${donKey}=?`).get(c.user_id, k).n; if (n === 1) why.push('donor'); }
  const st = stats(c, false), goal = +c.goal || 0, before = (+st.total || 0) - inCamp(d); let mile = 0;
  if (cfg.goal && goal > 0) for (const m of [1, 0.5]) if (before < goal * m && st.total >= goal * m) { mile = m; break; }
  if (!why.length && !mile) return;
  const to = cnTo(c, cfg); if (!to.length) return;
  const now = Date.now(), log = (cnSent.get(c.id) || []).filter(t => now - t < 3600e3); const CAP = 30;
  if (!mile && log.length >= CAP) return; log.push(now); cnSent.set(c.id, log);
  const cs = CSYM(c.currency), money0 = v => cs + Math.round(+v || 0).toLocaleString('en-US'), B = process.env.BASE_URL || '', e = mail.esc;
  // the donation is told in the currency it was paid in; the campaign's totals in the campaign's own
  const money = v => v === d.amount && d.currency && d.currency !== (c.currency || 'ILS') ? CSYM(d.currency) + Math.round(+v || 0).toLocaleString('en-US') + ` (${money0(inCamp(d))})` : money0(v);
  const subject = mile ? (mile === 1 ? `הגעתם ליעד! ${c.title}` : `חצי מהיעד מאחוריכם: ${c.title}`) : `${why.includes('donor') ? 'תורם חדש' : why.includes('big') ? 'תרומה גדולה' : why.includes('monthly') ? 'הוראת קבע חדשה' : 'תרומה חדשה'}: ${money(d.amount)} מ${d.name || 'תורם'}`;
  const rows = [['תורם', d.name || 'ללא שם'], ['סכום', money(d.amount) + (d.monthly ? ' בהוראת קבע' : '')], d.phone ? ['טלפון', d.phone] : null, d.email ? ['מייל', d.email] : null, d.dedication ? ['הקדשה', [d.ded_kind, d.dedication].filter(Boolean).join(' ')] : null, ['נאסף עד עכשיו', `${money(st.total)}${goal ? ` מתוך ${money(goal)} (${st.pct}%)` : ''}`]].filter(Boolean);
  const html = mail.layout(mile ? (mile === 1 ? 'הגעתם ליעד' : 'חצי מהיעד מאחוריכם') : 'תרומה חדשה נכנסה', `<p style="margin:0 0 12px">${e(c.title)}</p><table style="border-collapse:collapse;width:100%">${rows.map(([a, b]) => `<tr><td style="padding:7px 0;color:#78716c;width:120px">${e(a)}</td><td style="padding:7px 0;font-weight:bold">${e(b)}</td></tr>`).join('')}</table>${log.length === CAP ? '<p style="margin:14px 0 0;color:#78716c">נכנסות הרבה תרומות עכשיו, אז עצרנו את המיילים לשעה הקרובה. הכול מופיע בסקירת הקמפיין.</p>' : ''}<p style="margin:16px 0 0"><a href="${B}/app#/c/${c.id}/donations">לכל התרומות</a></p>`, `קיבלתם את העדכון כי הפעלתם עדכונים במייל בהגדרות החשבון. <a href="${B}/app#/account?t=upd">לשינוי</a>`);
  for (const t of to) await mail.send({ to: t, subject, html }).catch(() => { });
}
// the daily summary: once an evening, only for campaigns that asked for it and had a day worth telling
async function ownerDaily() {
  if (!mail.enabled()) return; const il = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' })); if (il.getHours() !== 20 || il.getDay() === 5 || il.getDay() === 6) return;
  const day = `${il.getFullYear()}-${String(il.getMonth() + 1).padStart(2, '0')}-${String(il.getDate()).padStart(2, '0')}`; const seen = getKV('cnDaily'); if (seen.day === day) return; setKV('cnDaily', { day });
  for (const r of db.prepare('SELECT org FROM org_notify').all()) { try {
    const cfg = orgNotify(r.org); if (!cfg.daily) continue; const B = process.env.BASE_URL || '', rows = []; let sum = 0, n = 0;
    for (const c of db.prepare("SELECT * FROM campaigns WHERE user_id=? AND status='live'").all(r.org)) {
      const t = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) s FROM donations WHERE campaign_id=? AND test=0 AND status='paid' AND paid_at >= datetime('now','-24 hours')").get(c.id); if (!t.n) continue;
      const st = stats(c, false), cs = CSYM(c.currency), money = v => cs + Math.round(+v || 0).toLocaleString('en-US'); sum += t.s; n += t.n;
      rows.push(`<tr><td style="padding:10px 0;border-top:1px solid #e7e5e4"><b>${mail.esc(c.title)}</b><br><span style="color:#78716c">${money(t.s)} ב-${t.n} תרומות היום · נאסף עד עכשיו ${money(st.total)}${+c.goal ? ` מתוך ${money(c.goal)} (${st.pct}%)` : ''}</span></td><td style="padding:10px 0;border-top:1px solid #e7e5e4;text-align:left"><a href="${B}/app#/c/${c.id}/overview">לסקירה</a></td></tr>`);
    }
    if (!rows.length) continue; const o = db.prepare('SELECT email FROM users WHERE id=?').get(r.org) || {};
    const html = mail.layout('סיכום היום', `<p style="font-size:26px;font-weight:bold;margin:0">₪${Math.round(sum).toLocaleString('en-US')}</p><p style="margin:2px 0 14px;color:#78716c">ב-${n} תרומות ב-24 השעות האחרונות</p><table style="border-collapse:collapse;width:100%">${rows.join('')}</table>`, `קיבלתם את הסיכום כי הפעלתם אותו בהגדרות החשבון. <a href="${B}/app#/account?t=upd">לשינוי</a>`);
    for (const to of cnTo({ user_id: r.org }, cfg)) await mail.send({ to, subject: `סיכום היום: ₪${Math.round(sum).toLocaleString('en-US')} ב-${n} תרומות`, html }).catch(() => { });
  } catch (e) { console.error('ownerDaily', e.message); } }
}
setInterval(() => ownerDaily().catch(() => { }), 20 * 60e3).unref();
// Torah-scroll settings of a campaign, with every default filled in
const TORAH = c => { const t = J(c.settings).torah || {}; return { on: !!t.on, scroll: t.scroll || '', org: t.org || '', signer: t.signer || '', signerRole: t.signerRole || '', blessing: t.blessing || '', book: t.book === true, color: /^#[0-9a-f]{6}$/i.test(t.color || '') ? t.color : '', logo: t.logo || '', parasha: !!t.parasha, cert: t.cert !== false,
  // the second button under "תרמו עכשיו": the nonprofit writes it and picks what it buys
  cta: t.cta !== false, ctaText: String(t.ctaText || '').slice(0, 60),
  ctaKind: ['letter', 'word', 'verse', 'portion', 'column', 'sheet'].includes(t.ctaKind) ? t.ctaKind : 'letter',
  totals: { letter: 304805, word: 79976, verse: 5845, portion: 54, column: 248, sheet: 62, ...(t.totals || {}) } }; };
// Which whole portions are already gone. A portion is taken once it is paid for, and held for 20
// minutes from the moment someone starts paying for it, so two buyers can never land on the same one.
// Letters, words and verses never take a portion: a portion holds thousands of them.
function takenParashot(c, test) {
  return db.prepare(`SELECT DISTINCT d.parasha p FROM donations d JOIN levels l ON l.id=d.level_id
    WHERE d.campaign_id=? AND d.test=? AND l.kind='portion' AND d.parasha IS NOT NULL AND d.parasha<>''
      AND (d.status='paid' OR (d.status='pending' AND d.created > datetime('now','-20 minutes')))`)
    .all(c.id, test ? 1 : 0).map(r => r.p);
}
const certNo = (c, d) => { if (d.cert_no) return d.cert_no; const n = (db.prepare("SELECT COALESCE(MAX(cert_no),0) m FROM donations WHERE campaign_id=?").get(c.id).m || 0) + 1; db.prepare('UPDATE donations SET cert_no=?, cert_at=datetime(\'now\') WHERE id=?').run(n, d.id); d.cert_no = n; return n; };
function certData(c, d) {
  const t = TORAH(c), lv = d.level_id ? db.prepare('SELECT name,kind FROM levels WHERE id=?').get(d.level_id) : null;
  const owner = db.prepare('SELECT org_name,org FROM users WHERE id=?').get(c.user_id) || {};
  return {
    org: t.org || owner.org_name || owner.org || '', scroll: t.scroll, donor: d.name || 'ידידנו', kind: (lv && lv.kind) || 'letter',
    qty: Math.max(1, +d.qty || 1), unitName: lv && lv.name, dedication: [d.ded_kind, d.dedication].filter(Boolean).join(' '),
    parasha: d.parasha || '', places: t.book ? (() => { try { return TB.placesOf(d.id); } catch { return null; } })() : null, tname: t.book ? d.tname || '' : '', no: String(certNo(c, d)).padStart(4, '0'), date: CERT.hebDate(new Date(String(d.paid_at || '').replace(' ', 'T') + 'Z')),
    signer: t.signer, signerRole: t.signerRole, blessing: t.blessing, logo: t.logo || c.logo || '', color: t.color,
    campaign: (process.env.BASE_URL || '') + '/c/' + c.slug, home: process.env.BASE_URL || '',
  };
}
async function certMail(c, d) {
  const t = TORAH(c); if (!t.on || !t.cert || !mail.enabled() || !d.email || d.test) return;
  const o = certData(c, d), url = (process.env.BASE_URL || '') + '/cert/' + d.token;
  const owner = db.prepare(OWNER_MAIL_Q).get(c.user_id) || {};
  // friends who get the WhatsApp message land on the campaign page, where they can write their own name in the book
  const wa = o.campaign && /^https?:/.test(o.campaign) ? `https://wa.me/?text=${encodeURIComponent(CERT.shareText(o))}` : '';
  const html = `<!doctype html><html dir="rtl" lang="he"><body style="margin:0;background:#f4f4f9;padding:22px 10px;font-family:Heebo,Arial,sans-serif">
   <div style="max-width:620px;margin:0 auto">
    <p style="font-size:16px;line-height:1.7;color:#14172b;margin:0 0 16px">שלום ${mail.esc(d.name || '')}, תודה רבה. זו תעודת ההקדשה שלך. היא שלך לשמור, להדפיס ולשלוח.</p>
    ${CERT.certificate(o)}
    ${wa ? `<p style="text-align:center;margin:22px 0 0"><a href="${wa}" style="background:#25d366;color:#fff;text-decoration:none;padding:15px 30px;border-radius:999px;display:inline-block;font-weight:800;font-size:16px">שתפו בוואטסאפ, שגם חברים יקדישו</a></p>` : ''}
    <p style="text-align:center;margin:12px 0 6px"><a href="${url}" style="background:#fff;color:#14172b;border:1px solid #e3e2ee;text-decoration:none;padding:12px 26px;border-radius:999px;display:inline-block;font-weight:700;font-size:15px">לתעודה המלאה, להדפסה או ל-PDF</a></p>
    <p style="text-align:center;font-size:13px;color:#6b6762">${mail.esc(o.org)}</p>
   </div></body></html>`;
  await mailFor(c, { to: d.email, subject: `תעודת רכישה — ${o.org || c.title}`, html, replyTo: owner.email });
  logEvent('cert.sent', { cid: c.id, msg: `תעודה ${o.no} נשלחה ל${d.name || ''}`, meta: { did: d.id } });
}
// ---- every message a campaign sends is counted, so the platform sees what each campaign costs it ----
db.exec(`CREATE TABLE IF NOT EXISTS msg_usage(campaign_id INTEGER, ch TEXT, day TEXT, n INTEGER DEFAULT 0, units INTEGER DEFAULT 0, PRIMARY KEY(campaign_id,ch,day));
CREATE TABLE IF NOT EXISTS sms_packs(id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER, qty INTEGER, source TEXT DEFAULT 'paid', payment_id INTEGER, price REAL DEFAULT 0, created TEXT DEFAULT (datetime('now')));`);
const countMsg = (cid, ch, n = 1, units = n) => { try { if (cid) db.prepare("INSERT INTO msg_usage(campaign_id,ch,day,n,units) VALUES(?,?,date('now'),?,?) ON CONFLICT(campaign_id,ch,day) DO UPDATE SET n=n+excluded.n, units=units+excluded.units").run(cid, ch, n, units); } catch (e) { console.error('countMsg', e.message); } };
// one SMS holds 70 Hebrew characters (160 plain Latin); a longer text is billed as several parts of 67 (153)
const smsUnits = t => { const s = String(t || ''), plain = /^[\x20-\x7E\n\r]*$/.test(s), one = plain ? 160 : 70, part = plain ? 153 : 67; return s.length <= one ? 1 : Math.ceil(s.length / part); };
const usedOf = (cid, ch) => db.prepare('SELECT COALESCE(SUM(n),0) n, COALESCE(SUM(units),0) u FROM msg_usage WHERE campaign_id=? AND ch=?').get(cid, ch);
// SMS allowance: the packs the campaign bought (or was given). A campaign we opened by hand before packs existed gets one pack's worth.
for (const col of ['user_id INTEGER']) { try { db.exec('ALTER TABLE sms_packs ADD COLUMN ' + col); } catch { } }
try { db.exec('UPDATE sms_packs SET user_id=(SELECT user_id FROM campaigns WHERE campaigns.id=sms_packs.campaign_id) WHERE user_id IS NULL AND campaign_id IS NOT NULL'); } catch { }
try { db.exec('ALTER TABLE payments ADD COLUMN qty INTEGER DEFAULT 0'); } catch { }
// usage that belongs to the organisation and not to one campaign (mailing to all donors) is kept under campaign_id = -organisation
const orgSms = uid => {
  const packs = db.prepare('SELECT COALESCE(SUM(qty),0) q, COUNT(*) k FROM sms_packs WHERE user_id=?').get(uid); const sub = subOn(uid);
  // a campaign we opened by hand before packs existed is worth one basic pack, never unlimited
  const byHand = !packs.k && !sub && db.prepare('SELECT settings FROM campaigns WHERE user_id=?').all(uid).some(r => (J(r.settings).msg || {}).sms === true);
  const quota = packs.k ? packs.q : (byHand ? pricing().smsPackQty : 0);
  const used = db.prepare("SELECT COALESCE(SUM(m.units),0) u FROM msg_usage m LEFT JOIN campaigns c ON c.id=m.campaign_id WHERE m.ch='sms' AND (c.user_id=? OR m.campaign_id=?)").get(uid, -uid).u; const packLeft = Math.max(0, quota - used);
  const mQuota = sub ? pricing().subSmsQty : 0; const mUsed = sub ? db.prepare("SELECT COALESCE(SUM(m.units),0) u FROM msg_usage m LEFT JOIN campaigns c ON c.id=m.campaign_id WHERE m.ch='smsm' AND (c.user_id=? OR m.campaign_id=?) AND m.day>=date('now','start of month')").get(uid, -uid).u : 0; const mLeft = Math.max(0, mQuota - mUsed);
  return { quota, used, packLeft, packs: packs.k, sub, monthQuota: mQuota, monthUsed: mUsed, monthLeft: mLeft, left: packLeft + mLeft, open: sub || packs.k > 0 || byHand };
};
const smsState = c => orgSms(c.user_id);
// mailing to all the organisation's donors: a monthly ceiling that comes with the subscription
const orgMail = uid => { const cap = pricing().subMailCap; const used = db.prepare("SELECT COALESCE(SUM(n),0) n FROM msg_usage WHERE campaign_id=? AND ch='email' AND day>=date('now','start of month')").get(-uid).n; return { cap, used, left: cap ? Math.max(0, cap - used) : Infinity }; };
const mailState = c => { const cap = pricing().mailCap, used = usedOf(c.id, 'email').n; return { cap, used, left: cap ? Math.max(0, cap - used) : Infinity }; };
// the one way a campaign sends an SMS: allowance checked, message sent, parts counted.
// Every SMS carries a way to stop them (the law asks it of advertising, and we do it for all), and nobody who asked to stop gets one.
async function smsFor(c, phone, text, opt = {}) {
  if (optedOut(c.user_id, { phone })) return false;
  // a service message (a thank-you, an ambassador's link or update) goes without the removal line; anything else gets a short one
  if (!opt.svc && !/להסרה/.test(text)) text = `${String(text).trimEnd()}\nלהסרה: ${bareUrl(unsubUrl(c.user_id, { phone }))}`;
  const u = smsUnits(text), st = smsState(c); const from = st.monthLeft >= u ? 'smsm' : st.packLeft >= u ? 'sms' : ''; if (!from) throw new Error(st.sub ? 'החבילה החודשית של המנוי נגמרה' : 'חבילת ה-SMS נגמרה'); countMsg(c.id, from, 1, u); try { await sendSms(getKV('msg').sms || {}, phone, text); } catch (e) { countMsg(c.id, from, -1, -u); throw e; } return true; }
const mailFor = async (c, opts) => { const o = await mail.send(opts); if (o && o.ok) countMsg(c.id, 'email', 1, 1); return o; };
// ---- what a donor gets by itself after a donation: the campaign chooses mail and/or SMS ----
// written to fit one SMS (70 characters) with ordinary names and sums
const AUTO_SMS0 = '{name}, תודה על תרומתך {amount} ל{campaign}!';
const AMB_SMS0 = { ambWelcomeSmsText: '{name}, הקישור שלך ל{campaign}: {link}', ambDonSmsText: '{donor} תרם/ה {amount} דרכך! גייסת {raised} מ-{count} תורמים' };
const smsClean = t => String(t).replace(/[\u2600-\u27BF\u{1F300}-\u{1FAFF}\uFE0F]/gu, '').replace(/[ \t]{2,}/g, ' ').trim().slice(0, 600);
const autoOf = c => { const a = J(c.settings).auto || {}; return { email: a.email !== false, sms: !!a.sms, smsText: (a.smsText && String(a.smsText).trim()) || AUTO_SMS0, smsMin: Math.max(0, Math.round(+a.smsMin || 0)), smsSkipMail: !!a.smsSkipMail, ambWelcomeMail: a.ambWelcomeMail !== false, ambDonMail: a.ambDonMail !== false, ambWelcomeSms: !!a.ambWelcomeSms, ambDonSms: !!a.ambDonSms, ambWelcomeSmsText: (a.ambWelcomeSmsText && String(a.ambWelcomeSmsText).trim()) || AMB_SMS0.ambWelcomeSmsText, ambDonSmsText: (a.ambDonSmsText && String(a.ambDonSmsText).trim()) || AMB_SMS0.ambDonSmsText }; };
async function thankSms(c, d) {
  const a = autoOf(c); if (!a.sms || d.test || !chOn(c, 'sms')) return;
  const ph = String(d.phone || '').replace(/[^\d+]/g, ''); if (ph.replace(/\D/g, '').length < 9) return;
  if (d.amount < a.smsMin) return; if (a.smsSkipMail && a.email && d.email && mail.enabled()) return;
  const text = waFill(a.smsText, { name: first(d.name), fullname: d.name || '', amount: nis(d.amount, d.currency ? d : c), campaign: smsName(c), link: bareUrl(`${SITE()}/c/${c.slug}`) }).replace(/[☀-➿\u{1F300}-\u{1FAFF}️]/gu, '').replace(/[ \t]{2,}/g, ' ').trim().slice(0, 600);
  try { await smsFor(c, ph, text, { svc: true }); donLog(d, 'נשלח לתורם SMS תודה'); logEvent('sms.sent', { cid: c.id, msg: `תודה לתורם → ${ph.slice(0, 4)}…${ph.slice(-3)}`, meta: { did: d.id } }); }
  catch (e) { donLog(d, 'SMS התודה לא נשלח: ' + e.message); logEvent('sms.error', { level: 'warn', cid: c.id, msg: `תודה לתורם: ${e.message}`.slice(0, 200), meta: { did: d.id } }); }
}
async function thankMail(c, d) {
  if (!mail.enabled() || !d.email || d.test || !autoOf(c).email) return;
  const owner = db.prepare(OWNER_MAIL_Q).get(c.user_id) || {};
  // a standing order needs its months, its meta and its date, so the mail says per month, how many months and the next charge
  const r = { name: d.name, amount: d.amount, currency: d.currency, email: d.email, link: '/c/' + c.slug, monthly: d.monthly, installments: d.installments, meta: d.meta, created: d.created };
  const { subject, html } = renderMail(c, 'thanks', r, process.env.BASE_URL || '');
  try { await mailFor(c, { to: d.email, subject, html, replyTo: owner.email }); donLog(d, 'נשלח לתורם מייל תודה'); } catch (e) { donLog(d, 'מייל התודה לא נשלח: ' + e.message); throw e; }
}
function teamStats(c, test) {
  return db.prepare(`SELECT t.id,t.slug,t.name,t.goal,t.photo,t.descr,t.group_id, COUNT(d.id) n, COALESCE(SUM(${SHOWN_AMT('d.')}),0) s FROM teams t LEFT JOIN donations d ON d.team_id=t.id AND ${SHOWN_IN('d.')} AND d.test=? WHERE t.campaign_id=? GROUP BY t.id ORDER BY s DESC, t.pos, t.id`).all(test ? 1 : 0, c.id).map(t => ({ ...t, total: Math.round(t.s) }));
}
// groups of ambassadors: a group's total and donation count are the sums over the ambassadors in it
const groupsOf = c => db.prepare('SELECT id,name,goal,photo,descr,pos FROM team_groups WHERE campaign_id=? ORDER BY pos,id').all(c.id);
function groupStats(c, test, ts) {
  const gs = groupsOf(c); if (!gs.length) return [];
  ts = ts || teamStats(c, test);
  return gs.map(g => { const m = ts.filter(t => t.group_id === g.id); return { ...g, total: m.reduce((a, t) => a + t.total, 0), n: m.reduce((a, t) => a + t.n, 0), members: m.length }; })
    .sort((a, b) => b.total - a.total || a.pos - b.pos || a.id - b.id);
}
const groupIdIn = (c, v) => { const g = +v || 0; return g && db.prepare('SELECT 1 FROM team_groups WHERE id=? AND campaign_id=?').get(g, c.id) ? g : null; };
const isTest = c => c.status !== 'live' && c.status !== 'ended';
// a campaign is over when it was marked ended, or when a live campaign's end time (Israel time) has passed
// an ended campaign the manager chose to keep open: the end banner and the fireworks show, and donations still come in, to the
// same total and ambassadors. A one-time plan's campaign stays on the air no longer than its plan, open or not.
const openAfterEnd = c => { const e = J(c.settings).end || {}; if (!e.keepOpen || c.status === 'draft' || c.status === 'test') return false; const L = campLimit(c); return !(L && L.live && ilLocal(Date.now()) > L.maxEnd); };
const isEnded = c => { if (c.status === 'ended') return true; if (c.status !== 'live' || !c.end_at) return false; const u = ilToUtc(c.end_at); return !!u && Date.parse(u.replace(' ', 'T') + 'Z') <= Date.now(); };
// payment methods offered on the public page: main provider ("card") + optional app links (bit / paybox)
// what the campaign's processor can actually do (test mode can do everything): standing orders, instalments, currency
const provOf = c => { const p = PV_(c.provider); const type = isTest(c) ? 'test' : (p.type || 'test'); return { p, type, P: providers[type] }; };
const monthlyOff = c => { if (isTest(c)) return false; const { p, P } = provOf(c); return !P || !!P.noMonthly || (P.monthlyOk ? !P.monthlyOk(p) : false); };
const instOff = c => !isTest(c) && !!provOf(c).P?.noInstallments;
// the currencies a provider charges through GiveIL (what its adapter sends): ILS and USD unless it says otherwise
const curOf = P => (P && P.ilsOnly) ? ['ILS'] : (P && P.currencies) || ['ILS', 'USD'];
const currencyOff = c => !isTest(c) && !curOf(provOf(c).P).includes(c.currency || 'ILS');
function payMethods(c) {
  // the buttons follow the connected payment account even before launch, so the page looks as it will live
  // (in test mode a Bit gift is simulated like any other)
  const p = PV_(c.provider); const mainType = p.type || 'test'; const out = [{ k: 'card' }];
  const can = providers[mainType]?.wallets || []; const on = p.wallets || {};
  for (const k of can) {
    if (!on[k]) continue;
    // Bit at Nedarim: not offered when Nedarim told us it is closed for this institution
    if (mainType === 'nedarim' && (k === 'bit' || k === 'transfer')) { const h = NED_MOSAD.get(String(p.mosadId || '').replace(/\D/g, '')); if (h && h.v && (!h.v.ok || !(k === 'bit' ? h.v.bit : h.v.digital))) continue; }
    // direct: the payment page opens in that method; otherwise the donor picks it on the provider's page
    const P = providers[mainType] || {};
    out.push({ k, direct: !!((P.direct || []).includes(k) || (P.directFor && P.directFor(k, p))) });
  }
  // an extra provider beside the main one: its method is added when the main one does not already show it
  for (const t of EXTRA_TYPES) { const x = extraCfg(p, t), X = providers[t]; if (x && (t !== 'paypal' || x.clientId) && !out.some(o => o.k === t)) out.push({ k: t, direct: true, via: t, monthly: !X.noMonthly && (!X.monthlyOk || !!X.monthlyOk(x)) }); }
  return out;
}

try { db.prepare('UPDATE campaigns SET multiplier=1 WHERE multiplier!=1').run(); } catch { }
const hits = new Map();
const limit = (n, win) => (req, res, next) => { const k = req.ip + req.path; const now = Date.now(); const a = (hits.get(k)?.a || []).filter(t => now - t < win); a.push(now); hits.set(k, { a, win }); if (a.length > n) { if (a.length === n + 1) logEvent('security.ratelimit', { level: 'warn', ip: req.ip, msg: req.method + ' ' + req.path }); return bad(res, 'יותר מדי ניסיונות, נסו שוב בעוד דקה', 429); } next(); };
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (!h.a.some(t => now - t < h.win)) hits.delete(k); }, 60000).unref();
// ---------- auth ----------
app.post('/api/register', limit(5, 600000), (req, res) => {
  const { email, password, name, phone, org } = req.body || {};
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email || '')) return bad(res, 'אימייל לא תקין');
  if (String(password || '').length < 6) return bad(res, 'סיסמה: לפחות 6 תווים');
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email.toLowerCase())) return bad(res, 'האימייל כבר רשום, התחברו');
  const first = db.prepare('SELECT COUNT(*) c FROM users').get().c === 0;
  const role = first || (process.env.ADMIN_EMAIL && process.env.ADMIN_EMAIL.toLowerCase() === email.toLowerCase()) ? 'admin' : 'user';
  const b = req.body || {};
  if (String(name || '').trim().length < 2) return bad(res, 'נא להזין שם מלא');
  if (String(phone || '').replace(/\D/g, '').length < 9) return bad(res, 'נא להזין טלפון נייד תקין');
  if (!b.consent) return bad(res, 'יש לאשר את התקנון ומדיניות הפרטיות');
  const S = (v, n) => String(v || '').trim().slice(0, n);
  const r = db.prepare('INSERT INTO users(email,pass,name,phone,org,role,role_title,address,city,website,s46,consent_at,marketing,org_number) VALUES(?,?,?,?,?,?,?,?,?,?,?,datetime(\'now\'),?,?)').run(email.toLowerCase(), hashPw(password), S(name, 60), S(phone, 20), S(org, 80), role, S(b.role_title, 40), S(b.address, 120), S(b.city, 60), S(b.website, 160), S(b.s46, 10), b.marketing ? 1 : 0, S(b.org_number, 12).replace(/\D/g, ''));
  const uid = r.lastInsertRowid; const agency = b.acct === 'agency'; if (agency) db.prepare("UPDATE users SET acct='agency' WHERE id=?").run(uid); try { db.prepare('UPDATE leads SET done=1 WHERE email=? OR vid=?').run(email.toLowerCase(), String(req.cookies?.gv || '-')); } catch { } vLink(req, uid); vEvent(req.cookies?.gv, 'reg.done', email, '', false, uid); const src = String(req.cookies?.src || '').split(':')[0]; if (src === 'ads') pageView(req, 'ads:signup'); logEvent('user.signup', { uid, ip: req.ip, msg: `${email.toLowerCase()} · ${S(org, 80) || ''}${agency ? ' · סוכנות גיוס' : ''}${src === 'ads' ? ' · מגוגל' : ''}`, meta: { org_number: S(b.org_number, 12), src } });
  if (mail.enabled()) { sendCode(uid).catch(() => { }); res.json({ ok: true, verify: true, email: email.toLowerCase() }); }
  else { setSid(res, uid); res.json({ ok: true }); }
  // verify the NGO number in the background so the account is ready when they land in the dashboard
  if (b.org_number && !agency) lookupOrg(b.org_number).then(o => {
    if (!o) return db.prepare("UPDATE users SET org_verified=2, org_status='לא נמצא ברשם העמותות' WHERE id=?").run(uid);
    const active = /פעיל|רשומ/.test(o.status) && !/מחוק|פירוק|בוטל/.test(o.status);
    db.prepare('UPDATE users SET org_name=?, org_verified=?, org_status=?, org_data=?, org=COALESCE(NULLIF(org,\'\'),?) WHERE id=?').run(o.name, active ? 1 : 2, o.status, JSON.stringify(o).slice(0, 6000), o.name, uid);
  }).catch(() => db.prepare("UPDATE users SET org_verified=2, org_status='ממתין לאימות ידני' WHERE id=? AND org_verified!=1").run(uid));
});
// ---- email verification by 6-digit code (signup, and login of an account that was never verified) ----
const codeHash = (uid, code) => crypto.createHmac('sha256', SECRET).update(uid + ':' + code).digest('hex');
async function sendCode(uid) {
  const u = db.prepare('SELECT id,email,name,email_verified FROM users WHERE id=?').get(uid); if (!u || u.email_verified) return false;
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  db.prepare('UPDATE users SET vcode=?, vcode_exp=?, vcode_tries=0 WHERE id=?').run(codeHash(uid, code), Date.now() + 15 * 60e3, uid);
  const r = await mail.send({ to: u.email, subject: `קוד האימות שלך ב-GiveIL: ${code}`, html: mail.layout('אימות כתובת המייל', `<p>שלום ${mail.esc(u.name || '')},</p><p>זה קוד האימות שלך:</p><p style="font-size:34px;font-weight:800;letter-spacing:8px;direction:ltr;text-align:center;background:#f5f4f1;border-radius:14px;padding:14px 0;margin:10px 0">${code}</p><p style="color:#6b6762;font-size:13px">הקוד בתוקף ל-15 דקות. אם לא ביקשתם – התעלמו מהמייל.</p>`) });
  return r.ok;
}
const needsCode = u => mail.enabled() && u && !u.email_verified && !u.parent_id && u.role !== 'admin';
app.post('/api/verify-code', limit(10, 600000), (req, res) => {
  const email = String(req.body?.email || '').toLowerCase().trim(); const code = String(req.body?.code || '').replace(/\D/g, '');
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(email); if (!u) return bad(res, 'הקוד שגוי');
  if (u.email_verified) { setSid(res, u.id); return res.json({ ok: true }); }
  if (!u.vcode || u.vcode_exp < Date.now()) return bad(res, 'תוקף הקוד פג. שלחו קוד חדש.');
  if (u.vcode_tries >= 6) return bad(res, 'יותר מדי ניסיונות. שלחו קוד חדש.');
  const ok = code.length === 6 && crypto.timingSafeEqual(Buffer.from(codeHash(u.id, code)), Buffer.from(u.vcode));
  if (!ok) { db.prepare('UPDATE users SET vcode_tries=vcode_tries+1 WHERE id=?').run(u.id); return bad(res, 'הקוד שגוי, נסו שוב'); }
  db.prepare("UPDATE users SET email_verified=1, vcode='', vcode_exp=0, verify_token='' WHERE id=?").run(u.id);
  logEvent('user.verified', { uid: u.id, ip: req.ip, msg: u.email }); vEvent(req.cookies?.gv, 'reg.verified', u.email, '', false, u.id);
  setSid(res, u.id); res.json({ ok: true });
});
app.post('/api/verify-code/resend', limit(4, 600000), async (req, res) => { const u = db.prepare('SELECT id,email_verified FROM users WHERE email=?').get(String(req.body?.email || '').toLowerCase().trim()); if (u && !u.email_verified) await sendCode(u.id).catch(() => { }); res.json({ ok: true }); });
async function sendVerify(uid) {
  const u = db.prepare('SELECT id,email,name,email_verified FROM users WHERE id=?').get(uid); if (!u || u.email_verified || !mail.enabled()) return false;
  const token = crypto.randomBytes(20).toString('hex'); db.prepare('UPDATE users SET verify_token=? WHERE id=?').run(token, uid);
  const url = `${process.env.BASE_URL || ''}/verify-email?t=${token}`;
  const r = await mail.send({ to: u.email, subject: 'אימות האימייל שלך ב-GiveIL', html: mail.layout('ברוכים הבאים ל-GiveIL', `<p>שלום ${mail.esc(u.name || '')}, לחצו כדי לאמת את כתובת האימייל ולהפעיל את החשבון:</p><p><a href="${url}" style="background:#1c1917;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;display:inline-block;font-weight:600">אימות האימייל</a></p><p style="color:#6b6762;font-size:13px">אם לא נרשמתם – התעלמו מהמייל.</p>`) });
  return r.ok;
}
app.get('/verify-email', (req, res) => { const t = String(req.query.t || ''); const u = t && db.prepare('SELECT id FROM users WHERE verify_token=?').get(t); if (!u) return res.redirect('/app#/?verified=0'); db.prepare("UPDATE users SET email_verified=1, verify_token='' WHERE id=?").run(u.id); setSid(res, u.id); res.redirect('/app#/?verified=1'); });
app.post('/api/me/resend-verify', auth, limit(3, 600000), async (req, res) => { res.json({ ok: await sendVerify(req.user.me || req.user.id), mail: mail.enabled() }); });
// ---- service agreement (signed before the first campaign) ----
const PRICING_DEF = { bigCap: 500000, smsPack: 69, smsPack2: 129, smsPack3: 249, subMailCap: 5000, smsPackQty: 1500, smsCost: 0.027, smsMarkup: 50, mailCost: 0.002, mailCap: 10000, campaign: 890, monthly: 490, yearly: 0, vat: 'incl', payCampaignUrl: '', payMonthlyUrl: '', payYearlyUrl: '' };
// yearly: one payment for the whole year. 0 = not set by the admin, so it is simply twelve months.
const pricing = () => { const p = { ...PRICING_DEF, ...getKV('pricing') }; if (p.smsMarkup > 0 && p.smsCost > 0) { const net = p.vat === 'plus' ? p.smsPack : p.smsPack / 1.18; p.smsPackQty = Math.max(10, Math.floor(net / (p.smsCost * (1 + p.smsMarkup / 100)) / 10) * 10); p.smsAuto = true; } if (p.subSmsQty === undefined || p.subSmsQty === null || p.subSmsQty === '') p.subSmsQty = p.smsPackQty; p.subSmsQty = Math.max(0, Math.round(+p.subSmsQty || 0)); { const net = v => p.vat === 'plus' ? v : v / 1.18, auto = p.smsMarkup > 0 && p.smsCost > 0; const mkOf = k => { const v = k === 1 ? p.smsMarkup : p['smsMarkup' + k]; return v === undefined || v === null || v === '' || !(+v > 0) ? p.smsMarkup : +v; }; p.packs = [p.smsPack, p.smsPack2, p.smsPack3].map((pr, i) => ({ k: i + 1, price: Math.max(0, Math.round(+pr || 0)) })).filter(x => x.price > 0).map(x => ({ ...x, qty: auto ? Math.max(10, Math.floor(net(x.price) / (p.smsCost * (1 + mkOf(x.k) / 100)) / 10) * 10) : Math.max(1, Math.round(p.smsPackQty * x.price / (p.smsPack || x.price))) })); } p.yearlySet = +p.yearly > 0; if (!p.yearlySet) p.yearly = p.monthly * 12; return p; };
// per-organization price set by the superadmin (null = regular price; 0 = free)
const pricingFor = uid => { const p = pricing(); let u = uid ? db.prepare('SELECT price_campaign,price_monthly,manager_id FROM users WHERE id=?').get(uid) : null;
  /* a coordinator's nonprofits get his prices */ if (u && u.manager_id && u.price_campaign == null && u.price_monthly == null) u = db.prepare('SELECT price_campaign,price_monthly FROM users WHERE id=?').get(u.manager_id) || u; if (u?.price_campaign != null) p.campaign = u.price_campaign; if (u?.price_monthly != null) { p.monthly = u.price_monthly; p.yearly = u.price_monthly * 12; } p.custom = u?.price_campaign != null || u?.price_monthly != null; return p; };
// The plans cover a campaign whose goal is up to bigCap (₪500,000). A bigger goal is priced by a quote of its own, which the
// superadmin sets on that campaign (settings.bigQuote = { price, at }); that price is what the campaign pays, whatever plan
// the nonprofit is on. Gifts are never stopped: a campaign that outgrows the cap only alerts the superadmin, once.
const FX_ILS = { ILS: 1, USD: 3.7, EUR: 4, GBP: 4.7 }; // rough, only to tell whether a goal crosses the threshold
// ---- several currencies in one campaign ----
// The campaign counts in its own currency. A donor may pay in another one the campaign opened (settings.curs): the donation
// keeps what was really charged (amount, currency) and the rate of that day (fx), so every total is amount × fx.
// Rates are the Bank of Israel's representative rates (shekels per one unit), read at start and every six hours and kept.
const PAY_CURS = ['ILS', 'USD', 'EUR'];
let FX = null;
const fxNow = () => { if (!FX) { try { const k = getKV('fx'); if (k && k.r) FX = k; } catch { } } return FX; };
// how much of `to` one unit of `from` is; null when no rate is known (then that currency is not offered)
const fxRate = (from, to) => { from = from || 'ILS'; to = to || 'ILS'; if (from === to) return 1; const f = fxNow(), r = f && Date.now() - Date.parse(f.at) < 5 * 864e5 && { ...f.r, ILS: 1 }; if (!r || !(r[from] > 0) || !(r[to] > 0)) return null; return r[from] / r[to]; };
// Two official sources, in this order: the Bank of Israel (not reachable from every server abroad), then the European
// Central Bank's daily reference rates (it quotes the shekel and the dollar against the euro).
const fxOk = r => r && r.USD > 0.5 && r.USD < 20 && r.EUR > 0.5 && r.EUR < 20;
const FX_SRC = [
  ['boi', async () => { const j = await (await fetch(process.env.FX_URL || 'https://boi.org.il/PublicApi/GetExchangeRates?asXml=false', { signal: AbortSignal.timeout(8000) })).json(); const r = {};
    for (const x of (j && j.exchangeRates) || []) if (PAY_CURS.includes(x.key)) r[x.key] = +x.currentExchangeRate / (+x.unit || 1); return r; }],
  ['ecb', async () => { const x = await (await fetch(process.env.FX_URL2 || 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml', { signal: AbortSignal.timeout(8000) })).text();
    const q = k => +((x.match(new RegExp(`currency=['"]${k}['"] rate=['"]([0-9.]+)['"]`)) || [])[1]) || 0, ils = q('ILS'), usd = q('USD'); return ils && usd ? { EUR: ils, USD: ils / usd } : {}; }]
];
async function fxLoad() {
  for (const [src, get] of FX_SRC) { try { const r = await get(); if (fxOk(r)) { FX = { at: new Date().toISOString(), src, r: { USD: Math.round(r.USD * 10000) / 10000, EUR: Math.round(r.EUR * 10000) / 10000 } }; setKV('fx', FX); return true; } console.error('fx', src, 'no rates'); } catch (e) { console.error('fx', src, e.message); } }
  return false; }
// at start, every six hours, and every ten minutes for as long as there is no rate from the last day
setTimeout(fxLoad, 3000); { const t = setInterval(() => { const f = fxNow(), age = f ? Date.now() - Date.parse(f.at) : Infinity; if (age > 6 * 3600e3 || !f) fxLoad(); }, 10 * 60e3); if (t.unref) t.unref(); }
// what a donor can pay in: the campaign's own currency first, then the ones it opened, when its provider takes them and a rate is known
const payCurs = c => { const base = c.currency || 'ILS', can = isTest(c) ? PAY_CURS : curOf(provOf(c).P); return [base, ...[...new Set(J(c.settings).curs || [])].filter(x => PAY_CURS.includes(x) && x !== base && can.includes(x) && fxRate(x, base))]; };
const bigCap = () => Math.max(0, +pricing().bigCap || 0);
const goalILS = c => Math.round((+(c && c.goal) || 0) * (FX_ILS[c && c.currency] || 1));
const isBig = c => { const cap = bigCap(); return !!(c && cap && goalILS(c) > cap); };
const bigQuote = c => { const q = J(c && c.settings).bigQuote; return q && q.price != null ? q : null; };
const campPrice = (p, c) => { const q = c && bigQuote(c); return q ? q.price : p.campaign; };
const BIG_MSG = () => `יעד הגיוס של הקמפיין גבוה מ-${nis(bigCap())}, ולכן המחיר שלו נקבע בהצעת מחיר נפרדת. אפשר לבקש הצעת מחיר במסך התשלום של הקמפיין, ונחזור אליכם.`;
function quoteAsk(c, by, note) {
  const st = J(db.prepare('SELECT settings FROM campaigns WHERE id=?').get(c.id)?.settings); if (st.quoteAsked) return false;
  st.quoteAsked = new Date().toISOString(); db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify(st), c.id);
  const u = db.prepare('SELECT org_name,org,phone,' + 'em' + 'ail FROM users WHERE id=?').get(c.user_id) || {};
  logEvent('billing.quote', { level: 'warn', uid: c.user_id, cid: c.id, msg: `בקשת הצעת מחיר: ${c.title}, יעד ${nis(goalILS(c))}, ${u.org_name || u.org || ''}${note ? '. הערה: ' + String(note).slice(0, 150) : ''}` });
  return true;
}
const bigSeen = new Map();
function bigOvershoot(c) {
  const cap = bigCap(); if (!cap || c.status !== 'live') return; const now = Date.now(); if (now - (bigSeen.get(c.id) || 0) < 60000) return; bigSeen.set(c.id, now);
  const st = J(db.prepare('SELECT settings FROM campaigns WHERE id=?').get(c.id)?.settings); if (st.bigQuote || st.bigAlerted) return;
  const raised = db.prepare("SELECT COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) s FROM donations WHERE campaign_id=? AND status='paid' AND test=0").get(c.id).s * (FX_ILS[c.currency] || 1); if (raised <= cap) return;
  st.bigAlerted = new Date().toISOString(); db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify(st), c.id);
  logEvent('billing.big', { level: 'warn', uid: c.user_id, cid: c.id, msg: `${c.title}: הגיוס עבר ${nis(cap)} בלי הצעת מחיר. התרומות ממשיכות כרגיל.` });
}
app.get('/api/pricing', (_, res) => { const p = pricing(); res.json({ campaign: p.campaign, monthly: p.monthly, yearly: p.yearly, vat: p.vat, mailCap: p.mailCap, subMailCap: p.subMailCap, subSmsQty: p.subSmsQty, bigCap: bigCap() }); });
const privDir = path.join(DATA_DIR, 'private');
const privUpload = multer({ storage: multer.diskStorage({ destination: privDir, filename: (req, f, cb) => cb(null, req.user.id + '-' + Date.now() + '-' + crypto.randomBytes(6).toString('hex') + ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/heic': '.heic', 'image/heif': '.heif', 'application/pdf': '.pdf' }[f.mimetype] || '.bin')) }), limits: { fileSize: 15e6 }, fileFilter: (_, f, cb) => cb(null, /image\/(jpeg|png|webp|heic|heif)|application\/pdf/.test(f.mimetype)) });
app.post('/api/doc', auth, privUpload.single('file'), (req, res) => req.file ? res.json({ name: req.file.filename }) : bad(res, 'קובץ לא נתמך – אפשר תמונה (JPG/PNG) או PDF עד 15MB'));
app.get('/api/doc/:name', auth, (req, res) => { const n = path.basename(req.params.name); if (req.user.role !== 'admin' && !n.startsWith(req.user.id + '-')) return res.status(404).end(); const f = path.join(privDir, n); if (!fs.existsSync(f)) return res.status(404).end(); res.setHeader('Cache-Control', 'private, no-store'); res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; object-src 'self'; plugin-types application/pdf; sandbox allow-same-origin"); if (!/\.(jpe?g|png|webp|heic|heif|pdf)$/i.test(n)) res.setHeader('Content-Disposition', 'attachment'); res.sendFile(f); });
const ownDoc = (uid, n) => typeof n === 'string' && /^[\w.-]+$/.test(n) && n.startsWith(uid + '-') && fs.existsSync(path.join(privDir, n));
// the account's row, with the coordinator's mail and phone when it is a nonprofit run from his account
const acctRow = req => { const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id); if (u && req.user.me) { const m = db.prepare('SELECT email,phone,name FROM users WHERE id=?').get(req.user.me) || {}; u.email = u.email || m.email; u.phone = u.phone || m.phone || ''; } return u; };
app.get('/api/contract/preview', auth, (req, res) => { const u = acctRow(req); const q = req.query; res.type('html').send(contract.render({ date: new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' }), org: u.org_name || u.org, orgNumber: u.org_number, name: String(q.name || u.name || '').slice(0, 80), idNumber: String(q.idNumber || '').replace(/\D/g, '').slice(0, 9) || '________', roleTitle: String(q.role || u.role_title || '').slice(0, 60), email: u.email, phone: u.phone, pricing: pricingFor(u.id), printBar: q.print === '1' })); });
app.post('/api/contract', auth, limit(8, 600000), async (req, res) => {
  const b = req.body || {}; const u = acctRow(req);
  const name = String(b.name || '').trim().slice(0, 80), idn = String(b.idNumber || '').replace(/\D/g, ''), role = String(b.role || u.role_title || '').trim().slice(0, 60); const method = b.method === 'manual' ? 'manual' : 'digital'; const sig = String(b.signature || '');
  { const ou = db.prepare('SELECT org_number FROM users WHERE id=?').get(req.user.id); if (String(ou?.org_number || '').replace(/\D/g, '').length < 8) return bad(res, 'לפני החתימה צריך להשלים את מספר העמותה / ח.פ. – ב"החשבון שלי" ← העמותה ואימות'); }
  if (name.length < 2) return bad(res, 'נא להזין שם מלא של החותם'); if (idn.length < 8 || idn.length > 9) return bad(res, 'מספר ת.ז. לא תקין'); if (role.length < 2) return bad(res, 'נא לציין את תפקיד החותם בעמותה');
  if (!b.agree) return bad(res, 'יש לאשר את ההסכם');
  const docs = { id: b.docs?.id, auth: b.docs?.auth };
  if (!ownDoc(u.id, docs.id)) return bad(res, 'נא לצרף צילום תעודת זהות של החותם');
  if (!ownDoc(u.id, docs.auth)) return bad(res, 'נא לצרף מסמך הסמכה (פרוטוקול מורשי חתימה / אישור עו"ד או רו"ח)');
  let file = '';
  if (method === 'digital') { if (!/^data:image\/png;base64,[A-Za-z0-9+/=]{200,}$/.test(sig) || sig.length > 200000) return bad(res, 'נא לחתום בתיבת החתימה'); }
  else { file = b.file; if (!ownDoc(u.id, file)) return bad(res, 'נא להעלות את ההסכם החתום (צילום/סריקה)'); }
  if (role !== u.role_title) db.prepare('UPDATE users SET role_title=? WHERE id=?').run(role, u.id);
  const p = { date: new Date().toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' }), org: u.org_name || u.org, orgNumber: u.org_number, name, idNumber: idn, roleTitle: role, email: u.email, phone: u.phone, signature: method === 'digital' ? sig : '', manual: method === 'manual', ip: req.ip, ua: req.headers['user-agent'] || '', pricing: pricingFor(u.id) };
  const r = db.prepare("INSERT INTO contracts(user_id,version,name,id_number,role_title,org,org_number,email,phone,signature,ip,ua,html,method,file,docs,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')").run(u.id, contract.VERSION, name, idn, role, p.org, u.org_number, u.email, u.phone, p.signature, p.ip, p.ua, '', method, file, JSON.stringify(docs));
  p.id = r.lastInsertRowid; const html = contract.render(p); db.prepare('UPDATE contracts SET html=? WHERE id=?').run(html, p.id);
  ev(req, 'contract.sign', { msg: `${String(b.name || '').slice(0, 60)} · ${u.org_name || u.org || ''}` });
  res.json({ ok: true, id: p.id });
  if (mail.enabled()) {
    const admin = process.env.ADMIN_EMAIL || contract.OPERATOR.email; const B = process.env.BASE_URL || ''; const link = `${B}/contract/${p.id}`;
    const body = `<p>הסכם חדש ממתין לאישור שלך (${method === 'manual' ? 'חתימה ידנית' : 'חתימה דיגיטלית'}):</p><p><b>${mail.esc(p.org)}</b> (${mail.esc(u.org_number || '')})<br>חותם: ${mail.esc(name)}, ת.ז. ${mail.esc(idn)}, ${mail.esc(role)}<br>${mail.esc(u.email)} · ${mail.esc(u.phone || '')}<br>${mail.esc(p.date)}</p><p><a href="${link}">ההסכם</a> · <a href="${B}/api/doc/${docs.id}">ת.ז.</a> · <a href="${B}/api/doc/${docs.auth}">מסמך הסמכה</a>${file ? ` · <a href="${B}/api/doc/${file}">ההסכם החתום</a>` : ''}</p><p>לאישור: ניהול-על ← הסכמים. מומלץ לוודא מול רשם העמותות/גיידסטאר שהחותם מופיע כבעל תפקיד, ולהתקשר למספר הטלפון הרשום של העמותה.</p>`;
    const ok = await mail.send({ to: admin, subject: `הסכם לאישור – ${p.org}`, html: mail.layout('הסכם ממתין לאישור', body), replyTo: u.email }).then(x => x.ok).catch(() => false);
    db.prepare('UPDATE contracts SET sent=? WHERE id=?').run(ok ? 1 : 0, p.id);
    mail.send({ to: u.email, subject: 'קיבלנו את ההסכם – GiveIL', html: mail.layout('ההסכם התקבל', `<p>שלום ${mail.esc(name)}, ההסכם והמסמכים התקבלו ונבדקים (בדרך כלל עד יום עסקים). בינתיים אפשר לבנות את הקמפיין ולעבוד במצב בדיקה. <a href="${link}">לצפייה בהסכם</a>.</p>`) }).catch(() => { });
  }
});
app.post('/api/admin/contracts/:id/review', auth, (req, res, next) => req.user.role === 'admin' ? next() : bad(res, 'auth', 403), (req, res) => {
  const st = req.body?.status; if (!['approved', 'rejected', 'pending'].includes(st)) return bad(res, 'status');
  const c = db.prepare('SELECT * FROM contracts WHERE id=?').get(req.params.id); if (!c) return bad(res, 'not found', 404);
  const note = String(req.body?.note || '').slice(0, 500);
  db.prepare("UPDATE contracts SET status=?, review_note=?, reviewed_at=datetime('now') WHERE id=?").run(st, note, c.id); ev(req, 'admin.contract', { msg: `${c.org || ''} · ${st}`, meta: { target: c.user_id } });
  if (mail.enabled() && st !== 'pending') mail.send({ to: c.email, subject: st === 'approved' ? 'ההסכם אושר – אפשר לעלות לאוויר' : 'נדרש תיקון בהסכם – GiveIL', html: mail.layout(st === 'approved' ? 'ההסכם אושר ✓' : 'נדרש תיקון', st === 'approved' ? `<p>שלום ${mail.esc(c.name)}, האימות הושלם וההסכם של ${mail.esc(c.org)} אושר. אפשר להעלות קמפיינים לאוויר.</p>` : `<p>שלום ${mail.esc(c.name)}, לא הצלחנו לאשר את ההסכם${note ? ': ' + mail.esc(note) : ''}. נא להיכנס לחשבון ולשלוח שוב.</p>`) }).catch(() => { });
  res.json({ ok: true });
});
// ---- billing: campaign fee / annual plan (paid to the operator, separate from donations) ----
const planActive = u => !!(u.plan_until && u.plan_until >= new Date().toISOString().slice(0, 10));
// the annual plan is for running ONE nonprofit: for a fundraising agency it covers the campaigns of the first nonprofit that goes live on it; other nonprofits pay per campaign
const planCovers = (u, c) => { if (!u || !planActive(u)) return false; if (u.acct !== 'agency') return true; const n = String((J(c && c.settings).org || {}).number || ''); return !!n && (!u.plan_org || u.plan_org === n); };
// Paid month by month, the plan covers up to six campaigns in any twelve months. Paid for the year at once it has no such limit.
// A campaign counts once, the first time it goes live; a campaign paid for on its own does not count.
const MONTHLY_CAMPS = 6;
const planMode = uid => { const p = db.prepare("SELECT kind FROM payments WHERE user_id=? AND status='approved' AND kind IN ('monthly','yearly') ORDER BY id DESC LIMIT 1").get(uid); return p ? p.kind : getKV('sub:' + uid).item ? 'monthly' : ''; };
const planCampsUsed = (uid, except) => db.prepare("SELECT COUNT(*) n FROM campaigns WHERE user_id=? AND COALESCE(paid,0)=0 AND COALESCE(live_at,'')<>'' AND live_at>=datetime('now','-12 months') AND id<>?").get(uid, except || 0).n;
const planFull = (uid, c) => planMode(uid) === 'monthly' && !(c && c.live_at) && planCampsUsed(uid, c && c.id) >= MONTHLY_CAMPS;
const PLAN_FULL_MSG = `המנוי בתשלום חודשי כולל עד ${MONTHLY_CAMPS} קמפיינים ב-12 חודשים, וכבר עלו ${MONTHLY_CAMPS}. כדי להעלות את הקמפיין הזה אפשר לשלם עליו בנפרד, או לעבור לתשלום שנתי אחד, שאין בו הגבלה על מספר הקמפיינים.`;
app.get('/api/billing', auth, (req, res) => {
  const u = db.prepare('SELECT plan,plan_until,acct,plan_org FROM users WHERE id=?').get(req.user.id); const p = pricingFor(req.user.id); const cid = +req.query.campaignId || 0;
  const od = db.prepare('SELECT plan,plan_until,acct,plan_org FROM users WHERE id=?').get(req.user.oid) || {};   // the subscription belongs to the organisation, not to the member
  const c = cid ? db.prepare('SELECT id,title,paid,user_id,settings,live_at,goal,currency FROM campaigns WHERE id=?').get(cid) : null; if (c && c.user_id !== req.user.id && req.user.role !== 'admin') return bad(res, 'not found', 404);
  const big = c && isBig(c) ? { cap: bigCap(), goal: goalILS(c), quote: bigQuote(c) ? bigQuote(c).price : null, asked: !!J(c.settings).quoteAsked } : null;
  if (big && big.quote != null) p.campaign = big.quote;
  const full = !!(c && !c.paid && planCovers(u, c) && planFull(req.user.oid, c));
  const ct = db.prepare('SELECT id,status,review_note,method FROM contracts WHERE user_id=? ORDER BY id DESC LIMIT 1').get(req.user.id);
  const fill = (url, amount) => String(url || '').replace(/\{(amount|campaign|org|email)\}/g, (_, k) => encodeURIComponent(k === 'amount' ? amount : k === 'campaign' ? (c?.title || '') : k === 'org' ? (req.user.org || '') : req.user.email));
  res.json({ card: billOn(), msg: { packs: p.packs, subSmsQty: p.subSmsQty, subMailCap: p.subMailCap, mailCap: p.mailCap }, pricing: { campaign: p.campaign, monthly: p.monthly, yearly: p.yearly, vat: p.vat, custom: p.custom }, links: { campaign: fill(p.payCampaignUrl, p.campaign), monthly: fill(p.payMonthlyUrl, p.monthly), yearly: fill(p.payYearlyUrl, p.yearly) }, plan: u.plan, planUntil: u.plan_until, planActive: c ? planCovers(u, c) && !full && !big : planActive(u), planFull: full, big, bigCap: bigCap(), planCamps: { mode: planMode(req.user.oid), used: planCampsUsed(req.user.oid, 0), cap: MONTHLY_CAMPS }, planOtherOrg: !!(c && planActive(u) && !planCovers(u, c)), planOrg: u.plan_org || '', donorsUntil: od.plan_until || '', donorsActive: donorsActive(od), sub: subInfo(req.user.oid), history: db.prepare("SELECT kind,amount,approved_at,note FROM payments WHERE user_id=? AND status='approved' AND kind IN ('monthly','yearly') ORDER BY id DESC LIMIT 24").all(req.user.oid), campaignPaid: !!c?.paid || (p.campaign === 0 && !(big && big.quote == null)), contract: ct || null, pending: db.prepare("SELECT id,kind,amount,campaign_id,created FROM payments WHERE user_id=? AND status='pending' AND ref!='SUMIT' ORDER BY id DESC").all(req.user.id) });
});
// how the plan is being paid: month by month on a saved card, or one payment for the year
function subInfo(uid) { const k = getKV('sub:' + uid); const months = +(getKV('billing').months ?? 12) || 12;
  if (!k.item && !k.manual) { const y = db.prepare("SELECT approved_at FROM payments WHERE user_id=? AND status='approved' AND kind='yearly' ORDER BY id DESC LIMIT 1").get(uid); return y ? { mode: 'yearly', since: y.approved_at, cancelAsked: k.cancelAsked || '' } : (k.cancelAsked ? { mode: 'other', cancelAsked: k.cancelAsked } : null); }
  const paid = db.prepare("SELECT COUNT(*) n FROM payments WHERE user_id=? AND status='approved' AND kind='monthly' AND approved_at >= ?").get(uid, String(k.since || '').slice(0, 10)).n;
  return { mode: 'monthly', since: k.since || '', amount: k.amount || 0, paid, months, auto: !!k.item, cancelled: k.cancelled || '', cancelAsked: k.cancelAsked || '' }; }
app.post('/api/billing/cancel', auth, limit(6, 3600e3), async (req, res) => {
  if (req.user.sub) return bad(res, 'רק מנהל החשבון יכול לבטל את המנוי', 403);
  const u = acctRow(req); if (!planActive(u)) return bad(res, 'אין מנוי פעיל');
  const k = getKV('sub:' + u.id), until = u.plan_until, why = String(req.body?.reason || '').slice(0, 300); let auto = false;
  if (k.cancelled || k.cancelAsked) return res.json({ ok: true, until, already: true });
  if (k.item && k.customer && billOn()) {   // the card is charged by SUMIT: stop it there, and only then say it is cancelled
    try { await sumit.cancelRecurring(billCfg(), k.customer, k.item); auto = true; }
    catch (e) { logEvent('billing.error', { level: 'error', uid: u.id, msg: 'ביטול הו״ק מנוי נכשל: ' + e.message }); }
  }
  setKV('sub:' + u.id, { ...k, ...(auto ? { cancelled: new Date().toISOString() } : { cancelAsked: new Date().toISOString() }) });
  ev(req, 'billing.cancel', { level: 'warn', msg: `${u.org_name || u.email} · ${auto ? 'החיוב החודשי נעצר' : 'בקשת ביטול, לטיפול ידני'}${why ? ' · ' + why : ''}` });
  const when = `${until.slice(8, 10)}.${until.slice(5, 7)}.${until.slice(0, 4)}`;
  if (mail.enabled()) {
    mail.send({ to: u.email, subject: 'ביטול המנוי ב-GiveIL', html: mail.layout(auto ? 'המנוי בוטל' : 'קיבלנו את בקשת הביטול', `<p>${auto ? 'החיוב החודשי נעצר, ולא יירדו חיובים נוספים.' : 'נעצור את החיובים הבאים ונאשר לכם במייל.'}</p><p>המנוי נשאר פעיל עד ${when}, וכל המידע שלכם נשמר. אפשר לחדש בכל רגע מהאזור האישי.</p>`) }).catch(() => { });
    if (!auto) mail.send({ to: process.env.ADMIN_EMAIL || contract.OPERATOR.email, subject: `בקשת ביטול מנוי – ${u.org_name || u.email}`, html: mail.layout('בקשת ביטול מנוי', `<p>${mail.esc(u.org_name || '')} (${mail.esc(u.email)}) ביקש/ה לבטל את המנוי. החיוב לא נעצר אוטומטית, ולכן צריך לעצור אותו ידנית.${why ? '</p><p>סיבה: ' + mail.esc(why) : ''}</p>`) }).catch(() => { });
  }
  res.json({ ok: true, until, auto });
});
// a mail two weeks and three days before the plan runs out, but only when nothing is going to renew it by itself
async function planReminders() {
  if (!mail.enabled()) return; const il = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' })); if (il.getHours() < 9 || il.getHours() >= 18 || il.getDay() === 6 || (il.getDay() === 5 && il.getHours() >= 13)) return;
  const today = new Date().toISOString().slice(0, 10), B = process.env.BASE_URL || '';
  for (const u of db.prepare("SELECT id,email,name,org_name,plan_until FROM users WHERE plan_until<>'' AND plan_until>=? AND plan_until<=date(?,'+14 days') AND blocked=0").all(today, today)) { try {
    const days = Math.round((Date.parse(u.plan_until) - Date.parse(today)) / 864e5), mark = days <= 3 ? 3 : 14, si = subInfo(u.id);
    if (si && si.mode === 'monthly' && si.auto && !si.cancelled && si.paid < si.months) continue;   // the next charge renews it
    const seen = getKV('planRem:' + u.id); if (seen.until === u.plan_until && (seen.sent || []).includes(mark)) continue;
    setKV('planRem:' + u.id, { until: u.plan_until, sent: [...(seen.until === u.plan_until ? seen.sent || [] : []), mark] });
    const when = `${u.plan_until.slice(8, 10)}.${u.plan_until.slice(5, 7)}.${u.plan_until.slice(0, 4)}`;
    await mail.send({ to: u.email || mailOf(u.id), subject: `המנוי השנתי ב-GiveIL מסתיים ב-${when}`, html: mail.layout(days <= 3 ? 'המנוי מסתיים בעוד כמה ימים' : 'המנוי מסתיים בעוד שבועיים', `<p>שלום ${mail.esc(u.name || '')},</p><p>המנוי השנתי של ${mail.esc(u.org_name || 'העמותה')} בתוקף עד ${when}.</p><p>אחרי התאריך הזה ספר התורמים, הדיוור וחיבורי הסליקה השמורים ייסגרו, והמידע שלכם יישמר ויחכה לכם. קמפיינים חדשים ישולמו לפי קמפיין.</p><p><a href="${B}/app#/account?t=plan">לחידוש המנוי</a></p>`) }).catch(() => { });
    logEvent('billing.reminder', { uid: u.id, msg: `${u.org_name || u.email} · מסתיים ב-${when}` });
  } catch (e) { console.error('planReminders', e.message); } }
}
setInterval(() => planReminders().catch(() => { }), 3600e3).unref(); setTimeout(() => planReminders().catch(() => { }), 120e3).unref();
app.post('/api/billing/claim', auth, limit(10, 600000), async (req, res) => {
  const kind = PKIND(req.body?.kind); const cid = kind === 'campaign' ? +req.body?.campaignId || null : null; const p = pricingFor(req.user.id);
  let c = null; if (kind === 'campaign') { c = cid && db.prepare('SELECT id,user_id,goal,currency,settings FROM campaigns WHERE id=?').get(cid); if (!c || c.user_id !== req.user.id) return bad(res, 'קמפיין לא נמצא'); if (isBig(c) && !bigQuote(c)) return bad(res, BIG_MSG()); }
  if (db.prepare("SELECT 1 FROM payments WHERE user_id=? AND kind=? AND IFNULL(campaign_id,0)=IFNULL(?,0) AND status='pending'").get(req.user.id, kind, cid)) return res.json({ ok: true, dup: true });
  const amount = c ? campPrice(p, c) : priceOf(p, kind); const ref = String(req.body?.ref || '').slice(0, 120);
  db.prepare('INSERT INTO payments(user_id,campaign_id,kind,amount,ref) VALUES(?,?,?,?,?)').run(req.user.id, cid, kind, amount, ref);
  ev(req, 'billing.claim', { cid, msg: `${req.user.org || req.user.email} · ${PKNAME[kind]} ₪${amount}` });
  res.json({ ok: true });
  if (mail.enabled()) mail.send({ to: process.env.ADMIN_EMAIL || contract.OPERATOR.email, subject: `תשלום לאישור – ${req.user.org || req.user.email}`, html: mail.layout('דיווח על תשלום', `<p>${mail.esc(req.user.org || '')} (${mail.esc(req.user.email)}) דיווח/ה על תשלום ${PKNAME[kind]}: ₪${amount}${ref ? ' · אסמכתא: ' + mail.esc(ref) : ''}.</p><p>בדקו שהכסף התקבל ואשרו בניהול-על ← תשלומים.</p>`) }).catch(() => { });
});
const admOnly = (req, res, next) => req.user.role === 'admin' ? next() : bad(res, 'auth', 403);
// The donors book belongs to the yearly subscription. An organisation that paid for a single
// campaign sees nothing of it; nothing about a campaign purchase opens it.
const donorsActive = u => planActive(u);
const needDonors = (req, res, next) => {
  const u = db.prepare('SELECT plan,plan_until,acct,plan_org FROM users WHERE id=?').get(req.user.oid);
  if (!donorsActive(u) && req.user.role !== 'admin') return bad(res, 'ספר התורמים כלול במנוי השנתי', 402);
  if (req.user.sub && req.user.sub.donors === false) return bad(res, 'auth', 403);
  next();
};
const PKIND = k => (k === 'monthly' || k === 'yearly' || k === 'sms' ? k : 'campaign'), PKNAME = { campaign: 'קמפיין', monthly: 'מנוי חודשי', yearly: 'מנוי לשנה מראש', sms: 'חבילת SMS' }, priceOf = (p, k) => (k === 'monthly' ? p.monthly : k === 'yearly' ? p.yearly : k === 'sms' ? p.smsPack : p.campaign);
const addYear = (from) => { const d = new Date(Math.max(Date.now(), from ? Date.parse(from) || 0 : 0)); d.setFullYear(d.getFullYear() + 1); return d.toISOString().slice(0, 10); };
const addMonth = (from) => { const d = new Date(Math.max(Date.now(), from ? Date.parse(from) || 0 : 0)); d.setMonth(d.getMonth() + 1); return d.toISOString().slice(0, 10); };
// ---- the donors book: the same person across every campaign the organisation ran ----
// A donor is identified by the phone they gave, and by their mail when there is no phone. Nothing
// is stored twice: this is the donations table, read as people instead of as payments.
const donKey = `CASE WHEN IFNULL(d.phone,'')<>'' THEN 'p:'||REPLACE(REPLACE(REPLACE(d.phone,'-',''),' ',''),'+','')
  WHEN IFNULL(d.email,'')<>'' THEN 'm:'||LOWER(TRIM(d.email)) ELSE 'd:'||d.id END`;
const donorRowsRaw = (oid, test) => db.prepare(`
  SELECT ${donKey} k,
    MAX(d.name) name, MAX(IFNULL(d.phone,'')) phone, MAX(IFNULL(d.email,'')) email,
    COUNT(*) gifts, ROUND(SUM(d.amount),2) total, ROUND(MAX(d.amount),2) biggest,
    MIN(d.paid_at) first_at, MAX(d.paid_at) last_at,
    SUM(CASE WHEN d.monthly=1 THEN 1 ELSE 0 END) monthly,
    COUNT(DISTINCT d.campaign_id) camps,
    GROUP_CONCAT(DISTINCT c.title) titles
  FROM donations d JOIN campaigns c ON c.id=d.campaign_id
  WHERE c.user_id=? AND d.status='paid' AND d.test=?
  GROUP BY k ORDER BY total DESC`).all(oid, test ? 1 : 0);
const myCamps = req => { const ids = db.prepare('SELECT id FROM campaigns WHERE user_id=?').all(req.user.oid).map(r => r.id); return (!req.user.sub || req.user.sub.camps === 'all') ? ids : ids.filter(i => req.user.sub.camps.includes(i)); };
app.get('/api/donors', auth, needDonors, (req, res) => {
  const rows = donorRows(req.user.oid, req.query.test === '1');
  const yr = new Date(); yr.setFullYear(yr.getFullYear() - 1); const yearAgo = yr.toISOString().slice(0, 10);
  const out = rows.map(r => ({ ...r, titles: String(r.titles || '').split(',').filter(Boolean), lapsed: !!(r.last_at && r.last_at < yearAgo) }));
  res.json({ donors: out, total: out.reduce((a, b) => a + (+b.total || 0), 0), lapsed: out.filter(d => d.lapsed).length, monthly: out.filter(d => d.monthly > 0).length });
});
app.get('/api/donors/:key', auth, needDonors, (req, res) => {
  const gifts = db.prepare(`SELECT d.id, d.amount, d.currency, d.paid_at, d.dedication, d.monthly, d.anonymous, c.title, c.slug
    FROM donations d JOIN campaigns c ON c.id=d.campaign_id
    WHERE c.user_id=? AND d.status='paid' AND d.test=? AND ${donKey}=? ORDER BY d.paid_at DESC`).all(req.user.oid, req.query.test === '1' ? 1 : 0, String(req.params.key || ''));
  if (!gifts.length) return bad(res, 'not found', 404);
  res.json({ gifts, profile: donorProfile(req.user.oid, String(req.params.key || '')) });
});
app.put('/api/donors/:key/profile', auth, needDonors, (req, res) => {
  const k = String(req.params.key || ''), b = req.body || {};
  if (!db.prepare(`SELECT 1 FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE c.user_id=? AND ${donKey}=? LIMIT 1`).get(req.user.oid, k)) return bad(res, 'not found', 404);
  const d = {}; for (const [f, max] of Object.entries(DP_FIELDS)) { const v = String(b[f] ?? '').trim().slice(0, max); if (v) d[f] = v; }
  if (d.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email)) return bad(res, 'כתובת המייל לא תקינה');
  for (const f of ['phone', 'phone2']) if (d[f] && !/^\+?[\d\s-]{9,20}$/.test(d[f])) return bad(res, 'מספר הטלפון לא תקין');
  if (d.birthday && !/^\d{4}-\d{2}-\d{2}$/.test(d.birthday)) delete d.birthday;
  const idn = String(b.idnum ?? '').replace(/[^0-9A-Za-z]/g, '').slice(0, 12); if (idn && idn.length < 5) return bad(res, 'מספר הזהות קצר מדי');
  // the ID number is kept encrypted, like the clearing details
  db.prepare("INSERT INTO donor_profiles(org,k,data,idnum,updated) VALUES(?,?,?,?,datetime('now')) ON CONFLICT(org,k) DO UPDATE SET data=excluded.data, idnum=excluded.idnum, updated=excluded.updated").run(req.user.oid, k, JSON.stringify(d), idn ? encS(idn) : '');
  ev(req, 'donors.profile', { msg: [d.first, d.last].filter(Boolean).join(' ') || k });
  res.json({ ok: true, profile: donorProfile(req.user.oid, k) });
});
app.get('/api/donors.csv', auth, needDonors, (req, res) => {
  const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const rows = donorRows(req.user.oid, req.query.test === '1');
  const head = ['שם', 'טלפון', 'מייל', 'מספר תרומות', 'סך הכל', 'התרומה הגדולה', 'תרומה ראשונה', 'תרומה אחרונה', 'הוראות קבע', 'קמפיינים'];
  const body = rows.map(r => [r.name, r.phone, r.email, r.gifts, r.total, r.biggest, (r.first_at || '').slice(0, 10), (r.last_at || '').slice(0, 10), r.monthly, String(r.titles || '').replace(/,/g, ' · ')].map(q).join(','));
  res.setHeader('Content-Disposition', 'attachment; filename="donors.csv"');
  res.type('text/csv; charset=utf-8').send('﻿' + [head.map(q).join(','), ...body].join('\r\n'));
});

// ---- yearly management: standing orders and writing to donors (subscription only, like the book itself) ----
try { db.exec('CREATE TABLE IF NOT EXISTS optouts(org INTEGER NOT NULL, k TEXT NOT NULL, created TEXT DEFAULT (datetime(\'now\')), PRIMARY KEY(org,k))'); } catch { }

// ---- the spam law (Communications Law §30A): consent, opt-out, labels, and the sender's undertaking ----
// A message that asks for money, or tells people about the organisation's work, goes only to someone who
// said yes beforehand, opens with the word "פרסומת", names who sent it, and carries a removal link that works
// with one click. Saying yes and saying no are both kept with the time, the address and the wording, as proof.
try {
  db.exec("CREATE TABLE IF NOT EXISTS consents(org INTEGER NOT NULL, k TEXT NOT NULL, src TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')), PRIMARY KEY(org,k))");
  db.exec("CREATE TABLE IF NOT EXISTS consent_log(id INTEGER PRIMARY KEY AUTOINCREMENT, org INTEGER, k TEXT, act TEXT, src TEXT DEFAULT '', text TEXT DEFAULT '', ip TEXT DEFAULT '', ua TEXT DEFAULT '', ref TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')))");
  db.exec("CREATE TABLE IF NOT EXISTS unsub_links(code TEXT PRIMARY KEY, org INTEGER NOT NULL, keys TEXT NOT NULL, created TEXT DEFAULT (datetime('now')))");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS unsub_ok ON unsub_links(org, keys)");
} catch { }
for (const t of ['donations', 'teams']) { try { db.exec(`ALTER TABLE ${t} ADD COLUMN mkt INTEGER DEFAULT 0`); } catch { } }
// a standing order that Nedarim refused on its very first charge: it stays counted, and the donor can be sent a link to give it again
const RECHARGE_LIKE = '⚠ צריך לחייב מחדש%';
const needsRecharge = d => !!d && d.status === 'paid' && String(d.note || '').startsWith('⚠ צריך לחייב מחדש');
// the new gift is paid: it takes the place of the refused one, so the campaign counts the donor once
try { db.exec(`CREATE TRIGGER IF NOT EXISTS recharge_replaced AFTER UPDATE OF status ON donations
  WHEN NEW.status='paid' AND OLD.status!='paid' AND NEW.resumed_from IS NOT NULL
  BEGIN UPDATE donations SET status='failed', reminded_at=datetime('now'), note='הוחלפה בתרומה #' || NEW.id || ' – הוראת הקבע הראשונה נדחתה בנדרים והתורם תרם שוב' WHERE id=NEW.resumed_from AND status='paid' AND note LIKE '⚠ צריך לחייב מחדש%'; END`); } catch (e) { console.error('recharge trigger', e.message); }
try { db.exec("ALTER TABLE users ADD COLUMN sender_terms TEXT DEFAULT ''"); } catch { }
const phKey = p => { let d = String(p || '').replace(/\D/g, ''); if (d.startsWith('972')) d = '0' + d.slice(3); return d.length >= 9 ? 'p:' + d : ''; };
const mlKey = m => { const e = String(m || '').trim().toLowerCase(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? 'm:' + e : ''; };
// every way a person can be named: the phone (as typed and as a local number), the mail, and the donor key of the book
const keysOf = r => { const raw = String((r && r.phone) || '').replace(/[-\s+]/g, ''); return [...new Set([phKey(r && r.phone), raw ? 'p:' + raw : '', mlKey(r && (r.email || r.mail)), (r && r.k) || ''].filter(Boolean))]; };
const SPQ = { con: db.prepare('SELECT created FROM consents WHERE org=? AND k=?'), out: db.prepare('SELECT created FROM optouts WHERE org=? AND k=?'),
  grant: db.prepare("INSERT INTO consents(org,k,src,created) VALUES(?,?,?,datetime('now')) ON CONFLICT(org,k) DO UPDATE SET src=excluded.src, created=excluded.created"),
  unout: db.prepare('DELETE FROM optouts WHERE org=? AND k=?'), log: db.prepare('INSERT INTO consent_log(org,k,act,src,text,ip,ua,ref) VALUES(?,?,?,?,?,?,?,?)') };
// what the donor saw beside the box, word for word, and which organisation the page belonged to
const CONSENT_TXT = org => `"מאשר/ת קבלת דיוור ועדכונים מהעמותה" · העמותה: ${org || ''}`;
function consentGrant(oid, r, src, req, ref, text) {
  const ks = keysOf(r).filter(k => !k.startsWith('d:')); if (!oid || !ks.length) return false;
  const ip = req ? String(req.ip || '') : '', ua = req ? String(req.get && req.get('user-agent') || '').slice(0, 200) : '';
  for (const k of ks) { SPQ.grant.run(oid, k, src); SPQ.unout.run(oid, k); SPQ.log.run(oid, k, 'grant', src, String(text || '').slice(0, 400), ip, ua, String(ref || '')); }
  return true;
}
const consentOf = (oid, r) => { let best = ''; for (const k of keysOf(r)) { const x = SPQ.con.get(oid, k); if (x && x.created > best) best = x.created; } return best; };
// removed from this organisation, or from every organisation on GiveIL after the last time they said yes
const optedOut = (oid, r, since = '') => { for (const k of keysOf(r)) { if (SPQ.out.get(oid, k)) return true; const g = SPQ.out.get(0, k); if (g && (!since || g.created >= since)) return true; } return false; };
const mktOk = (oid, r) => { const c = consentOf(oid, r); return !!c && !optedOut(oid, r, c); };
const senderOf = oid => { const u = db.prepare('SELECT org_name,org,phone,email FROM users WHERE id=?').get(oid) || {}; return { name: u.org_name || u.org || '', phone: u.phone || '', email: u.email || mailOf(oid) }; };
function unsubCode(oid, r) {
  const keys = JSON.stringify(keysOf(r).sort()); const have = db.prepare('SELECT code FROM unsub_links WHERE org=? AND keys=?').get(oid, keys); if (have) return have.code;
  for (let i = 0; i < 5; i++) { const code = crypto.randomBytes(6).toString('base64url'); try { db.prepare('INSERT INTO unsub_links(code,org,keys) VALUES(?,?,?)').run(code, oid, keys); return code; } catch { } }
  return '';
}
const unsubUrl = (oid, r) => `${CANON}/x/${unsubCode(oid, r)}`;
const adSubject = s => (/^\s*פרסומת/.test(s) ? s : 'פרסומת: ' + s);
// SMS are paid by the part (70 Hebrew characters), so they carry only what is needed: links without https://, the campaign's
// short name, the organisation without "(ע"ר)". An advertisement still opens with "פרסומת" and ends with a way to stop them;
// a service message (to the campaign's own ambassadors, a standing order to charge again) has neither, and opt-outs are still kept.
const bareUrl = u => String(u || '').replace(/^https?:\/\//, '');
const smsName = c => { const s = String(J(c.settings).shortName || '').trim(); if (s) return s.slice(0, 30); const t = String(c.title || '').split(/\s+[-–|:]\s+/)[0].trim(); return t.length <= 24 ? t : t.slice(0, 24).replace(/\s+\S*$/, ''); };
const orgShort = n => String(n || '').replace(/\s*\(?\s*ע["״~'׳]?ר\s*\)?\s*$/, '').trim();
const SVC_AUD = new Set(['ambassadors', 'recharge']);
const adText = (oid, r, text, svc) => { const t = String(text || '').trim(); if (svc) return t; const o = senderOf(oid); return `${/^\s*פרסומת/.test(t) ? '' : `פרסומת מ${orgShort(o.name) || 'העמותה'}:\n`}${t}\nלהסרה: ${bareUrl(unsubUrl(oid, r))}`; };
const tailOut = (oid, r) => `\nלהסרה מהודעות: ${unsubUrl(oid, r)}`;
const adFooter = (oid, r, why) => { const o = senderOf(oid), e = mail.esc; return `${why ? e(why) + ' ' : ''}נשלח על ידי ${e(o.name || 'העמותה')}${o.phone ? ' · ' + e(o.phone) : ''}${o.email ? ' · ' + e(o.email) : ''}. <a href="${unsubUrl(oid, r)}" style="color:#6b6762">להסרה מרשימת התפוצה</a>`; };
// the undertaking every organisation accepts before it sends: it is the sender, it writes only to people who agreed, and it carries the claims
const SENDER_V = '2026-12-15';
const SENDER_TERMS = [
  'העמותה היא השולחת והמפרסמת של כל הודעה שיוצאת מהחשבון שלה, במייל, ב-SMS, בוואטסאפ או בכל דרך אחרת. GiveIL מספקת כלי טכני בלבד, ואינה השולחת ואינה המפרסמת.',
  'העמותה תשלח דבר פרסומת, לרבות בקשה לתרומה, עדכון, ברכה או תזכורת, רק למי שנתן לה הסכמה מפורשת מראש, כנדרש בסעיף 30א לחוק התקשורת (בזק ושידורים), התשמ"ב-1982.',
  'כל אדם שהעמותה מוסיפה בעצמה (שגריר, מתחייב, תורם שהוזן ידנית או ברשימה) – העמותה מצהירה שקיבלה ממנו הסכמה כזו, ושתוכל להציג אותה אם תידרש.',
  'העמותה לא תסיר ולא תעקוף את הסימון "פרסומת", את פרטי השולח ואת קישור ההסרה שהמערכת מוסיפה, ותכבד מיד כל בקשת הסרה, גם כזו שהגיעה אליה בטלפון, במייל או בכל דרך אחרת.',
  'העמותה נושאת באחריות המלאה והבלעדית לכל תביעה, דרישה, קנס או פיצוי (לרבות פיצוי ללא הוכחת נזק) הנובעים מהודעה שנשלחה מהחשבון שלה, ותשפה את מפעילת GiveIL מיד עם דרישה ראשונה על כל סכום, הוצאה ושכר טרחת עורך דין שייגרמו לה בשל הודעה כזו.',
  'מפעילת GiveIL רשאית לעצור שליחה, להשעות את האפשרות לשלוח או את החשבון, ולמסור את פרטי העמותה לנמען או לרשות מוסמכת, ככל שהדין מחייב.',
  'האישור נשמר עם שם המאשר, התאריך, השעה וכתובת ה-IP, ומחייב את העמותה מרגע האישור.'
];
const senderOk = oid => { try { return J((db.prepare('SELECT sender_terms FROM users WHERE id=?').get(oid) || {}).sender_terms).v === SENDER_V; } catch { return false; } };
const needSender = (res, oid) => { if (senderOk(oid)) return false; res.status(428).json({ error: 'לפני שליחה צריך לאשר את התחייבות העמותה כשולחת הודעות', needTerms: true, v: SENDER_V, terms: SENDER_TERMS }); return true; };
app.get('/api/me/sender-terms', auth, (req, res) => { const oid = req.user.oid || req.user.id; const t = J((db.prepare('SELECT sender_terms FROM users WHERE id=?').get(oid) || {}).sender_terms); res.json({ accepted: t.v === SENDER_V, at: t.v === SENDER_V ? t.at : '', by: t.v === SENDER_V ? t.name : '', v: SENDER_V, terms: SENDER_TERMS }); });
app.post('/api/me/sender-terms', auth, (req, res) => {
  const oid = req.user.oid || req.user.id; if (!(req.body && req.body.agree === true && req.body.v === SENDER_V)) return bad(res, 'צריך לסמן שקראתם ומאשרים');
  const u = db.prepare('SELECT name,email FROM users WHERE id=?').get(req.user.id) || {};
  const rec = { v: SENDER_V, at: new Date().toISOString(), ip: String(req.ip || ''), ua: String(req.get('user-agent') || '').slice(0, 200), by: req.user.id, name: u.name || '', mail: u.email || '' };
  db.prepare('UPDATE users SET sender_terms=? WHERE id=?').run(JSON.stringify(rec), oid);
  logEvent('sender.terms', { uid: req.user.id, ip: req.ip, msg: `אושרה התחייבות השולח (${SENDER_V}) · ${u.name || ''}` });
  res.json({ ok: true, at: rec.at });
});
const ymIdx = d => d.getFullYear() * 12 + d.getMonth();
const ymd = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');   // the calendar day, whatever the server's clock zone
// A standing order is one donation row: the monthly sum and for how many months. The charges themselves
// are made by the clearing provider, so everything here is what the order says should happen - the
// schedule - and is labelled that way on the screen.
function standingOrders(oid) {
  const now = new Date(), nowI = ymIdx(now);
  return db.prepare(`SELECT ${donKey} k, d.id, d.name, IFNULL(d.phone,'') phone, IFNULL(d.MAIL,'') MAIL, d.amount, d.installments, d.paid_at, c.title, c.id cid
    FROM donations d JOIN campaigns c ON c.id=d.campaign_id
    WHERE c.user_id=? AND d.status='paid' AND d.test=0 AND d.monthly=1 ORDER BY d.paid_at DESC`.replace(/MAIL/g, 'email')).all(oid).map(d => {
    const months = d.installments > 1 ? d.installments : 0;                       // 0 = open-ended
    const per = Math.round((months ? d.amount / months : d.amount) * 100) / 100;
    const start = new Date(String(d.paid_at).replace(' ', 'T') + 'Z'), gone = Math.max(0, nowI - ymIdx(start));
    const done = months ? Math.min(months, gone + 1) : gone + 1, left = months ? months - done : null;
    const ended = !!months && gone >= months;
    const end = months ? new Date(start.getFullYear(), start.getMonth() + months - 1, start.getDate()) : null;
    const next = ended ? null : new Date(now.getFullYear(), now.getMonth() + (now.getDate() >= start.getDate() ? 1 : 0), Math.min(start.getDate(), 28));
    if (next && months && ymIdx(next) - ymIdx(start) >= months) { /* the last charge is already behind us this month */ }
    return { ...d, per, months, done, left, ended, day: start.getDate(), start: d.paid_at, end: end && ymd(end),
      next: next && (!months || ymIdx(next) - ymIdx(start) < months) ? ymd(next) : null,
      thisMonth: !ended, soon: !ended && left !== null && left <= 2 };
  });
}
app.get('/api/dbook/standing', auth, needDonors, (req, res) => {
  const all = standingOrders(req.user.oid), live = all.filter(o => !o.ended);
  const year = live.reduce((a, o) => a + o.per * (o.left === null ? 12 : Math.min(12, o.left + 1)), 0);
  res.json({ orders: all, active: live.length, month: Math.round(live.reduce((a, o) => a + o.per, 0)), year: Math.round(year),
    soon: live.filter(o => o.soon).length, ended: all.length - live.length });
});
// who a message goes to: groups worked out from the giving itself
const DSEG = {
  all: ['כל התורמים', () => true],
  once: ['תרמו פעם אחת בלבד', d => d.gifts === 1 && !d.monthly],
  repeat: ['תרמו יותר מפעם אחת', d => d.gifts > 1],
  lapsed: ['לא תרמו כבר שנה', d => d.lapsed],
  top: ['התורמים הגדולים', (d, x) => d.total >= x.topMin],
  monthly: ['בהוראת קבע', d => d.monthly > 0],
  ending: ['הוראת הקבע שלהם מסתיימת בקרוב', (d, x) => x.ending.has(d.k)],
  recent: ['תרמו בשלושת החודשים האחרונים', (d, x) => (d.last_at || '') >= x.d90],
  month: ['תרמו בחודש האחרון', (d, x) => (d.last_at || '') >= x.d30],
  fresh: ['תורמים חדשים מהחודש האחרון', (d, x) => (d.first_at || '') >= x.d30],
  anniv: ['שנה לתרומה הראשונה שלהם', (d, x) => { const f = String(d.first_at || '').slice(0, 10); return !!f && f.slice(0, 4) < x.today.slice(0, 4) && f.slice(5, 7) === x.today.slice(5, 7); }],
};
// The Hebrew calendar, read through the platform's own calendar support. Each holiday: the month as
// Node names it, the day, how many days it runs, and what is wished on it.
const HOLIDAYS = [
  ['Tishri', 1, 2, 'ראש השנה', 'שנה טובה ומתוקה', 'בפתח השנה החדשה רצינו לעצור רגע ולהגיד תודה. מה שעשינו בשנה שחלפה נעשה גם בזכותך.\n\nשתהיה לך ולמשפחתך שנה טובה ומתוקה, שנת בריאות ושמחה.'],
  ['Tishri', 10, 1, 'יום הכיפורים', 'גמר חתימה טובה', 'לקראת יום הכיפורים רצינו להודות לך על השותפות, ולאחל לך ולמשפחתך גמר חתימה טובה.'],
  ['Tishri', 15, 7, 'סוכות', 'חג סוכות שמח', 'בחג שכולו שמחה רצינו להגיד תודה על החלק שלך במה שאנחנו עושים, ולאחל לך ולמשפחתך חג שמח.'],
  ['Kislev', 25, 8, 'חנוכה', 'חג אורים שמח', 'בחנוכה מוסיפים כל ערב נר, וכל נר מוסיף אור. ככה בדיוק נראית התרומה שלך אצלנו.\n\nרצינו להגיד תודה, ולאחל לך ולמשפחתך חג אורים שמח.'],
  ['Adar', 14, 1, 'פורים', 'פורים שמח', 'פורים הוא חג של נתינה, ואת זה למדנו גם ממך. תודה על השותפות, ופורים שמח לך ולמשפחתך.'],
  ['Adar II', 14, 1, 'פורים', 'פורים שמח', 'פורים הוא חג של נתינה, ואת זה למדנו גם ממך. תודה על השותפות, ופורים שמח לך ולמשפחתך.'],
  ['Nisan', 15, 7, 'פסח', 'חג פסח כשר ושמח', 'לקראת ליל הסדר רצינו להגיד תודה. בזכות שותפים כמוך יש עוד משפחות שיושבות השנה לשולחן בלב שקט.\n\nחג פסח כשר ושמח לך ולכל המשפחה.'],
  ['Sivan', 6, 1, 'שבועות', 'חג שבועות שמח', 'לכבוד חג השבועות רצינו להודות לך על השותפות ולאחל לך ולמשפחתך חג שמח.'],
];
function nextHoliday() {
  const f = new Intl.DateTimeFormat('en-u-ca-hebrew', { day: 'numeric', month: 'long' });
  const heb = d => { const p = f.formatToParts(d); return [p.find(x => x.type === 'month').value, +p.find(x => x.type === 'day').value]; };
  for (let i = 0; i <= 21; i++) {                                         // look three weeks ahead
    const d = new Date(Date.now() + i * 864e5); const [m, day] = heb(d);
    for (const [hm, hd, len, name, wish, body] of HOLIDAYS) {
      if (m !== hm) continue;
      if (day === hd || (i === 0 && day > hd && day < hd + len)) return { name, wish, body, days: day === hd ? i : 0, now: i === 0 };
    }
  }
  return null;
}
// What the organisation itself wrote about a donor: full name, address, ID number, notes. Kept beside the donations, never mixed into them.
try { db.exec("CREATE TABLE IF NOT EXISTS donor_profiles(org INTEGER NOT NULL, k TEXT NOT NULL, data TEXT DEFAULT '{}', idnum TEXT DEFAULT '', updated TEXT DEFAULT (datetime('now')), PRIMARY KEY(org,k))"); } catch { }
const DP_FIELDS = { first: 60, last: 60, phone: 30, phone2: 30, email: 160, address: 160, city: 60, zip: 12, birthday: 10, title: 80, notes: 2000 };
const donorProfile = (oid, k) => { const r = db.prepare('SELECT data,idnum FROM donor_profiles WHERE org=? AND k=?').get(oid, k); if (!r) return {}; const d = J(r.data); if (r.idnum) d.idnum = decS(r.idnum) || ''; return d; };
const donorRows = (oid, test) => { const rows = donorRowsRaw(oid, test); const profs = db.prepare('SELECT k,data FROM donor_profiles WHERE org=?').all(oid); if (!profs.length) return rows;
  const by = Object.fromEntries(profs.map(r => [r.k, J(r.data)]));
  return rows.map(r => { const f = by[r.k]; if (!f) return r; const nm = [f.first, f.last].filter(Boolean).join(' ').trim(); return { ...r, name: nm || r.name, phone: f.phone || r.phone, email: f.email || r.email, city: f.city || '', noted: !!f.notes }; }); };
function donorAudience(oid) {
  const yr = new Date(); yr.setFullYear(yr.getFullYear() - 1); const yearAgo = yr.toISOString().slice(0, 10);
  const rows = donorRows(oid, false).map(r => ({ ...r, lapsed: !!(r.last_at && r.last_at < yearAgo) }));
  const sorted = rows.map(r => +r.total || 0).sort((a, b) => b - a);
  const x = { topMin: sorted.length ? Math.max(sorted[Math.max(0, Math.ceil(sorted.length * 0.1) - 1)], 1) : Infinity,
    ending: new Set(standingOrders(oid).filter(o => o.soon).map(o => o.k)), d90: new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10),
    d30: new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10), today: new Date().toISOString().slice(0, 10) };
  // `out` is everyone this organisation may not write to: no consent on record, or asked to be removed
  const out = new Set(), cnt = { optout: 0, noConsent: 0 };
  for (const r of rows) { const c = consentOf(oid, r); if (!c) { out.add(r.k); cnt.noConsent++; } else if (optedOut(oid, r, c)) { out.add(r.k); cnt.optout++; } }
  return { rows, x, out, cnt };
}
const unsubTok = (oid, k) => Buffer.from(oid + '|' + k).toString('base64url') + '.' + require('crypto').createHmac('sha256', SECRET).update('unsub|' + oid + '|' + k).digest('base64url').slice(0, 24);
const fillDonor = (t, d, org) => String(t || '').replace(/\{שם מלא\}/g, d.name || '').replace(/\{שם\}/g, String(d.name || '').trim().split(' ')[0] || 'שלום')
  .replace(/\{סכום\}/g, '₪' + Math.round(+d.total || 0).toLocaleString('en-US')).replace(/\{עמותה\}/g, org || '');
app.get('/api/dbook/audience', auth, needDonors, (req, res) => {
  const { rows, x, out, cnt: why } = donorAudience(req.user.oid);
  // what is worth writing right now, worked out from the calendar and from the giving itself
  const cnt = k => rows.filter(d => DSEG[k][1](d, x) && !out.has(d.k)).length, tips = [], h = nextHoliday();
  if (h && cnt('all')) tips.push({ tone: 'gold', seg: 'all', n: cnt('all'), title: h.now ? `${h.name} עכשיו` : h.days === 1 ? `${h.name} מחר` : `${h.name} בעוד ${h.days} ימים`, why: 'ברכת חג ותודה לכל התורמים, בנוסח מוכן שאפשר לשנות.', subject: `${h.wish} מ{עמותה}`, text: `שלום {שם},\n\n${h.body}\n\n{עמותה}` });
  if (cnt('ending')) tips.push({ tone: 'amber', seg: 'ending', n: cnt('ending'), title: 'הוראות קבע שעומדות להסתיים', why: 'פנייה עכשיו, לפני שההוראה נגמרת, היא הסיכוי הטוב ביותר לחידוש.' });
  if (cnt('month')) tips.push({ tone: 'green', seg: 'month', n: cnt('month'), title: 'תודה לתורמי החודש', why: 'מי שתרם בחודש האחרון ועוד לא שמע מכם מה התרומה שלו עשתה.', subject: '{שם}, תודה על התרומה', text: 'שלום {שם},\n\nתרמת לנו בחודש האחרון, ורצינו שתדע/י שזה לא נבלע. [משפט אחד על מה שנעשה בכסף]\n\nתודה מכל הלב,\n{עמותה}' });
  if (cnt('fresh')) tips.push({ tone: 'pink', seg: 'fresh', n: cnt('fresh'), title: 'ברוכים הבאים לתורמים חדשים', why: 'מי שתרם לכם לראשונה בחודש האחרון. מילה אישית עכשיו הופכת תורם חד-פעמי לשותף.', subject: '{שם}, ברוכים הבאים למשפחה של {עמותה}', text: 'שלום {שם},\n\nזו הייתה התרומה הראשונה שלך אלינו, ורצינו להגיד תודה ולהכיר.\n\n[שניים-שלושה משפטים על העמותה ומה היא עושה]\n\nשמחים שהצטרפת,\n{עמותה}' });
  if (cnt('anniv')) tips.push({ tone: 'cyan', seg: 'anniv', n: cnt('anniv'), title: 'שנה לתרומה הראשונה', why: 'תורמים שהחודש מלאה שנה או יותר מאז שתרמו לכם לראשונה. הזדמנות טבעית לחזור אליהם.', subject: '{שם}, עברה שנה', text: 'שלום {שם},\n\nהחודש לפני שנה תרמת לנו בפעם הראשונה. מאז [משפט על מה שקרה בשנה הזו].\n\nרצינו להגיד תודה שהיית שם מההתחלה.\n\n{עמותה}' });
  if (cnt('lapsed')) tips.push({ tone: 'violet', seg: 'lapsed', n: cnt('lapsed'), title: 'תורמים שלא שמענו מהם שנה', why: 'עדכון קצר על מה שהשתנה מאז התרומה האחרונה שלהם.' });
  res.json({ mailOn: mail.enabled(), optouts: why.optout, noConsent: why.noConsent, senderOk: senderOk(req.user.oid), tips, segments: Object.entries(DSEG).map(([k, [label, fn]]) => { const m = rows.filter(d => fn(d, x)); const ok = m.filter(d => !out.has(d.k));
    return { k, label, all: m.length, n: ok.length, mail: ok.filter(d => d.email).length, phone: ok.filter(d => d.phone).length }; }),
    sent: db.prepare("SELECT id,audience,text,total,sent,failed,created FROM messages WHERE campaign_id IS NULL AND user_id IN (SELECT id FROM users WHERE id=? OR parent_id=?) ORDER BY id DESC LIMIT 12").all(req.user.oid, req.user.oid) });
});
// the people of one group, each with the message already written to them - for WhatsApp, one tap each
app.get('/api/dbook/audience/:seg', auth, needDonors, (req, res) => {
  const seg = DSEG[req.params.seg]; if (!seg) return bad(res, 'not found', 404);
  const { rows, x, out } = donorAudience(req.user.oid); const org = (db.prepare('SELECT org_name,org FROM users WHERE id=?').get(req.user.oid) || {});
  res.json(rows.filter(d => seg[1](d, x) && !out.has(d.k)).slice(0, 500).map(d => ({ k: d.k, name: d.name, phone: d.phone, mail: d.email, total: d.total, text: adText(req.user.oid, d, fillDonor(req.query.text, d, org.org_name || org.org)) })));
});
app.post('/api/dbook/send', auth, needDonors, limit(6, 864e5), async (req, res) => {
  const b = req.body || {}, seg = DSEG[b.segment]; if (!seg) return bad(res, 'נא לבחור למי לשלוח');
  const subject = String(b.subject || '').trim().slice(0, 140), text = String(b.text || '').trim().slice(0, 3000);
  if (subject.length < 3) return bad(res, 'נא לכתוב נושא להודעה'); if (text.length < 10) return bad(res, 'ההודעה קצרה מדי');
  if (!mail.enabled()) return bad(res, 'שליחת מיילים עדיין לא מופעלת במערכת');
  const { rows, x, out } = donorAudience(req.user.oid); const list = rows.filter(d => seg[1](d, x) && d.email && !out.has(d.k));
  if (!list.length) return bad(res, 'בקבוצה הזו אין תורמים עם מייל שאישרו קבלת הודעות');
  if (!b.test && needSender(res, req.user.oid)) return; if (list.length > 2000) return bad(res, 'עד 2,000 נמענים בשליחה אחת');
  if (!b.test) { const om = orgMail(req.user.oid); if (list.length > om.left) return bad(res, `נשארו לכם ${om.left.toLocaleString('he-IL')} מיילים בדיוור החודש (מתוך ${om.cap.toLocaleString('he-IL')}), והשליחה הזו היא ל-${list.length.toLocaleString('he-IL')} נמענים. אפשר לבחור קבוצה קטנה יותר או לפנות אלינו להגדלה`, 402); }
  const o = db.prepare('SELECT org_name,org,email FROM users WHERE id=?').get(req.user.oid) || {}, org = o.org_name || o.org || '';
  if (b.test) { const me = req.user.email, d = list[0]; const r = await mail.send({ to: me, subject: '[בדיקה] ' + adSubject(fillDonor(subject, d, org)), html: donorMail(text, d, org, base(req), req.user.oid), replyTo: o.email }); return res.json({ ok: r.ok, test: true, to: me }); }
  const m = db.prepare('INSERT INTO messages(campaign_id,user_id,channel,audience,text,total) VALUES(NULL,?,?,?,?,?)').run(req.user.id, 'donors', b.segment, subject + '\n' + text, list.length);
  ev(req, 'donors.mail', { msg: `דיוור ל-${list.length} תורמים · ${seg[0]}` });
  res.json({ ok: true, queued: list.length });
  let sent = 0, failed = 0;
  for (const d of list) { try { const r = await mail.send({ to: d.email, subject: adSubject(fillDonor(subject, d, org)), html: donorMail(text, d, org, base(req), req.user.oid), replyTo: o.email }); if (r.ok) { sent++; countMsg(-req.user.oid, 'email', 1, 1); } else failed++; } catch { failed++; } await new Promise(z => setTimeout(z, 150)); }
  db.prepare('UPDATE messages SET sent=?,failed=? WHERE id=?').run(sent, failed, m.lastInsertRowid);
});
try { db.exec("CREATE TABLE IF NOT EXISTS dmail_design(org INTEGER PRIMARY KEY, cfg TEXT DEFAULT '{}')"); } catch { }
const DESIGN_DEF = { color: '#1c1917', logo: '', head: '', sign: '', btnText: '', btnUrl: '' };
const cleanDesign = x => { x = x || {}; const o = { ...DESIGN_DEF };
  if (/^#[0-9a-fA-F]{6}$/.test(x.color || '')) o.color = x.color;
  if (/^\/u\/[\w.-]+$/.test(x.logo || '')) o.logo = x.logo;
  o.head = String(x.head || '').trim().slice(0, 80); o.sign = String(x.sign || '').trim().slice(0, 300); o.btnText = String(x.btnText || '').trim().slice(0, 40);
  o.btnUrl = /^https:\/\/[^\s"'<>]{4,300}$/.test(x.btnUrl || '') ? x.btnUrl : ''; return o; };
const mailDesign = oid => { const g = cleanDesign(J((db.prepare('SELECT cfg FROM dmail_design WHERE org=?').get(oid) || {}).cfg)); if (!g.logo) { const o = db.prepare('SELECT logo FROM users WHERE id=?').get(oid); if (o && /^\/u\/[\w.-]+$/.test(o.logo || '')) g.logo = o.logo; } return g; };
// One mail to one donor, in the organisation's own look: its colour and logo on top, the words, an optional button, the signature.
function donorMail(text, d, org, b, oid, design) {
  const g = design || mailDesign(oid), e = mail.esc;
  const body = e(fillDonor(text, d, org)).split(/\n{2,}/).map(p => `<p style="margin:0 0 16px;line-height:1.75;white-space:pre-line">${p}</p>`).join('');
  const [r, gg, bb] = [1, 3, 5].map(i => parseInt(g.color.slice(i, i + 2), 16)), ink = (r * 299 + gg * 587 + bb * 114) / 1000 > 160 ? '#1c1917' : '#ffffff';
  const head = e(g.head || org || '');
  return `<!doctype html><html dir="rtl" lang="he"><body style="margin:0;background:#f5f5f4;font-family:Arial,Helvetica,sans-serif;color:#1c1917">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f4;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td align="center" style="background:${g.color};padding:${g.logo ? '22px 24px 18px' : '26px 24px'}">${g.logo ? `<img src="${b}${g.logo}" alt="${head}" height="56" style="display:block;margin:0 auto ${head ? '10px' : '0'};max-width:220px;height:56px;object-fit:contain">` : ''}${head ? `<div style="font-size:20px;font-weight:bold;color:${ink};line-height:1.3">${head}</div>` : ''}</td></tr>
<tr><td style="padding:28px 26px 8px;font-size:16px;text-align:right" dir="rtl">${body}${g.btnText && g.btnUrl ? `<p style="margin:8px 0 22px;text-align:center"><a href="${e(g.btnUrl)}" style="display:inline-block;background:${g.color};color:${ink};text-decoration:none;font-weight:bold;font-size:16px;padding:14px 30px;border-radius:999px">${e(g.btnText)}</a></p>` : ''}${g.sign ? `<p style="margin:0 0 20px;line-height:1.7;white-space:pre-line;color:#44403c">${e(g.sign)}</p>` : ''}</td></tr>
</table>
<p style="max-width:560px;margin:14px auto 0;font-size:12px;line-height:1.6;color:#78716c;text-align:center">${adFooter(oid, d, `קיבלתם את ההודעה כי אישרתם לקבל עדכונים מ${org || 'העמותה'}.`)}</p>
</td></tr></table></body></html>`;
}
app.get('/api/dbook/sent', auth, needDonors, (req, res) => res.json({ sent: db.prepare("SELECT m.id,m.audience,m.text,m.total,m.sent,m.failed,m.created FROM messages m JOIN users u ON u.id=m.user_id WHERE m.channel='donors' AND (u.id=? OR u.parent_id=?) ORDER BY m.id DESC LIMIT 100").all(req.user.oid, req.user.oid).map(m => ({ ...m, label: (DSEG[m.audience] || [m.audience])[0] })), auto: Object.entries(DAUTO).map(([k, v]) => ({ k, label: v[0], n: db.prepare('SELECT COUNT(*) n FROM dauto_log WHERE org=? AND kind=?').get(req.user.oid, k).n })).filter(x => x.n) }));
app.get('/api/dbook/design', auth, needDonors, (req, res) => { const o = db.prepare('SELECT org_name,org FROM users WHERE id=?').get(req.user.oid) || {}; res.json({ design: mailDesign(req.user.oid), org: o.org_name || o.org || '' }); });
app.put('/api/dbook/design', auth, needDonors, (req, res) => { if (req.user.sub) return bad(res, 'auth', 403); const g = cleanDesign(req.body || {});
  db.prepare('INSERT INTO dmail_design(org,cfg) VALUES(?,?) ON CONFLICT(org) DO UPDATE SET cfg=excluded.cfg').run(req.user.oid, JSON.stringify(g)); res.json({ ok: true, design: g }); });
// what the donor will see: the same builder that sends, with a sample donor
app.post('/api/dbook/preview', auth, needDonors, limit(240, 600000), (req, res) => { const b = req.body || {};
  const o = db.prepare('SELECT org_name,org FROM users WHERE id=?').get(req.user.oid) || {}, org = o.org_name || o.org || '';
  const d = donorAudience(req.user.oid).rows[0] || { k: 'd:0', name: 'ישראל ישראלי', total: 360 };
  res.json({ subject: adSubject(fillDonor(String(b.subject || '').slice(0, 140), d, org)), to: d.name || '', html: donorMail(String(b.text || '').slice(0, 3000), d, org, base(req), req.user.oid, b.design ? cleanDesign(b.design) : null) }); });
// one click, no login: the donor is off this nonprofit's list from now on.
// /u/ is where uploaded pictures live, so the old address answers only a real, signed token and lets every file through.
const unsubTokH = (req, res, next) => {
  const [p, sig] = String(req.params.tok || '').split('.'); let oid = 0, k = '';
  try { const raw = Buffer.from(p, 'base64url').toString(); const i = raw.indexOf('|'); oid = +raw.slice(0, i); k = raw.slice(i + 1); } catch { }
  const page = t => res.type('html').send(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><div dir=rtl style="font-family:system-ui,sans-serif;max-width:460px;margin:18vh auto;padding:0 22px;text-align:center;line-height:1.7"><h2 style="margin:0 0 8px">${t[0]}</h2><p style="color:#666;margin:0">${t[1]}</p></div>`);
  if (!oid || !k || unsubTok(oid, k) !== req.params.tok) { if (req.path.startsWith('/u/')) return next(); return page(['הקישור לא תקין', 'אפשר להשיב למייל שקיבלתם ולבקש הסרה.']); }
  // opening only asks (mail services open links by themselves to check them); the button, or the mail app's own
  // one-click removal, which sends a POST, removes
  if (req.method !== 'POST') return unsubAsk(res, senderOf(oid), req.originalUrl.split('?')[0]);
  db.prepare('INSERT OR IGNORE INTO optouts(org,k) VALUES(?,?)').run(oid, k); SPQ.log.run(oid, k, 'revoke', 'link', '', String(req.ip || ''), String(req.get('user-agent') || '').slice(0, 200), '');
  page(['הוסרתם מרשימת התפוצה', 'לא תקבלו יותר הודעות מהעמותה הזו. תודה על התרומה.']);
};
app.get(['/unsub/:tok', '/u/:tok'], unsubTokH); app.post(['/unsub/:tok', '/u/:tok'], unsubTokH);
const unsubPage = (res, o, code, all, done) => res.type('html').send(`<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>הסרה מרשימת התפוצה</title><meta name="robots" content="noindex">
<body style="margin:0;background:#f5f5f4;font-family:system-ui,-apple-system,Segoe UI,Arial,sans-serif;color:#1c1917"><main style="max-width:470px;margin:12vh auto;padding:0 20px;text-align:center;line-height:1.7">
<div style="width:58px;height:58px;border-radius:50%;background:#dcfce7;color:#15803d;display:grid;place-items:center;margin:0 auto 14px;font-size:28px">✓</div>
<h1 style="font-size:23px;margin:0 0 8px">${all ? 'הוסרתם מכל העמותות ב-GiveIL' : 'הוסרתם מרשימת התפוצה'}</h1>
<p style="margin:0 0 18px;color:#57534e">${all ? 'לא תקבלו יותר הודעות פרסומת מאף עמותה שמשתמשת ב-GiveIL.' : `לא תקבלו יותר הודעות פרסומת מ${mail.esc(o.name || 'העמותה')}, לא במייל, לא ב-SMS ולא בוואטסאפ.`}</p>
${all ? '' : `<form method="post" action="/x/${code}/all" style="margin:0 0 22px"><button style="font:inherit;font-weight:600;background:#fff;border:1px solid #d6d3d1;border-radius:999px;padding:11px 20px;cursor:pointer">הסרה גם מכל שאר העמותות ב-GiveIL</button></form>`}
<div style="background:#fff;border:1px solid #e7e5e4;border-radius:14px;padding:14px 16px;font-size:14px;color:#57534e;text-align:right"><b style="color:#1c1917">השולח:</b> ${mail.esc(o.name || 'העמותה')}${o.phone ? ` · <span dir="ltr">${mail.esc(o.phone)}</span>` : ''}${o.email ? ` · <span dir="ltr">${mail.esc(o.email)}</span>` : ''}<br>הבקשה נשמרה ${done || 'עכשיו'}. אם הגיעה אליכם הודעה נוספת, אפשר לפנות לשולח או אלינו בכתובת <span dir="ltr">hello${String.fromCharCode(64)}giveil.com</span>.</div>
</main></body></html>`);
const unsubDo = (req, all) => { const l = db.prepare('SELECT * FROM unsub_links WHERE code=?').get(String(req.params.code || '')); if (!l) return null;
  const keys = J(l.keys) || []; for (const k of keys) { db.prepare('INSERT OR IGNORE INTO optouts(org,k) VALUES(?,?)').run(all ? 0 : l.org, k); SPQ.log.run(all ? 0 : l.org, k, 'revoke', all ? 'link-all' : 'link', '', String(req.ip || ''), String(req.get('user-agent') || '').slice(0, 200), l.code); }
  return l; };
// Opening the link only asks; the press on the button removes. Phones, WhatsApp and mail services open every link in a
// message by themselves to draw a preview or check it for spam (Google's servers opened dozens of these within a minute
// of one SMS round), and a removal on opening took people off the list who never asked for it. Those robots don't press buttons.
const unsubNo = res => res.status(404).type('html').send('<!doctype html><meta charset=utf-8><div dir=rtl style="font-family:system-ui;max-width:440px;margin:18vh auto;text-align:center;padding:0 20px"><h2>הקישור לא נמצא</h2><p style="color:#666">אפשר להשיב להודעה שקיבלתם ולבקש הסרה, והיא תטופל.</p></div>');
const unsubAsk = (res, o, action) => res.type('html').send(`<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>הסרה מרשימת התפוצה</title><meta name="robots" content="noindex">
<body style="margin:0;background:#f5f5f4;font-family:system-ui,-apple-system,Segoe UI,Arial,sans-serif;color:#1c1917"><main style="max-width:470px;margin:14vh auto;padding:0 20px;text-align:center;line-height:1.7">
<h1 style="font-size:23px;margin:0 0 8px">הסרה מרשימת התפוצה</h1><p style="margin:0 0 22px;color:#57534e">לחיצה על הכפתור תסיר אתכם מההודעות של ${mail.esc(o.name || 'העמותה')}: מייל, SMS ווואטסאפ.</p>
<form method="post" action="${action}" style="margin:0"><button style="font:inherit;font-size:17px;font-weight:700;background:#1c1917;color:#fff;border:0;border-radius:999px;padding:14px 30px;cursor:pointer">הסירו אותי</button></form>
</main></body></html>`);
app.get('/x/:code', limit(120, 60000), (req, res) => { const l = db.prepare('SELECT * FROM unsub_links WHERE code=?').get(String(req.params.code || '')); if (!l) return unsubNo(res); unsubAsk(res, senderOf(l.org), '/x/' + encodeURIComponent(l.code)); });
app.post('/x/:code', limit(60, 60000), (req, res) => { const l = unsubDo(req, false); if (!l) return unsubNo(res); unsubPage(res, senderOf(l.org), l.code, false); });
// undo the removals made by those robots before the button: only a robot's own visit (a preview or spam checker, or the
// out-of-date desktop Chrome that Google's checkers present), and only where nobody removed the same person by hand. Once.
setTimeout(() => { try { if (!db.prepare("SELECT 1 FROM kv WHERE k='unsub_bot_fix'").get()) {
  const BOT = /^(WhatsApp|antispam|facebookexternalhit|TelegramBot|Twitterbot|Slackbot|Googlebot|bingbot|LinkedInBot|Discordbot|SkypeUriPreview|Applebot|Google-|Mozilla\/5\.0 \(X11; Linux x86_64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/139\.0\.0\.0 Safari\/537\.36$)/i;
  const rows = db.prepare("SELECT org,k,ua FROM consent_log WHERE act='revoke' AND src='link' AND ref!=''").all(); const by = new Map();
  for (const r of rows) { const id = r.org + '|' + r.k, b = BOT.test(String(r.ua || '')); const v = by.get(id); by.set(id, { org: r.org, k: r.k, bot: (v ? v.bot : true) && b }); }
  let n = 0; for (const v of by.values()) if (v.bot && db.prepare('DELETE FROM optouts WHERE org=? AND k=?').run(v.org, v.k).changes) { SPQ.log.run(v.org, v.k, 'restore', 'bot-preview', 'removal by an automatic link preview, not by the person', '', '', ''); n++; }
  setKV('unsub_bot_fix', { at: new Date().toISOString(), restored: n }); console.log('unsub bot fix: restored', n, 'of', by.size);
} } catch (e) { console.log('unsub bot fix failed', e.message); } }, 4000);

app.post('/x/:code/all', limit(60, 60000), (req, res) => { const l = unsubDo(req, true); if (!l) return res.redirect('/x/' + encodeURIComponent(req.params.code)); unsubPage(res, senderOf(l.org), l.code, true); });

// ---- saved clearing connections: connect a provider once, use it in any campaign (subscription only) ----
try { db.exec("CREATE TABLE IF NOT EXISTS gateways(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, name TEXT DEFAULT '', cfg TEXT DEFAULT '{}', created TEXT DEFAULT (datetime('now')))"); } catch { }
const gwFp = cfg => provFp(Object.fromEntries([['type', (cfg || {}).type || ''], ...(((providers[(cfg || {}).type] || {}).fields) || []).map(f => [f.k, String((cfg || {})[f.k] || '')])]));
const gwOut = g => { const cfg = PV_(g.cfg); return { id: g.id, name: g.name, type: cfg.type, typeName: (providers[cfg.type] || {}).label || cfg.type, cfg: provMask(cfg), summary: (((providers[cfg.type] || {}).fields) || []).filter(f => PROV_ID_KEYS.includes(f.k) && cfg[f.k] && !SECRET_KEYS.has(f.k) && f.k !== 'apiValid').map(f => (f.l || f.k) + ': ' + String(cfg[f.k]).slice(0, 60)).join(' · '), created: g.created,
  used: db.prepare('SELECT id,title,provider FROM campaigns WHERE user_id=?').all(g.user_id).filter(c => gwFp(PV_(c.provider)) === gwFp(cfg)).map(c => ({ id: c.id, title: c.title })) }; };
const gwClean = (b, cur = {}) => { const o = { ...cur }; const t = providers[b.type] ? b.type : cur.type; if (!t || !providers[t] || NO_MANUAL.includes(t) || t === 'test') return null; o.type = t;
  for (const f of providers[t].fields || []) { const v = b[f.k]; if (v === undefined || isMasked(v)) continue; o[f.k] = String(v).trim().slice(0, 300); }
  for (const f of providers[t].fields || []) if (f.required && !o[f.k]) return { missing: f.l };
  return o; };
app.get('/api/gateways', auth, needDonors, (req, res) => res.json({ list: db.prepare('SELECT * FROM gateways WHERE user_id=? ORDER BY id DESC').all(req.user.oid).map(gwOut),
  types: Object.entries(providers).filter(([k]) => !NO_MANUAL.includes(k) && k !== 'test').map(([k, v]) => ({ k, name: v.label || k, fields: v.fields || [] })) }));
app.post('/api/gateways', auth, needDonors, (req, res) => {
  if (req.user.sub) return bad(res, 'auth', 403);
  const b = req.body || {}, cfg = gwClean(b.provider || {}); if (!cfg) return bad(res, 'נא לבחור ספק סליקה'); if (cfg.missing) return bad(res, 'חסר: ' + cfg.missing);
  if (db.prepare('SELECT COUNT(*) n FROM gateways WHERE user_id=?').get(req.user.oid).n >= 20) return bad(res, 'עד 20 חיבורים שמורים');
  const r = db.prepare('INSERT INTO gateways(user_id,name,cfg) VALUES(?,?,?)').run(req.user.oid, String(b.name || '').trim().slice(0, 60) || (providers[cfg.type].label || cfg.type), provEnc(cfg));
  ev(req, 'gateway.add', { level: 'warn', msg: provSummary(cfg) }); res.json({ ok: true, id: r.lastInsertRowid });
});
app.put('/api/gateways/:id', auth, needDonors, (req, res) => {
  if (req.user.sub) return bad(res, 'auth', 403);
  const g = db.prepare('SELECT * FROM gateways WHERE id=? AND user_id=?').get(req.params.id, req.user.oid); if (!g) return bad(res, 'not found', 404);
  const b = req.body || {}, cfg = gwClean(b.provider || {}, PV_(g.cfg)); if (!cfg) return bad(res, 'נא לבחור ספק סליקה'); if (cfg.missing) return bad(res, 'חסר: ' + cfg.missing);
  db.prepare('UPDATE gateways SET name=?, cfg=? WHERE id=?').run(String(b.name || g.name).trim().slice(0, 60), provEnc(cfg), g.id);
  ev(req, 'gateway.change', { level: 'warn', msg: provSummary(cfg) }); res.json({ ok: true });
});
app.delete('/api/gateways/:id', auth, needDonors, (req, res) => { if (req.user.sub) return bad(res, 'auth', 403); db.prepare('DELETE FROM gateways WHERE id=? AND user_id=?').run(req.params.id, req.user.oid); res.json({ ok: true }); });
// ---- standing donation page for the organization's own site (subscription): one campaign with no end date, made from "דף תרומה לאתר" ----
const standingOf = oid => db.prepare("SELECT * FROM campaigns WHERE user_id=? AND json_extract(settings,'$.standing')=1 ORDER BY id LIMIT 1").get(oid);
const standingOut = c => { if (!c) return null; const st = J(c.settings), pv = PV_(c.provider), t = pv.type || 'test'; return { id: c.id, slug: c.slug, title: c.title, status: c.status, provider: t, providerOk: t !== 'test' && st.providerOk === provFp(pv), live: c.status === 'live' && !st.offAir }; };
app.get('/api/standing', auth, needDonors, (req, res) => res.json({ c: standingOut(standingOf(req.user.oid)) }));
app.post('/api/standing', auth, needDonors, (req, res) => {
  if (req.user.sub) return bad(res, 'auth', 403);
  const had = standingOf(req.user.oid); if (had) return res.json({ c: standingOut(had) });
  const u = db.prepare('SELECT org_name,org FROM users WHERE id=?').get(req.user.oid) || {};
  const org = String(u.org_name || u.org || '').trim().slice(0, 100);
  let slug = slugify(org) + '-donate'; if (slug.startsWith('p-')) slug = 'donate-' + crypto.randomBytes(3).toString('hex');
  while (db.prepare('SELECT 1 FROM campaigns WHERE slug=?').get(slug)) slug = slug.replace(/-[0-9a-f]{4}$/, '') + '-' + crypto.randomBytes(2).toString('hex');
  const st = { standing: 1, showDonors: false, allowAnon: true, allowMonthly: true, allowJoin: false, installments: 12, minAmount: 10, presets: [100, 180, 360, 500, 1000, 1800], thanks: 'תודה רבה! התרומה שלך התקבלה.' };
  // clearing: the connection of the organization's latest campaign that went live, which we already checked; otherwise it is connected in the campaign as usual
  const prev = db.prepare("SELECT provider,settings FROM campaigns WHERE user_id=? AND COALESCE(live_at,'')!='' ORDER BY live_at DESC LIMIT 1").get(req.user.oid);
  let provider = null;
  if (prev && (PV_(prev.provider).type || 'test') !== 'test' && !NO_MANUAL.includes(PV_(prev.provider).type)) { const ps = J(prev.settings); provider = prev.provider; if (ps.providerOk) st.providerOk = ps.providerOk; if (ps.org) st.org = ps.org; }
  const r = db.prepare("INSERT INTO campaigns(user_id,slug,title,subtitle,goal,multiplier,start_at,end_at,currency,settings,provider) VALUES(?,?,?,?,0,1,?,'','ILS',?,?)").run(req.user.oid, slug, org ? 'תרומה ל' + org : 'תרומה לעמותה', '', new Date().toISOString().slice(0, 16), JSON.stringify(st), provider || '{"type":"test"}');
  ev(req, 'campaign.create', { cid: r.lastInsertRowid, msg: 'standing donation page' });
  res.json({ c: standingOut(db.prepare('SELECT * FROM campaigns WHERE id=?').get(r.lastInsertRowid)) });
});
// keep the connection a campaign already has, under a name
app.post('/api/gateways/from/:cid', auth, needDonors, (req, res) => {
  if (req.user.sub) return bad(res, 'auth', 403);
  const c = db.prepare('SELECT * FROM campaigns WHERE id=? AND user_id=?').get(req.params.cid, req.user.oid); if (!c) return bad(res, 'not found', 404);
  const cfg = PV_(c.provider); if (!cfg.type || cfg.type === 'test' || NO_MANUAL.includes(cfg.type)) return bad(res, 'לקמפיין הזה עוד אין ספק סליקה מחובר');
  if (db.prepare('SELECT * FROM gateways WHERE user_id=?').all(req.user.oid).some(g => gwFp(PV_(g.cfg)) === gwFp(cfg))) return bad(res, 'החיבור הזה כבר שמור אצלכם');
  const r = db.prepare('INSERT INTO gateways(user_id,name,cfg) VALUES(?,?,?)').run(req.user.oid, String((req.body || {}).name || '').trim().slice(0, 60) || ((providers[cfg.type] || {}).label || cfg.type), provEnc(cfg));
  res.json({ ok: true, id: r.lastInsertRowid });
});

// ---- messages that go out by themselves (subscription only) ----
try { db.exec("CREATE TABLE IF NOT EXISTS dauto_cfg(org INTEGER PRIMARY KEY, cfg TEXT DEFAULT '{}')"); db.exec("CREATE TABLE IF NOT EXISTS dauto_log(org INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, created TEXT DEFAULT (datetime('now')), PRIMARY KEY(org,kind,ref))"); } catch { }
const DAUTO = {
  welcome: ['ברוכים הבאים לתורם חדש', 'יום אחרי התרומה הראשונה של תורם', '{שם}, שמחים שהצטרפת אלינו', 'שלום {שם},\n\nאתמול תרמת לנו בפעם הראשונה, ורצינו להגיד תודה אישית.\n\nכל תרומה אצלנו הולכת ישר לעשייה, ונשמח לעדכן אותך מדי פעם במה שהיא מאפשרת.\n\nתודה שבחרת להיות חלק,\n{עמותה}'],
  ending: ['הוראת קבע לפני סיום', 'כשנשאר להוראת הקבע חיוב אחד', '{שם}, הוראת הקבע שלך מסתיימת בקרוב', 'שלום {שם},\n\nהוראת הקבע שלך אצלנו עומדת להסתיים בחודש הבא. התרומה הקבועה שלך היא מה שמאפשר לנו לתכנן קדימה, ואנחנו מודים לך עליה מאוד.\n\nנשמח אם תבחר/י לחדש אותה. אפשר פשוט להשיב למייל הזה ונחזור אליך.\n\nתודה על כל מה שנתת,\n{עמותה}'],
  anniv: ['שנה לתרומה הראשונה', 'ביום השנה לתרומה הראשונה של תורם', '{שם}, עברה שנה', 'שלום {שם},\n\nהיום לפני שנה תרמת לנו בפעם הראשונה. רצינו לעצור רגע ולהגיד תודה שהיית איתנו מההתחלה.\n\nמאז תרמת לנו {סכום}, וזה נמצא בכל מה שעשינו השנה.\n\nבהערכה,\n{עמותה}'],
  holiday: ['ברכת חג לכל התורמים', 'יום לפני כל חג, לכל התורמים', '', ''],
};
const dautoCfg = oid => J((db.prepare('SELECT cfg FROM dauto_cfg WHERE org=?').get(oid) || {}).cfg);
app.get('/api/dbook/auto', auth, needDonors, (req, res) => { const cfg = dautoCfg(req.user.oid); const h = nextHoliday();
  res.json({ mailOn: mail.enabled(), next: h ? { name: h.name, days: h.days, now: h.now } : null, items: Object.entries(DAUTO).map(([k, [label, when, subject, text]]) => ({ k, label, when, on: !!(cfg[k] || {}).on, subject: (cfg[k] || {}).subject || subject, text: (cfg[k] || {}).text || text, editable: k !== 'holiday',
    sent: db.prepare('SELECT COUNT(*) n FROM dauto_log WHERE org=? AND kind=?').get(req.user.oid, k).n })) }); });
app.put('/api/dbook/auto', auth, needDonors, (req, res) => {
  if (req.user.sub) return bad(res, 'auth', 403);
  const b = req.body || {}, cfg = dautoCfg(req.user.oid);
  if (Object.keys(DAUTO).some(k => b[k] && b[k].on) && needSender(res, req.user.oid)) return;
  for (const k of Object.keys(DAUTO)) if (b[k]) { const x = b[k]; const t = String(x.text || '').slice(0, 3000); if (/\[[^\]]+\]/.test(t)) return bad(res, 'בהודעה אוטומטית אי אפשר להשאיר סוגריים מרובעים שמחכים למילוי');
    cfg[k] = { on: !!x.on, subject: String(x.subject || '').slice(0, 140), text: t }; }
  db.prepare('INSERT INTO dauto_cfg(org,cfg) VALUES(?,?) ON CONFLICT(org) DO UPDATE SET cfg=excluded.cfg').run(req.user.oid, JSON.stringify(cfg)); res.json({ ok: true });
});
// The runner. Once an hour, in daytime Israel hours, never on Shabbat. Every message is logged before it
// is sent, under a key that can exist only once, so nothing is ever sent to the same person twice.
async function dautoRun() {
  if (!mail.enabled()) return;
  const il = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' })), hr = il.getHours(), wd = il.getDay();
  if (hr < 9 || hr >= 20 || wd === 6 || (wd === 5 && hr >= 14)) return;
  const today = ymd(il), yest = ymd(new Date(il.getTime() - 864e5)), h = nextHoliday();
  const mark = db.prepare('INSERT OR IGNORE INTO dauto_log(org,kind,ref) VALUES(?,?,?)');
  for (const row of db.prepare('SELECT org,cfg FROM dauto_cfg').all()) {
    try {
      const cfg = J(row.cfg); if (!Object.values(cfg).some(x => x && x.on)) continue;
      const u = db.prepare('SELECT * FROM users WHERE id=?').get(row.org); if (!u || u.blocked || !planActive(u) || !senderOk(row.org)) continue;
      const { rows, out } = donorAudience(row.org), org = u.org_name || u.org || '', can = d => d.email && !out.has(d.k); let budget = 300;
      const go = async (kind, d, ref, subject, text) => { if (budget <= 0 || !can(d) || !mark.run(row.org, kind, ref).changes) return; budget--;
        try { const r = await mail.send({ to: d.email, subject: adSubject(fillDonor(subject, d, org)), html: donorMail(text, d, org, CANON, row.org), replyTo: u.email }); if (r && r.ok) countMsg(-row.org, 'email', 1, 1); } catch { } await new Promise(z => setTimeout(z, 150)); };
      const T = k => [(cfg[k] || {}).subject || DAUTO[k][2], (cfg[k] || {}).text || DAUTO[k][3]];
      if ((cfg.welcome || {}).on) for (const d of rows.filter(d => d.gifts === 1 && String(d.first_at || '').slice(0, 10) === yest)) await go('welcome', d, d.k, ...T('welcome'));
      if ((cfg.anniv || {}).on) for (const d of rows.filter(d => { const f = String(d.first_at || '').slice(0, 10); return f && f.slice(0, 4) < today.slice(0, 4) && f.slice(5) === today.slice(5); })) await go('anniv', d, d.k + '|' + today.slice(0, 4), ...T('anniv'));
      if ((cfg.ending || {}).on) { const by = Object.fromEntries(rows.map(d => [d.k, d])); for (const o of standingOrders(row.org).filter(o => !o.ended && o.left === 1)) if (by[o.k]) await go('ending', by[o.k], 'o' + o.id, ...T('ending')); }
      if ((cfg.holiday || {}).on && h && (h.days === 1 || (h.days === 2 && wd === 5))) for (const d of rows) await go('holiday', d, h.name + '|' + today.slice(0, 4) + '|' + d.k, `${h.wish} מ{עמותה}`, `שלום {שם},\n\n${h.body}\n\n{עמותה}`);
    } catch (e) { console.error('dauto', row.org, e.message); }
  }
}
setInterval(() => dautoRun().catch(() => { }), 3600e3); setTimeout(() => dautoRun().catch(() => { }), 90e3);
app.get('/api/admin/payments', auth, admOnly, (_, res) => res.json(db.prepare("SELECT p.*, u.email, u.org_name, u.org, c.title FROM payments p LEFT JOIN users u ON u.id=p.user_id LEFT JOIN campaigns c ON c.id=p.campaign_id ORDER BY p.status='pending' DESC, p.id DESC LIMIT 200").all()));
app.post('/api/admin/payments/:id', auth, admOnly, (req, res) => {
  const pay = db.prepare('SELECT * FROM payments WHERE id=?').get(req.params.id); if (!pay) return bad(res, 'not found', 404);
  const st = req.body?.status === 'rejected' ? 'rejected' : 'approved';
  db.prepare("UPDATE payments SET status=?, note=?, approved_at=datetime('now') WHERE id=?").run(st, String(req.body?.note || '').slice(0, 300), pay.id); ev(req, 'admin.payment', { cid: pay.campaign_id, msg: `#${pay.id} ${st === 'approved' ? 'אושר' : 'נדחה'} · ₪${pay.amount}`, meta: { target: pay.user_id } });
  if (st === 'approved') {
    if (pay.kind === 'sms') smsPackAdd(pay.user_id, pay.campaign_id, pay.id, pay.amount, pay.qty);
    else if (pay.kind === 'campaign' && pay.campaign_id) db.prepare('UPDATE campaigns SET paid=1 WHERE id=?').run(pay.campaign_id);
    else { const u = db.prepare('SELECT plan_until FROM users WHERE id=?').get(pay.user_id); db.prepare("UPDATE users SET plan='annual', plan_until=? WHERE id=?").run((pay.kind === 'yearly' ? addYear : addMonth)(u.plan_until), pay.user_id); }
  }
  if (st === 'approved' && mail.enabled()) { const u = db.prepare('SELECT email,name FROM users WHERE id=?').get(pay.user_id); const B = process.env.BASE_URL || ''; if (u) mail.send({ to: u.email || mailOf(pay.user_id), subject: 'התשלום אושר – אפשר לעלות לאוויר 🚀', html: mail.layout('התשלום אושר ✓', `<p>שלום ${mail.esc(u.name || '')}, התשלום התקבל ואושר. אפשר להעלות את הקמפיין לאוויר: <a href="${B}/app${pay.campaign_id ? '#/c/' + pay.campaign_id + '/overview' : ''}">כניסה לחשבון</a>.</p>`) }).catch(() => { }); }
  res.json({ ok: true });
});
app.get('/api/admin/providers', auth, admOnly, (_, res) => { const rows = db.prepare("SELECT c.id,c.title,c.slug,c.status,c.provider,c.settings,u.email,u.org_name,u.org,u.org_number,u.phone FROM campaigns c LEFT JOIN users u ON u.id=c.user_id WHERE c.settings LIKE '%providerReview%' ORDER BY c.id DESC LIMIT 100").all(); res.json(rows.map(r => { const st = J(r.settings), cfg = PV_(r.provider); return { id: r.id, title: r.title, slug: r.slug, status: r.status, email: r.email, org: (st.org && st.org.name ? st.org.name + ' (דרך סוכנות: ' + (r.org || '') + ')' : r.org_name || r.org), orgNumber: (st.org && st.org.number) || r.org_number, phone: r.phone, corg: st.org || null, provider: provSummary(cfg), review: st.providerReview, approved: st.providerOk === provFp(cfg) }; })); });
app.post('/api/admin/campaigns/:id/provider', auth, admOnly, (req, res) => { const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(req.params.id); if (!c) return bad(res, 'not found', 404); const st = J(c.settings), cfg = PV_(c.provider); const ok = req.body?.status !== 'rejected'; st.providerOk = ok ? provFp(cfg) : ''; st.providerReview = { ...(st.providerReview || {}), fp: provFp(cfg), status: ok ? 'approved' : 'rejected', note: String(req.body?.note || '').slice(0, 300), by: new Date().toISOString() }; db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify(st), c.id); const u = db.prepare('SELECT email,name FROM users WHERE id=?').get(c.user_id); if (mail.enabled() && u) mail.send({ to: u.email || mailOf(c.user_id), subject: ok ? 'פרטי הסליקה אושרו – אפשר לעלות לאוויר' : 'פרטי הסליקה לא אושרו', html: mail.layout(ok ? 'הסליקה אושרה ✓' : 'נדרש תיקון בסליקה', ok ? `<p>שלום ${mail.esc(u.name || '')}, חשבון הסליקה של "${mail.esc(c.title)}" אומת. אפשר להעלות את הקמפיין לאוויר.</p>` : `<p>שלום ${mail.esc(u.name || '')}, לא הצלחנו לאמת שחשבון הסליקה שייך לעמותה${st.providerReview.note ? ': ' + mail.esc(st.providerReview.note) : ''}. נא לבדוק את הפרטים או לפנות אלינו.</p>`) }).catch(() => { }); ev(req, 'admin.provider', { cid: c.id, msg: `${c.title}: ${ok ? 'אושר' : 'נדחה'}` }); res.json({ ok: true }); });
app.post('/api/admin/users/:id/pricing', auth, admOnly, (req, res) => {
  const num = v => (v === '' || v === null || v === undefined) ? null : Math.max(0, Math.round(+v || 0));
  const pc = num(req.body?.campaign), pm = num(req.body?.monthly);
  db.prepare('UPDATE users SET price_campaign=?, price_monthly=? WHERE id=?').run(pc, pm, req.params.id);
  ev(req, 'admin.pricing', { msg: `#${req.params.id} · קמפיין ${pc ?? 'רגיל'} · מנוי ${pm ?? 'רגיל'}` }); res.json({ ok: true });
});
app.post('/api/admin/campaigns/:id/free', auth, admOnly, (req, res) => {
  const c = db.prepare('SELECT id,user_id,title,paid FROM campaigns WHERE id=?').get(req.params.id); if (!c) return bad(res, 'not found', 404);
  const on = req.body?.free !== false; db.prepare('UPDATE campaigns SET paid=? WHERE id=?').run(on ? 1 : 0, c.id);
  if (on) db.prepare("INSERT INTO payments(user_id,campaign_id,kind,amount,status,ref,note,approved_at) VALUES(?,?,'campaign',0,'approved','admin','שוחרר בחינם על ידי מנהל',datetime('now'))").run(c.user_id, c.id);
  ev(req, 'admin.free_campaign', { cid: c.id, msg: `${c.title} · ${on ? 'שוחרר בחינם' : 'בוטל השחרור'}` }); res.json({ ok: true });
});
// the price of one big campaign (goal over the plans' cap), agreed with the nonprofit; empty clears it, 0 releases the campaign for free
app.post('/api/admin/campaigns/:id/quote', auth, admOnly, (req, res) => {
  const c = db.prepare('SELECT id,user_id,title,paid,settings FROM campaigns WHERE id=?').get(req.params.id); if (!c) return bad(res, 'not found', 404);
  const v = req.body?.price, price = v === '' || v === null || v === undefined ? null : Math.max(0, Math.round(+v || 0));
  const st = J(c.settings); if (price === null) delete st.bigQuote; else st.bigQuote = { price, at: new Date().toISOString() };
  db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify(st), c.id);
  if (price === 0 && !c.paid) { db.prepare('UPDATE campaigns SET paid=1 WHERE id=?').run(c.id); db.prepare("INSERT INTO payments(user_id,campaign_id,kind,amount,status,ref,note,approved_at) VALUES(?,?,'campaign',0,'approved','admin','הצעת מחיר: ללא תשלום',datetime('now'))").run(c.user_id, c.id); }
  ev(req, 'admin.quote', { cid: c.id, msg: `${c.title} · הצעת מחיר ${price === null ? 'בוטלה' : nis(price)}` }); res.json({ ok: true });
});
app.post('/api/campaigns/:id/quote', auth, own, limit(5, 3600e3), (req, res) => {
  if (!isBig(req.c)) return bad(res, `יעד הקמפיין עד ${nis(bigCap())}, ולכן הוא כלול בתוכניות הרגילות`);
  if (bigQuote(req.c)) return res.json({ ok: true, quote: bigQuote(req.c).price });
  const fresh = quoteAsk(req.c, req.user.id, req.body?.note); res.json({ ok: true, asked: true, again: !fresh });
});
app.post('/api/admin/campaigns/:id/paid', auth, admOnly, (req, res) => { db.prepare('UPDATE campaigns SET paid=? WHERE id=?').run(req.body?.paid ? 1 : 0, req.params.id); res.json({ ok: true }); });
app.post('/api/admin/users/:id/plan', auth, admOnly, (req, res) => { const until = String(req.body?.until || '').slice(0, 10); if (until && !/^\d{4}-\d{2}-\d{2}$/.test(until)) return bad(res, 'תאריך לא תקין'); db.prepare('UPDATE users SET plan=?, plan_until=? WHERE id=?').run(until ? 'annual' : '', until, req.params.id); res.json({ ok: true }); });
app.get('/api/admin/pricing', auth, admOnly, (_, res) => res.json(pricing()));
// December 2026: initiated mail is 5,000 per campaign, and the subscription's mailing to all donors 5,000 a month (set once; the admin can change both later)
setImmediate(() => { try { if (getKV('mailCaps5k').done) return; setKV('pricing', { ...getKV('pricing'), mailCap: 5000, subMailCap: 5000 }); setKV('mailCaps5k', { done: new Date().toISOString() }); console.log('mail caps set to 5,000'); } catch (e) { console.error('mail caps', e.message); } });
app.put('/api/admin/pricing', auth, admOnly, (req, res) => { const b = req.body || {}; setKV('pricing', { campaign: Math.max(0, Math.round(+b.campaign || 0)), monthly: Math.max(0, Math.round(+b.monthly || 0)), vat: b.vat === 'plus' ? 'plus' : 'incl', payCampaignUrl: String(b.payCampaignUrl || '').slice(0, 500), payMonthlyUrl: String(b.payMonthlyUrl || '').slice(0, 500), yearly: Math.max(0, Math.round(+b.yearly || 0)), payYearlyUrl: String(b.payYearlyUrl || '').slice(0, 500), ...(() => { const cur = pricing(), num = (k, lo, hi, round) => { if (b[k] === undefined || b[k] === '') return cur[k]; const v = Math.min(hi, Math.max(lo, +b[k] || 0)); return round ? Math.round(v) : Math.round(v * 10000) / 10000; }; return { smsPack2: num('smsPack2', 0, 100000, 1), smsPack3: num('smsPack3', 0, 100000, 1), subMailCap: num('subMailCap', 0, 10000000, 1), smsPack: num('smsPack', 0, 100000, 1), smsPackQty: num('smsPackQty', 1, 1000000, 1), smsMarkup: num('smsMarkup', 0, 1000, 1), smsMarkup2: b.smsMarkup2 === undefined ? getKV('pricing').smsMarkup2 : (b.smsMarkup2 === '' || b.smsMarkup2 === null ? null : Math.min(1000, Math.max(1, Math.round(+b.smsMarkup2 || 0)))), smsMarkup3: b.smsMarkup3 === undefined ? getKV('pricing').smsMarkup3 : (b.smsMarkup3 === '' || b.smsMarkup3 === null ? null : Math.min(1000, Math.max(1, Math.round(+b.smsMarkup3 || 0)))), subSmsQty: b.subSmsQty === undefined ? getKV('pricing').subSmsQty : (b.subSmsQty === '' || b.subSmsQty === null ? null : Math.min(1000000, Math.max(0, Math.round(+b.subSmsQty || 0)))), smsCost: num('smsCost', 0, 10), mailCost: num('mailCost', 0, 10), mailCap: num('mailCap', 0, 10000000, 1) }; })() }); res.json({ ok: true }); });
app.get('/contract/:id', auth, (req, res) => { const c = db.prepare('SELECT * FROM contracts WHERE id=?').get(req.params.id); if (!c || (c.user_id !== req.user.id && req.user.role !== 'admin')) return res.status(404).send('not found'); res.type('html').send(c.html); });
// public lookup used by the signup form (no save)
app.get('/api/org-lookup', limit(20, 60000), async (req, res) => { try { const o = await lookupOrg(req.query.number); if (!o) return res.json({ found: false }); const active = /פעיל|רשומ/.test(o.status) && !/מחוק|פירוק|בוטל/.test(o.status); res.json({ found: true, active, name: o.name, status: o.status, city: o.city, field: o.field }); } catch (e) { bad(res, e.message); } });
app.post('/api/login', limit(10, 60000), (req, res) => {
  const email = String(req.body?.email || '').toLowerCase().trim().slice(0, 160); const fk = 'fail:' + email; const now = Date.now();
  const fails = (hits.get(fk)?.a || []).filter(t => now - t < 900000);
  if (fails.length >= 8) { if (fails.length === 8) { logEvent('auth.locked', { level: 'warn', ip: req.ip, msg: email }); fails.push(now); hits.set(fk, { a: fails, win: 900000 }); } return bad(res, 'יותר מדי ניסיונות כושלים לחשבון הזה. נסו שוב בעוד רבע שעה, או אפסו סיסמה.', 429); }
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!u || !checkPw(String(req.body?.password || ''), u.pass)) { fails.push(now); hits.set(fk, { a: fails, win: 900000 }); logEvent('auth.fail', { level: 'warn', uid: u?.id, ip: req.ip, msg: email + (u ? '' : ' (לא קיים)') }); return bad(res, 'אימייל או סיסמה שגויים', 401); }
  if (u.blocked) { logEvent('auth.blocked', { level: 'warn', uid: u.id, ip: req.ip, msg: email }); return bad(res, 'החשבון מושעה. לפרטים פנו לתמיכה.', 403); }
  hits.delete(fk);
  if (needsCode(u)) { if (!(u.vcode && u.vcode_exp - 14 * 60e3 > Date.now())) sendCode(u.id).catch(() => { }); return res.json({ ok: true, verify: true, email: u.email }); }
  db.prepare('UPDATE users SET logins=COALESCE(logins,0)+1 WHERE id=?').run(u.id);
  vLink(req, u.id); if (u.role === 'admin') markSelf(res); else vEvent(req.cookies?.gv, 'login.ok', '', '', false, u.id);
  logEvent('auth.login', { uid: u.id, ip: req.ip, msg: email, meta: { ua: String(req.get('user-agent') || '').slice(0, 160) } });
  setSid(res, u.id);
  res.json({ ok: true });
});
// ---------- NGO verification (רשם העמותות via data.gov.il) ----------
const https = require('https');
function fetchJson(url) { return new Promise((resolve, reject) => { https.get(url, { headers: { 'User-Agent': 'givex/1.0' } }, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('bad json')); } }); }).on('error', reject).setTimeout(12000, function () { this.destroy(new Error('timeout')); }); }); }
const AMUTOT_RES = process.env.AMUTOT_RESOURCE || 'be5b7935-3922-45d4-9638-08871b17ec95';
async function lookupOrg(number) {
  const n = String(number).replace(/\D/g, ''); if (!/^5[0-9]{8}$/.test(n)) throw new Error('מספר עמותה לא תקין (9 ספרות, מתחיל ב-5)');
  const j = await fetchJson(`https://data.gov.il/api/3/action/datastore_search?resource_id=${AMUTOT_RES}&filters=${encodeURIComponent(JSON.stringify({ 'מספר עמותה': Number(n) }))}&limit=1`);
  const rec = j?.result?.records?.[0]; if (!rec) return null;
  const g = k => String(rec[k] ?? '');
  return { number: n, name: g('שם עמותה בעברית') || g('שם עמותה באנגלית'), status: g('סטטוס עמותה'), goals: g('מטרות עמותה').slice(0, 500), city: g('כתובת - ישוב'), field: g('סיווג פעילות ענפי'), registered: g('תאריך רישום עמותה'), raw: { ...rec, 'מטרות עמותה': undefined } };
}
// fundraising agencies run campaigns for several nonprofits: the nonprofit is set and verified per campaign
app.post('/api/campaigns/:id/org', auth, own, limit(20, 600000), async (req, res) => {
  const num = String(req.body?.number || '').replace(/\D/g, '').slice(0, 12); const name = String(req.body?.name || '').trim().slice(0, 80);
  if (num.length < 8) return bad(res, 'נא להזין מספר עמותה / ח.פ. תקין');
  const st = J(req.c.settings); let org;
  if (req.user.role !== 'admin' && (req.c.status === 'live' || req.c.live_at) && st.org && st.org.number && st.org.number !== num) return bad(res, 'אי אפשר להחליף עמותה בקמפיין שכבר עלה לאוויר. לקמפיין של עמותה אחרת פותחים קמפיין חדש, או פנו אלינו.');
  try {
    const o = await lookupOrg(num);
    if (!o) org = { number: num, name, verified: 2, status: 'לא נמצא ברשם העמותות – ממתין לאימות ידני' };
    else { const active = /פעיל|רשומ/.test(o.status) && !/מחוק|פירוק|בוטל/.test(o.status); org = { number: o.number, name: o.name, verified: active ? 1 : 2, status: o.status, city: o.city || '' }; }
  } catch (e) { org = { number: num, name, verified: 2, status: 'ממתין לאימות ידני' }; }
  st.org = org; db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify(st), req.c.id);
  logEvent('campaign.org', { uid: req.user.id, cid: req.c.id, ip: req.ip, msg: `עמותה לקמפיין: ${org.name || '—'} · ${org.number} · ${org.verified === 1 ? 'אומתה' : org.status}` });
  res.json({ org });
});
app.post('/api/admin/campaigns/:id/org', auth, admOnly, (req, res) => { const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(req.params.id); if (!c) return bad(res, 'not found', 404); const st = J(c.settings); if (!st.org) return bad(res, 'לא הוגדרה עמותה לקמפיין'); st.org.verified = req.body?.ok ? 1 : 2; st.org.status = req.body?.ok ? 'אושר ידנית' : 'נדחה'; db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify(st), c.id); res.json({ ok: true, org: st.org }); });
app.post('/api/verify-org', auth, async (req, res) => {
  try {
    const o = await lookupOrg(req.body?.number);
    if (!o) { db.prepare("UPDATE users SET org_number=?, org_verified=2, org_status='לא נמצא ברשם העמותות' WHERE id=?").run(String(req.body?.number || '').replace(/\D/g, ''), req.user.id); return res.json({ found: false }); }
    const active = /פעיל|רשומ/.test(o.status) && !/מחוק|פירוק|בוטל/.test(o.status);
    db.prepare('UPDATE users SET org_number=?, org_name=?, org_verified=?, org_status=?, org_data=?, org=COALESCE(NULLIF(org,\'\'),?) WHERE id=?').run(o.number, o.name, active ? 1 : 2, o.status, JSON.stringify(o).slice(0, 6000), o.name, req.user.id);
    res.json({ found: true, verified: active, org: o });
  } catch (e) {
    db.prepare("UPDATE users SET org_number=?, org_verified=2, org_status='ממתין לאימות ידני' WHERE id=? AND org_verified!=1").run(String(req.body?.number || '').replace(/\D/g, ''), req.user.id);
    res.status(502).json({ error: 'לא הצלחנו להתחבר לרשם העמותות כרגע: ' + e.message + '. הבקשה הועברה לאימות ידני.' });
  }
});
app.post('/api/logout', (_, res) => { res.clearCookie('sid'); res.json({ ok: true }); });
app.post('/api/forgot', limit(5, 600000), async (req, res) => {
  const u = db.prepare('SELECT id,email,name FROM users WHERE email=?').get(String(req.body?.email || '').toLowerCase());
  if (u && mail.enabled()) {
    const token = crypto.randomBytes(24).toString('hex'); db.prepare('INSERT INTO resets(token,user_id,exp) VALUES(?,?,?)').run(token, u.id, Date.now() + 3600e3); logEvent('auth.forgot', { uid: u.id, ip: req.ip, msg: u.email });
    const url = `${base(req)}/app#reset=${token}`;
    await mail.send({ to: u.email, subject: 'איפוס סיסמה ל-GiveIL', html: mail.layout('איפוס סיסמה', `<p>שלום ${mail.esc(u.name || '')}, לחצו על הקישור כדי לבחור סיסמה חדשה (תקף לשעה):</p><p><a href="${url}" style="background:#1c1917;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;display:inline-block;font-weight:600">בחירת סיסמה חדשה</a></p><p style="color:#6b6762;font-size:13px">אם לא ביקשתם איפוס – התעלמו מהמייל.</p>`) }).catch(() => { });
  }
  res.json({ ok: true, mail: mail.enabled() });
});
app.post('/api/reset', limit(10, 600000), (req, res) => {
  const r = db.prepare('SELECT * FROM resets WHERE token=?').get(String(req.body?.token || '')); if (!r || r.exp < Date.now()) return bad(res, 'הקישור פג תוקף. בקשו איפוס חדש.');
  if (String(req.body?.password || '').length < 6) return bad(res, 'סיסמה: לפחות 6 תווים');
  db.prepare('UPDATE users SET pass=?, tv=COALESCE(tv,0)+1, email_verified=1 WHERE id=?').run(hashPw(req.body.password), r.user_id); db.prepare('DELETE FROM resets WHERE user_id=?').run(r.user_id); logEvent('auth.reset', { uid: r.user_id, ip: req.ip });
  setSid(res, r.user_id); res.json({ ok: true });
});
const meId = req => req.user.me || req.user.id;   // the person logged in (a coordinator inside one of his nonprofits is still himself)
app.post('/api/me/password', auth, (req, res) => { const id = meId(req); const u = db.prepare('SELECT pass FROM users WHERE id=?').get(id); if (!checkPw(String(req.body?.current || ''), u.pass)) return bad(res, 'הסיסמה הנוכחית שגויה'); if (String(req.body?.password || '').length < 6) return bad(res, 'סיסמה: לפחות 6 תווים'); db.prepare('UPDATE users SET pass=?, tv=COALESCE(tv,0)+1 WHERE id=?').run(hashPw(req.body.password), id); setSid(res, id, req.user.ws ? { ws: req.user.ws } : {}); ev(req, 'auth.password'); res.json({ ok: true }); });
// ---- a fundraising coordinator's nonprofits: each one its own account inside his, verified against the registry, run separately ----
const isCoord = req => !req.user.sub && !req.user.ws && req.user.acct === 'agency';
const orgOut = o => { const n = q => db.prepare(q).get(o.id).n;
  return { id: o.id, name: o.org_name || o.org || o.name || '', number: o.org_number || '', verified: o.org_verified === 1, pending: o.org_verified === 2, status: o.org_status || '', logo: o.logo || '', created: o.created,
    campaigns: n('SELECT COUNT(*) n FROM campaigns WHERE user_id=?'), live: n("SELECT COUNT(*) n FROM campaigns WHERE user_id=? AND status='live'"),
    raised: Math.round(n("SELECT COALESCE(SUM(ROUND(d.amount*COALESCE(d.fx,1))),0) n FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE c.user_id=? AND d.status='paid' AND d.test=0")) }; };
const orgsOf = mid => db.prepare('SELECT * FROM users WHERE manager_id=? AND COALESCE(blocked,0)=0 ORDER BY COALESCE(NULLIF(org_name,\'\'),org)').all(mid);
async function orgCheck(id, num) {   // the registry check, as for a nonprofit's own account
  try { const o = await lookupOrg(num);
    if (!o) return db.prepare("UPDATE users SET org_verified=2, org_status='לא נמצא ברשם העמותות – ממתין לאימות ידני' WHERE id=?").run(id);
    const active = /פעיל|רשומ/.test(o.status) && !/מחוק|פירוק|בוטל/.test(o.status);
    db.prepare("UPDATE users SET org_name=?, org_verified=?, org_status=?, org_data=?, org=COALESCE(NULLIF(org,''),?), name=? WHERE id=?").run(o.name, active ? 1 : 2, o.status, JSON.stringify(o).slice(0, 6000), o.name, o.name, id);
  } catch (e) { db.prepare("UPDATE users SET org_verified=2, org_status='ממתין לאימות ידני' WHERE id=? AND org_verified!=1").run(id); }
}
app.get('/api/orgs', auth, (req, res) => { const mid = meId(req); if (req.user.sub) return res.json({ orgs: [] }); res.json({ coordinator: db.prepare('SELECT acct FROM users WHERE id=?').get(mid)?.acct === 'agency', current: req.user.ws || null, orgs: orgsOf(mid).map(orgOut) }); });
app.post('/api/orgs', auth, limit(30, 600000), async (req, res) => {
  const mid = meId(req); if (req.user.sub || db.prepare('SELECT acct FROM users WHERE id=?').get(mid)?.acct !== 'agency') return bad(res, 'רק בחשבון רכז גיוס אפשר להוסיף עמותות', 403);
  const num = String(req.body?.number || '').replace(/\D/g, '').slice(0, 12), name = String(req.body?.name || '').trim().slice(0, 80);
  if (num.length < 8) return bad(res, 'נא להזין מספר עמותה / ח.פ. תקין');
  const dup = db.prepare('SELECT id FROM users WHERE manager_id=? AND org_number=? AND COALESCE(blocked,0)=0').get(mid, num); if (dup) return bad(res, 'העמותה הזו כבר ברשימה שלכם', 409);
  if (orgsOf(mid).length >= 200) return bad(res, 'הגעתם ל-200 עמותות. לעוד – פנו אלינו');
  const r = db.prepare("INSERT INTO users(email,pass,name,org,org_number,acct,role,manager_id,email_verified,consent_at,org_verified,org_status) VALUES(NULL,NULL,?,?,?,'org','user',?,1,datetime('now'),2,'בבדיקה')").run(name || num, name, num, mid);
  const id = r.lastInsertRowid; await orgCheck(id, num);
  ev(req, 'coord.org_add', { msg: `${name || num} · ${num}`, meta: { org: id } });
  res.json({ org: orgOut(db.prepare('SELECT * FROM users WHERE id=?').get(id)) });
});
app.post('/api/orgs/:oid/verify', auth, limit(20, 600000), async (req, res) => { const o = db.prepare('SELECT * FROM users WHERE id=? AND manager_id=?').get(req.params.oid, meId(req)); if (!o || req.user.sub) return bad(res, 'not found', 404);
  if (o.org_verified !== 1) await orgCheck(o.id, o.org_number); res.json({ org: orgOut(db.prepare('SELECT * FROM users WHERE id=?').get(o.id)) }); });
app.delete('/api/orgs/:oid', auth, (req, res) => { const o = db.prepare('SELECT * FROM users WHERE id=? AND manager_id=?').get(req.params.oid, meId(req)); if (!o || req.user.sub) return bad(res, 'not found', 404);
  if (db.prepare('SELECT 1 FROM campaigns WHERE user_id=?').get(o.id)) return bad(res, 'לעמותה הזו יש קמפיינים, ולכן היא נשארת ברשימה. אפשר להסתיר קמפיינים, לא למחוק עמותה עם תרומות.', 409);
  db.prepare('DELETE FROM users WHERE id=?').run(o.id); ev(req, 'coord.org_remove', { msg: `${o.org_name || o.org || ''} · ${o.org_number}` }); res.json({ ok: true }); });
// into one nonprofit, or back to the coordinator's own space (id 0)
app.post('/api/ws', auth, (req, res) => { if (req.user.sub) return bad(res, 'auth', 403); const mid = meId(req), id = +req.body?.id || 0;
  if (id && !db.prepare('SELECT 1 FROM users WHERE id=? AND manager_id=? AND COALESCE(blocked,0)=0').get(id, mid)) return bad(res, 'not found', 404);
  setSid(res, mid, { ...(id ? { ws: id } : {}), ...(req.user.imp ? { imp: req.user.imp, exp: Date.now() + 4 * 36e5 } : {}) }); res.json({ ok: true, current: id || null }); });
// a campaign the coordinator ran from his own space, moved into the nonprofit it was for: its donors go with it
// (their consent and their removal requests too), so the nonprofit's donors book and mailings see them
app.post('/api/orgs/:oid/move', auth, (req, res) => { const mid = meId(req), o = db.prepare('SELECT * FROM users WHERE id=? AND manager_id=?').get(req.params.oid, mid); if (!o || req.user.sub) return bad(res, 'not found', 404);
  const c = db.prepare('SELECT * FROM campaigns WHERE id=? AND user_id=?').get(+req.body?.campaign_id, mid); if (!c) return bad(res, 'הקמפיין לא נמצא בחשבון האישי שלכם', 404);
  const on = String((J(c.settings).org || {}).number || '').replace(/\D/g, ''); if (on && on !== String(o.org_number)) return bad(res, `הקמפיין הזה רשום על עמותה אחרת (${on}), ולכן אי אפשר להעביר אותו ל-${o.org_name || o.org}`, 409);
  if (!on && (c.status === 'live' || c.live_at)) return bad(res, 'קמפיין שכבר עלה לאוויר בלי עמותה מוגדרת – פנו אלינו להעברה', 409);
  const keys = db.prepare(`SELECT DISTINCT ${donKey} k FROM donations d WHERE d.campaign_id=?`).all(c.id).map(r => r.k);
  db.transaction(() => { db.prepare('UPDATE campaigns SET user_id=? WHERE id=?').run(o.id, c.id);
    for (const t of ['consents', 'optouts', 'donor_profiles']) { const cols = db.prepare(`PRAGMA table_info(${t})`).all().map(x => x.name).filter(x => x !== 'org'), list = cols.join(',');
      const q = db.prepare(`INSERT OR IGNORE INTO ${t}(org,${list}) SELECT ?,${list} FROM ${t} WHERE org=? AND k=?`); for (const k of keys) q.run(o.id, mid, k); } })();
  ev(req, 'coord.move', { cid: c.id, msg: `${c.title} → ${o.org_name || o.org}` }); res.json({ ok: true, org: orgOut(o) }); });
app.get('/api/me', (req, res) => { const u = user(req); if (!u) return res.json({ user: null }); const x = db.prepare('SELECT org_number,org_name,org_verified,org_status,phone,role_title,org,avatar,logo,website,s46,address,city,marketing,created,plan,plan_until FROM users WHERE id=?').get(u.oid); { const me = db.prepare('SELECT email_verified,avatar,phone,role_title,acct FROM users WHERE id=?').get(u.me || u.id); x.email_verified = me.email_verified; x.avatar = me.avatar || ''; if (u.me) { x.phone = me.phone; x.role_title = me.role_title; x.coord = true; } else if (me.acct === 'agency' && !u.sub) x.coord = true; }
    if (x.coord) { x.orgs = orgsOf(u.me || u.id).map(o => ({ id: o.id, name: o.org_name || o.org || o.name || '', number: o.org_number || '', verified: o.org_verified === 1 })); } if (u.sub) { delete x.phone; delete x.role_title; const o = db.prepare('SELECT name,email FROM users WHERE id=?').get(u.oid); x.owner = { name: o.name, email: o.email }; x.email_verified = 1; } const ct = db.prepare('SELECT id,created,status,review_note,method FROM contracts WHERE user_id=? ORDER BY id DESC LIMIT 1').get(u.oid); res.json({ user: { ...u, ...x, contract: ct || null, mailEnabled: mail.enabled() } }); });
// ---- team members: the NGO owner gives colleagues their own login with chosen permissions ----
const ownerOnly = (req, res, next) => req.user.sub ? bad(res, 'רק מנהל החשבון יכול לנהל הרשאות', 403) : next();
const memberOut = m => ({ id: m.id, email: m.email, name: m.name, perms: subPerms(m.perms), created: m.created, last_seen: m.last_seen || '', blocked: !!m.blocked });
const cleanPerms = (b, oid) => { const p = {}; for (const k of PERM_KEYS) p[k] = !!b?.[k]; const mine = db.prepare('SELECT id FROM campaigns WHERE user_id=?').all(oid).map(r => r.id); p.camps = Array.isArray(b?.camps) ? b.camps.map(Number).filter(id => mine.includes(id)) : 'all'; return JSON.stringify(p); };
app.get('/api/members', auth, ownerOnly, (req, res) => res.json(db.prepare('SELECT * FROM users WHERE parent_id=? ORDER BY id').all(req.user.id).map(memberOut)));
app.post('/api/members', auth, ownerOnly, limit(20, 600000), (req, res) => {
  const b = req.body || {}; const email = String(b.email || '').toLowerCase().trim().slice(0, 160); const name = String(b.name || '').trim().slice(0, 60);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad(res, 'אימייל לא תקין'); if (name.length < 2) return bad(res, 'נא להזין שם');
  if (String(b.password || '').length < 8) return bad(res, 'סיסמה: לפחות 8 תווים');
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) return bad(res, 'האימייל הזה כבר רשום במערכת. בחרו אימייל אחר.');
  const r = db.prepare("INSERT INTO users(email,pass,name,role,parent_id,perms,email_verified,consent_at) VALUES(?,?,?,'user',?,?,1,datetime('now'))").run(email, hashPw(String(b.password)), name, req.user.id, cleanPerms(b.perms, req.user.id));
  ev(req, 'member.add', { msg: email });
  if (mail.enabled()) { const o = db.prepare('SELECT name,org_name,org FROM users WHERE id=?').get(req.user.id) || {}; mail.send({ to: email, subject: `קיבלת גישה לניהול הקמפיינים של ${o.org_name || o.org || 'העמותה'}`, html: mail.layout('קיבלת גישה ל-GiveIL', `<p>שלום ${mail.esc(name)},</p><p>${mail.esc(o.name || '')} פתח/ה לך גישה לניהול הקמפיינים של <b>${mail.esc(o.org_name || o.org || '')}</b> ב-GiveIL.</p><p>נכנסים עם כתובת המייל הזו והסיסמה שקיבלת ממנו/ממנה.</p><p><a href="${SITE()}/app" style="background:#1c1917;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;display:inline-block;font-weight:600">כניסה למערכת</a></p>`) }).catch(() => { }); }
  res.json(memberOut(db.prepare('SELECT * FROM users WHERE id=?').get(r.lastInsertRowid)));
});
app.put('/api/members/:mid', auth, ownerOnly, (req, res) => {
  const m = db.prepare('SELECT * FROM users WHERE id=? AND parent_id=?').get(req.params.mid, req.user.id); if (!m) return bad(res, 'not found', 404); const b = req.body || {};
  if (b.password !== undefined && b.password !== '') { if (String(b.password).length < 8) return bad(res, 'סיסמה: לפחות 8 תווים'); db.prepare('UPDATE users SET pass=?, tv=COALESCE(tv,0)+1 WHERE id=?').run(hashPw(String(b.password)), m.id); }
  if (b.perms) db.prepare('UPDATE users SET perms=?, tv=COALESCE(tv,0)+? WHERE id=?').run(cleanPerms(b.perms, req.user.id), 0, m.id);
  if (b.name) db.prepare('UPDATE users SET name=? WHERE id=?').run(String(b.name).trim().slice(0, 60), m.id);
  if (b.blocked !== undefined) db.prepare('UPDATE users SET blocked=? WHERE id=?').run(b.blocked ? 1 : 0, m.id);
  ev(req, 'member.update', { msg: m.email }); res.json(memberOut(db.prepare('SELECT * FROM users WHERE id=?').get(m.id)));
});
app.delete('/api/members/:mid', auth, ownerOnly, (req, res) => { const m = db.prepare('SELECT id,email FROM users WHERE id=? AND parent_id=?').get(req.params.mid, req.user.id); if (!m) return bad(res, 'not found', 404); db.prepare('DELETE FROM users WHERE id=?').run(m.id); ev(req, 'member.remove', { msg: m.email }); res.json({ ok: true }); });
try { db.exec("ALTER TABLE users ADD COLUMN logo TEXT DEFAULT ''"); } catch { }
app.put('/api/me', auth, (req, res) => {
  const b = req.body || {}; const S = (v, n) => String(v ?? '').trim().slice(0, n); const cur = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  if (b.name !== undefined && S(b.name, 60).length < 2) return bad(res, 'נא להזין שם מלא');
  const av = b.avatar === undefined ? cur.avatar : (b.avatar === '' ? '' : (/^\/u\/[\w.-]+$/.test(String(b.avatar)) ? String(b.avatar) : cur.avatar));
  { const pc = req.user.me ? db.prepare('SELECT * FROM users WHERE id=?').get(req.user.me) : cur;   // the person's own details: inside a nonprofit, still the coordinator's
    db.prepare('UPDATE users SET name=?,phone=?,avatar=?,role_title=?,marketing=? WHERE id=?').run(b.name !== undefined ? S(b.name, 60) : pc.name, b.phone !== undefined ? S(b.phone, 20) : pc.phone, b.avatar === undefined ? pc.avatar : av, b.role_title !== undefined ? S(b.role_title, 40) : pc.role_title, b.marketing !== undefined ? (b.marketing ? 1 : 0) : pc.marketing, meId(req)); }
  if (!req.user.sub && b.logo !== undefined && (b.logo === '' || /^\/u\/[\w.-]+$/.test(String(b.logo)))) db.prepare('UPDATE users SET logo=? WHERE id=?').run(String(b.logo), req.user.id);
  if (!req.user.sub) db.prepare('UPDATE users SET org=?,website=?,s46=?,address=?,city=? WHERE id=?').run(b.org !== undefined ? S(b.org, 80) : cur.org, b.website !== undefined ? S(b.website, 160) : cur.website, b.s46 !== undefined ? S(b.s46, 10) : cur.s46, b.address !== undefined ? S(b.address, 120) : cur.address, b.city !== undefined ? S(b.city, 60) : cur.city, req.user.id);
  res.json({ ok: true });
});
// sign out everywhere: bump the session version so every other device is logged out
app.post('/api/me/logout-all', auth, (req, res) => { db.prepare('UPDATE users SET tv=COALESCE(tv,0)+1 WHERE id=?').run(meId(req)); ev(req, 'user.logout_all', {}); res.clearCookie('sid'); res.json({ ok: true }); });
// delete account: password + typed confirmation; blocked while a campaign is live. Personal details are wiped; donation records stay with the campaigns for the NGO's legal bookkeeping.
app.post('/api/me/delete', auth, limit(5, 600000), (req, res) => {
  if (req.user.ws) return bad(res, 'כדי למחוק את החשבון, חזרו קודם לחשבון האישי שלכם (למעלה, בבחירת העמותה)');
  const b = req.body || {}; const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  if (!checkPw(String(b.password || ''), u.pass)) return bad(res, 'הסיסמה שגויה');
  if (!req.user.sub && db.prepare("SELECT 1 FROM campaigns c JOIN users o ON o.id=c.user_id WHERE o.manager_id=? AND c.status='live'").get(u.id)) return bad(res, 'לאחת העמותות שלכם יש קמפיין באוויר. סיימו או עצרו אותו לפני מחיקת החשבון.');
  if (String(b.confirm || '').trim() !== 'מחיקה') return bad(res, 'כדי לאשר, הקלידו את המילה "מחיקה"');
  if (u.role === 'admin') return bad(res, 'אי אפשר למחוק חשבון מנהל');
  if (!req.user.sub && db.prepare("SELECT 1 FROM campaigns WHERE user_id=? AND status='live'").get(u.id)) return bad(res, 'יש קמפיין באוויר. סיימו או עצרו אותו לפני מחיקת החשבון.');
  if (!req.user.sub) { db.prepare("UPDATE campaigns SET status='draft' WHERE user_id=?").run(u.id); db.prepare('DELETE FROM users WHERE parent_id=?').run(u.id); }
  db.prepare("UPDATE users SET email=?, name='חשבון שנמחק', phone='', avatar='', pass=?, blocked=1, tv=COALESCE(tv,0)+1, marketing=0 WHERE id=?").run(`deleted-${u.id}-${Date.now()}@deleted.giveil`, hashPw(crypto.randomBytes(24).toString('hex')), u.id);
  logEvent('user.deleted', { uid: u.id, ip: req.ip, level: 'warn', msg: `${u.email} · ${u.org_name || u.org || ''}` });
  res.clearCookie('sid'); res.json({ ok: true });
});

// ---------- uploads ----------
const UP_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/svg+xml': '.svg', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov' };
const upload = multer({ storage: multer.diskStorage({ destination: path.join(DATA_DIR, 'uploads'), filename: (_, f, cb) => cb(null, Date.now() + '-' + crypto.randomBytes(6).toString('hex') + UP_EXT[f.mimetype]) }), limits: { fileSize: 80e6 }, fileFilter: (_, f, cb) => cb(null, !!UP_EXT[f.mimetype]) });
const SANDBOX = (req, res, next) => { res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox"); res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'); next(); };
app.post('/api/upload', auth, limit(60, 600000), upload.single('file'), (req, res) => { if (!req.file) return bad(res, 'קובץ לא נתמך – תמונה (JPG/PNG/WebP/GIF/SVG) או וידאו (MP4/WebM/MOV)'); ev(req, 'upload', { msg: req.file.mimetype + ' · ' + Math.round(req.file.size / 1024) + 'KB' }); res.json({ url: '/u/' + req.file.filename, type: req.file.mimetype }); });
app.use('/u', SANDBOX, express.static(path.join(DATA_DIR, 'uploads'), { maxAge: '30d', immutable: true }));

// ---------- campaigns (owner) ----------
// ---- one-time campaign plan: up to two months live; an active subscription (or admin) has no limit ----
const CAMP_DAYS = 60;
const ilLocal = ms => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms)).map(x => [x.type, x.value])); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`; };
const campLimit = c => { const u = db.prepare('SELECT role,plan_until,acct,plan_org FROM users WHERE id=?').get(c.user_id) || {}; if (u.role === 'admin' || planCovers(u, c)) return null; const from = c.live_at ? Date.parse(c.live_at.replace(' ', 'T') + (c.live_at.endsWith('Z') ? '' : 'Z')) : Date.now(); return { days: CAMP_DAYS, maxEnd: ilLocal(from + CAMP_DAYS * 864e5), live: !!c.live_at }; };
try { db.prepare("UPDATE campaigns SET live_at=datetime('now') WHERE status IN ('live','ended') AND (live_at IS NULL OR live_at='')").run(); } catch { }
const campaignOut = c => ({ ...c, limit: campLimit(c), settings: J(c.settings), provider: provMask(PV_(c.provider)), lastPaid: (db.prepare("SELECT paid_at FROM donations WHERE campaign_id=? AND status='paid' AND test=0 ORDER BY paid_at DESC LIMIT 1").get(c.id) || {}).paid_at || null, levels: db.prepare('SELECT * FROM levels WHERE campaign_id=? ORDER BY pos,id').all(c.id), teams: db.prepare('SELECT * FROM teams WHERE campaign_id=? ORDER BY pos,id').all(c.id).map(t => ({ ...t, key: teamKey(t) })), groups: groupsOf(c), matchers: db.prepare('SELECT * FROM matchers WHERE campaign_id=? ORDER BY pos,id').all(c.id) });
// ---- NGO home: everything happening across all my campaigns, at a glance ----
app.get('/api/home', auth, (req, res) => {
  const camps = db.prepare('SELECT * FROM campaigns WHERE user_id=? ORDER BY id DESC').all(req.user.oid).filter(c => !J(c.settings).demo).filter(c => !req.user.sub || req.user.sub.camps === 'all' || req.user.sub.camps.includes(c.id));
  const names = !req.user.sub || req.user.sub.donations; const now = Date.now();
  const H = Array(24).fill(0); let hour = { n: 0, s: 0 }, day = { n: 0, s: 0 }, total = 0, donors = 0, pending = 0; const feed = []; const ending = [];
  const out = camps.map(c => {
    const test = isTest(c) ? 1 : 0; const st = stats(c, test); total += st.total; donors += st.count;
    const rows = db.prepare("SELECT d.id,d.name,d.anonymous,ROUND(d.amount*COALESCE(d.fx,1)) amount,d.dedication,d.paid_at,d.created,d.monthly,t.name team FROM donations d LEFT JOIN teams t ON t.id=d.team_id WHERE d.campaign_id=? AND d.status='paid' AND d.test=? AND COALESCE(d.paid_at,d.created) > datetime('now','-1 day') ORDER BY d.id DESC").all(c.id, test);
    let cd = { n: 0, s: 0 }, ch = { n: 0, s: 0 };
    for (const d of rows) { const t = Date.parse((d.paid_at || d.created).replace(' ', 'T') + 'Z'); const ago = now - t; cd.n++; cd.s += d.amount; if (ago < 36e5) { ch.n++; ch.s += d.amount; } const hi = 23 - Math.min(23, Math.floor(ago / 36e5)); H[hi] += d.amount; }
    day.n += cd.n; day.s += cd.s; hour.n += ch.n; hour.s += ch.s;
    for (const d of db.prepare("SELECT d.id,d.name,d.anonymous,ROUND(d.amount*COALESCE(d.fx,1)) amount,d.dedication,d.paid_at,d.created,d.monthly,t.name team FROM donations d LEFT JOIN teams t ON t.id=d.team_id WHERE d.campaign_id=? AND d.status='paid' AND d.test=? ORDER BY COALESCE(d.paid_at,d.created) DESC LIMIT 12").all(c.id, test))
      feed.push({ id: d.id, cid: c.id, ctitle: c.title, name: names ? d.name : '', anonymous: !!d.anonymous, amount: d.amount, dedication: names ? (d.dedication || '') : '', team: d.team || '', monthly: !!d.monthly, at: d.paid_at || d.created, test: !!test });
    if (c.status === 'live') { const p = db.prepare("SELECT COUNT(*) n FROM donations WHERE campaign_id=? AND status='pending' AND test=0 AND created > datetime('now','-2 day') AND created < datetime('now','-10 minutes')").get(c.id).n; pending += p;
      const end = c.end_at ? Date.parse((ilToUtc(c.end_at) || '').replace(' ', 'T') + 'Z') : 0; if (end && end > now && end - now < 48 * 36e5) ending.push({ id: c.id, title: c.title, hours: Math.round((end - now) / 36e5) }); }
    return { id: c.id, slug: c.slug, title: c.title, status: c.status, goal: c.goal, cover: c.cover || ((J(c.settings).media?.default?.desktop || [])[0]) || '', end_at: c.end_at, currency: c.currency, test: !!test, stats: st, today: cd, hour: ch, ended: isEnded(c) };
  });
  feed.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  res.json({ campaigns: out, hour, day, total, donors, hourly: H, feed: feed.slice(0, 15), pending, ending, anyLive: camps.some(c => c.status === 'live'), names });
});
app.get('/api/campaigns', auth, (req, res) => {
  const rows = req.user.role === 'admin' && req.query.all ? db.prepare('SELECT c.*, u.email owner FROM campaigns c JOIN users u ON u.id=c.user_id ORDER BY c.id DESC').all() : db.prepare('SELECT * FROM campaigns WHERE user_id=? ORDER BY id DESC').all(req.user.oid).filter(c => !J(c.settings).demo).filter(c => !req.user.sub || req.user.sub.camps === 'all' || req.user.sub.camps.includes(c.id));
  res.json(rows.map(c => ({ id: c.id, slug: c.slug, title: c.title, status: c.status, goal: c.goal, multiplier: c.multiplier, end_at: c.end_at, cover: c.cover, owner: c.owner, stats: stats(c, isTest(c)) })));
});
app.post('/api/campaigns', auth, (req, res) => {
  const b = req.body || {}; const title = String(b.title || 'קמפיין חדש').slice(0, 120);
  let slug = slugify(b.slug || title); while (db.prepare('SELECT 1 FROM campaigns WHERE slug=?').get(slug)) slug = slug + '-' + crypto.randomBytes(2).toString('hex');
  const end = b.end_at || new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 16);
  const r = db.prepare('INSERT INTO campaigns(user_id,slug,title,subtitle,goal,multiplier,start_at,end_at,currency,settings) VALUES(?,?,?,?,?,?,?,?,?,?)').run(req.user.id, slug, title, String(b.subtitle || '').slice(0, 200), +b.goal || 100000, 1, b.start_at || new Date().toISOString().slice(0, 16), end, CURS.includes(b.currency) ? b.currency : 'ILS', JSON.stringify({ showDonors: true, allowAnon: true, allowMonthly: true, installments: 12, minAmount: 10, presets: [100, 180, 360, 500, 1000, 1800], thanks: 'תודה רבה! התרומה שלך התקבלה.' }));
  const id = r.lastInsertRowid;
  ev(req, 'campaign.create', { cid: id, msg: title });
  [[180, 'ידיד'], [500, 'שותף'], [1000, 'תומך'], [1800, 'מייסד']].forEach(([a, n], i) => db.prepare('INSERT INTO levels(campaign_id,name,amount,pos) VALUES(?,?,?,?)').run(id, n, a, i));
  res.json(campaignOut(db.prepare('SELECT * FROM campaigns WHERE id=?').get(id)));
});
app.get('/api/campaigns/:id', auth, own, (req, res) => res.json(subOut(req, { ...campaignOut(req.c), stats: stats(req.c, isTest(req.c)), teamStats: teamStats(req.c, isTest(req.c)) })));
const ADMIN_KEYS = ['providerOk', 'providerReview', 'adminPaused', 'adminNote', 'msg', 'org'];
// which messaging services the super-admin opened for this campaign (connections are platform-level)
// an organisation on the subscription has SMS open on all its campaigns: a monthly allowance comes with the plan
const subOn = uid => { try { const u = db.prepare('SELECT plan_until FROM users WHERE id=?').get(uid); return !!(u && u.plan_until && u.plan_until >= new Date().toISOString().slice(0, 10)) && pricing().subSmsQty > 0; } catch { return false; } };
const chAllowed = (c, ch) => { const m = J(c.settings).msg || {}; return ch === 'email' ? m.email !== false : (!!m[ch] || (ch === 'sms' && m.sms !== false && orgSms(c.user_id).open)); };
const chReady = ch => ch === 'email' ? mail.enabled() : !!((getKV('msg')[ch] || {}).type);
const chOn = (c, ch) => chAllowed(c, ch) && chReady(ch);
// The approval is of the account money goes to: the provider and the fields that name the account.
// Passwords, keys, payment methods and other settings can be edited without a new approval.
// (per provider: nedarim mosadId · Grow pageCode/userId/recurringPageCode · SUMIT companyId · PayPal clientId · Cardcom/Tranzila/Pelecard terminal
//  · PayPlus apiKey/pageUid · HYP masof · iCredit token · PayMe sellerId · Z-Credit key · Morning apiId/pluginId · Kesher pageId/userName · link url)
const PROV_ACCT_KEYS = ['mosadId', 'pageCode', 'userId', 'recurringPageCode', 'companyId', 'clientId', 'terminal', 'user', 'apiKey', 'pageUid', 'masof', 'token', 'sellerId', 'key', 'apiId', 'pluginId', 'pageId', 'userName', 'url', 'sandbox'];
const provFp = cfg => { const o = cfg || {}; const a = [['type', o.type || '']]; for (const k of PROV_ACCT_KEYS) if (o[k] != null && o[k] !== false && String(o[k]).trim() !== '') a.push([k, String(o[k]).trim()]); return crypto.createHash('sha256').update(JSON.stringify(a)).digest('hex').slice(0, 24); };
// the fingerprint used to cover every field; approvals given that way are carried over once
const provFpOld = cfg => { const o = { ...(cfg || {}) }; delete o._hasSecret; return crypto.createHash('sha256').update(JSON.stringify(Object.keys(o).sort().map(k => [k, o[k]]))).digest('hex').slice(0, 24); };
try { const up = db.prepare('UPDATE campaigns SET settings=? WHERE id=?'); let n = 0; for (const r of db.prepare("SELECT id,provider,settings FROM campaigns WHERE settings LIKE '%providerOk%'").all()) { const st = J(r.settings), cfg = PV_(r.provider); if (st.providerOk && st.providerOk === provFpOld(cfg) && st.providerOk !== provFp(cfg)) { st.providerOk = provFp(cfg); if (st.providerReview && st.providerReview.status === 'approved') st.providerReview.fp = st.providerOk; up.run(JSON.stringify(st), r.id); n++; } } if (n) console.log('provider approvals carried over:', n); } catch (e) { console.error('approval carry-over', e.message); }
// only API-verified processors: no external/manual-confirmation payment page (cash is added by the NGO from the dashboard)
const NO_MANUAL = ['link'];
const PROV_ID_KEYS = ['companyId', 'mosadId', 'apiValid', 'pageCode', 'userId', 'terminal', 'terminalName', 'clientId', 'email', 'url', 'link', 'phone', 'businessId'];
const provSummary = cfg => Object.entries(cfg || {}).filter(([k, v]) => v && (PROV_ID_KEYS.includes(k) || k === 'type')).map(([k, v]) => k + ': ' + String(v).slice(0, 80)).join(' · ');
app.put('/api/campaigns/:id', auth, own, (req, res) => {
  const b = req.body || {}; const c = req.c; if (req.user.sub) delete b.provider;
  if (b.gateway_id && !req.user.sub) { const g = db.prepare('SELECT * FROM gateways WHERE id=? AND user_id=?').get(+b.gateway_id, req.user.role === 'admin' ? c.user_id : req.user.oid); if (!g) return bad(res, 'החיבור השמור לא נמצא', 404); b.provider = PV_(g.cfg); }
  if (b.provider && NO_MANUAL.includes(b.provider.type)) return bad(res, 'אפשר לחבר רק ספק סליקה עם חיבור API מאומת. תרומות במזומן מוסיפים מהניהול (תרומות ← הוספת תרומה).');
  if (b.end_at && c.live_at && (c.status === 'live')) { const L = campLimit(c); if (L && String(b.end_at).slice(0, 16) > L.maxEnd) return bad(res, `בתוכנית קמפיין חד-פעמי הקמפיין יכול להיות באוויר עד חודשיים – כלומר עד ${L.maxEnd.slice(8, 10)}.${L.maxEnd.slice(5, 7)}.${L.maxEnd.slice(0, 4)}. במנוי שנתי אין הגבלה.`); }
  if (req.user.role !== 'admin' && b.settings && typeof b.settings === 'object') { for (const k of ADMIN_KEYS) delete b.settings[k]; }
  if (b.settings && typeof b.settings === 'object' && 'fbPixel' in b.settings) { const px = String(b.settings.fbPixel || '').replace(/\D/g, ''); if (px && (px.length < 10 || px.length > 20)) return bad(res, 'מזהה הפיקסל צריך להיות מספר של 10–20 ספרות (מ-Events Manager)'); b.settings.fbPixel = px; }
  // the end of the campaign: the manager's own title and text over the fireworks, and up to 6 banners (an image, a link)
  if (b.settings && typeof b.settings === 'object' && 'end' in b.settings) { const e = b.settings.end && typeof b.settings.end === 'object' ? b.settings.end : {}, url = v => { const u = String(v || '').trim().slice(0, 400); return /^(https?:\/\/|\/)[^\s"'<>]*$/.test(u) ? u : ''; };
    b.settings.end = { keepOpen: !!e.keepOpen, title: String(e.title || '').trim().slice(0, 80), text: String(e.text || '').trim().slice(0, 400), banners: (Array.isArray(e.banners) ? e.banners : []).map(x => ({ img: url(x && x.img), url: /^https?:\/\//.test(url(x && x.url)) ? url(x.url) : '' })).filter(x => x.img).slice(0, 6) }; }
  if (b.provider && typeof b.provider === 'object') { for (const k of Object.keys(b.provider)) if (isMasked(b.provider[k])) delete b.provider[k]; }
  if (b.provider && req.user.role !== 'admin') {
    const cur = PV_(c.provider), next = { ...cur, ...b.provider };
    if (provFp(next) !== provFp(cur) && next.type !== 'test' && provFp(next) === J(c.settings).providerOk) {
      // back to the account that was already approved: no new approval
      const st = J(c.settings); b.settings = { ...(b.settings || {}), providerReview: { ...(st.providerReview || {}), fp: provFp(next), status: 'approved' } };
    } else if (provFp(next) !== provFp(cur) && next.type !== 'test') {
      if (c.status === 'live') return bad(res, 'מטעמי אבטחה אי אפשר לשנות פרטי סליקה בקמפיין שבאוויר. פנו אלינו ונעדכן יחד.');
      ev(req, 'provider.change', { level: 'warn', cid: c.id, msg: `${c.title}: ${provSummary(next)}` });
      const st = J(c.settings); st.providerReview = { fp: provFp(next), status: 'pending', at: new Date().toISOString() }; b.settings = { ...(b.settings || {}), providerReview: st.providerReview };
      // Approved by itself when there is nothing to doubt: the organisation is verified against the registrar, the account at
      // the clearing provider carries the organisation's own registration number, and no real donation has come in on another account.
      const ow = db.prepare('SELECT org_number,org_verified FROM users WHERE id=?').get(c.user_id) || {}, dg = v => String(v || '').replace(/\D/g, '');
      const sameNo = next.type === 'nedarim' && dg(ow.org_number).length >= 8 && dg(next.mosadId) === dg(ow.org_number);
      const hadReal = db.prepare("SELECT COUNT(*) n FROM donations WHERE campaign_id=? AND test=0 AND status='paid'").get(c.id).n;
      if (sameNo && ow.org_verified === 1 && !(st.org || {}).number && !hadReal) {
        st.providerReview = { fp: provFp(next), status: 'approved', auto: true, at: new Date().toISOString(), note: 'אושר אוטומטית: קוד המוסד זהה למספר העמותה המאומת' };
        b.settings = { ...(b.settings || {}), providerReview: st.providerReview, providerOk: provFp(next) };
        ev(req, 'provider.auto', { cid: c.id, msg: `${c.title}: אושר אוטומטית, קוד המוסד זהה למספר העמותה` });
      } else
      if (mail.enabled()) { const u = db.prepare('SELECT email,org_name,org,org_number FROM users WHERE id=?').get(c.user_id) || {}; mail.send({ to: process.env.ADMIN_EMAIL || contract.OPERATOR.email, subject: `סליקה לאישור – ${(J(c.settings).org || {}).name || u.org_name || u.org || ''}`, html: mail.layout('פרטי סליקה ממתינים לאישור', `<p><b>${mail.esc((J(c.settings).org || {}).name || u.org_name || u.org || '')}</b> (ע"ר ${mail.esc((J(c.settings).org || {}).number || u.org_number || '—')})${(J(c.settings).org || {}).name ? ' · דרך סוכנות הגיוס ' + mail.esc(u.org || '') : ''} · ${mail.esc(u.email || '')}<br>קמפיין: ${mail.esc(c.title)}<br>${mail.esc(provSummary(next))}</p><p>ודאו שחשבון הסליקה רשום על שם העמותה (שם המוטב בדף התשלום / אישור מהספק), ואשרו בניהול-על ← סליקות לאישור.</p>`) }).catch(() => { }); }
    }
  }
  // a currency the campaign's payment provider does not charge through GiveIL is refused here, before a donor meets it
  // (with PayPal beside the main provider, a currency PayPal takes is allowed: PayPal is then the way to pay in it)
  if (b.currency !== undefined && b.currency !== c.currency && !CURS.includes(b.currency)) return bad(res, 'מטבע לא מוכר');
  // the other currencies donors may pay in: only known ones, never the campaign's own twice
  if (b.settings && b.settings.curs !== undefined) { const main = b.currency ?? c.currency ?? 'ILS'; b.settings.curs = [...new Set(Array.isArray(b.settings.curs) ? b.settings.curs : [])].filter(x => PAY_CURS.includes(x) && x !== main); }
  if (b.currency !== undefined && b.currency !== c.currency && b.currency !== 'ILS') { const pv = b.provider !== undefined ? (typeof b.provider === 'string' ? J(b.provider) : b.provider || {}) : PV_(c.provider), pt = pv.type, Pp = providers[pt];
    const pp = pt !== 'paypal' && extraCfg(pv, 'paypal') && (extraCfg(pv, 'paypal').clientId) && curOf(providers.paypal).includes(b.currency);
    if (pt && pt !== 'test' && Pp && !curOf(Pp).includes(b.currency) && !pp) return bad(res, `${Pp.label} לא גובה ${CUR.NAME[b.currency] ? 'ב' + CUR.NAME[b.currency] : 'ב-' + b.currency} דרך GiveIL. אפשר: ${curOf(Pp).map(x => CUR.NAME[x] || x).join(', ')}${curOf(providers.paypal).includes(b.currency) ? '. אפשר להוסיף PayPal כאמצעי תשלום נוסף – PayPal גובה ב' + (CUR.NAME[b.currency] || b.currency) : ''}`); }
  const f = {
    title: String(b.title ?? c.title).slice(0, 120), subtitle: String(b.subtitle ?? c.subtitle).slice(0, 200), story: String(b.story ?? c.story).slice(0, 20000),
    goal: +(b.goal ?? c.goal) || 0, bonus_goal: +(b.bonus_goal ?? c.bonus_goal) || 0, currency: (b.currency ?? c.currency) === c.currency || CURS.includes(b.currency) ? (b.currency ?? c.currency) || 'ILS' : 'ILS', multiplier: 1,
    start_at: b.start_at ?? c.start_at, end_at: b.end_at ?? c.end_at, cover: safeUrl(b.cover ?? c.cover), logo: safeUrl(b.logo ?? c.logo), video: safeUrl(b.video ?? c.video),
    color: /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : c.color, lang: b.lang === 'en' ? 'en' : 'he',
    settings: JSON.stringify({ ...J(c.settings), ...(b.settings || {}) }), provider: b.provider ? provEnc({ ...PV_(c.provider), ...b.provider }) : c.provider
  };
  if (b.slug && b.slug !== c.slug) { const s = slugify(b.slug); if (db.prepare('SELECT 1 FROM campaigns WHERE slug=? AND id!=?').get(s, c.id)) return bad(res, 'הכתובת תפוסה'); f.slug = s; } else f.slug = c.slug;
  db.prepare('UPDATE campaigns SET title=@title,subtitle=@subtitle,story=@story,goal=@goal,bonus_goal=@bonus_goal,currency=@currency,multiplier=@multiplier,start_at=@start_at,end_at=@end_at,cover=@cover,logo=@logo,video=@video,color=@color,lang=@lang,settings=@settings,provider=@provider,slug=@slug WHERE id=@id').run({ ...f, id: c.id });
  if (Array.isArray(b.levels)) { db.prepare('DELETE FROM levels WHERE campaign_id=?').run(c.id); b.levels.forEach((l, i) => db.prepare('INSERT INTO levels(id,campaign_id,name,amount,descr,stock,pos,icon,monthly,months) VALUES(?,?,?,?,?,?,?,?,?,?)').run(l.id || null, c.id, String(l.name || '').slice(0, 60), +l.amount || 0, String(l.descr || '').slice(0, 200), +l.stock || 0, i, String(l.icon || '').slice(0, 8), l.monthly ? 1 : 0, Math.min(120, Math.max(1, +l.months || 12)))); }
  if (Array.isArray(b.matchers)) { db.prepare('DELETE FROM matchers WHERE campaign_id=?').run(c.id); b.matchers.forEach((m, i) => db.prepare('INSERT INTO matchers(campaign_id,name,logo,pos) VALUES(?,?,?,?)').run(c.id, String(m.name || '').slice(0, 80), String(m.logo || '').slice(0, 300), i)); }
  res.json(subOut(req, campaignOut(db.prepare('SELECT * FROM campaigns WHERE id=?').get(c.id))));
});
const safeUrl = v => { const u = String(v || '').trim().slice(0, 500); return /^(https?:\/\/|\/u\/)[^\s"'<>`\\]*$/i.test(u) ? u : ''; };
const NO_PAY_OK = c => c.slug === 'nyalchun' || /נחלים\s*מהלכים/.test(String(c.title || ''));
// the campaign's own words in another language it offers: translated once, then the nonprofit edits and saves
const translator = require('./lib/translate');
app.post('/api/campaigns/:id/translate', auth, own, limit(30, 3600e3), async (req, res) => {
  const lang = String(req.body?.lang || '').slice(0, 2);
  if (!translator.LANGS[lang]) return bad(res, 'שפה לא נתמכת');
  const c = req.c, s = J(c.settings);
  if (lang === (c.lang || 'he')) return bad(res, 'זו השפה הראשית של הקמפיין');
  const src = { lang: c.lang || 'he', title: c.title || '', subtitle: c.subtitle || '', story: c.story || '', ctaText: s.ctaText || '', levels: db.prepare('SELECT id,name,descr FROM levels WHERE campaign_id=? ORDER BY pos,id').all(c.id).map(l => ({ id: String(l.id), name: l.name || '', descr: l.descr || '' })) };
  if (!src.title && !src.story) return bad(res, 'אין עדיין טקסט לתרגם');
  try {
    const t = await translator.translate({ lang, src });
    logEvent('campaign.translate', { uid: req.user.id, cid: c.id, msg: `${c.title} → ${translator.LANGS[lang]}` });
    res.json({ t });
  } catch (e) {
    if (e.off) return bad(res, 'התרגום האוטומטי לא זמין כרגע', 503);
    console.error('translate', e.message, e.detail || '');
    logEvent('campaign.translate.error', { level: 'warn', uid: req.user.id, cid: c.id, msg: e.message });
    bad(res, 'התרגום נכשל, אפשר לנסות שוב בעוד רגע', 502);
  }
});
app.get('/api/translate/status', auth, (_, res) => res.json({ on: translator.on() }));
app.post('/api/campaigns/:id/status', auth, own, (req, res) => {
  const s = req.body?.status; if (!['draft', 'test', 'live', 'ended'].includes(s)) return bad(res, 'status');
  const force = req.user.role === 'admin' && req.body?.force === true && NO_PAY_OK(req.c); // one specific campaign may go live without payments (donations closed)
  if (s === 'live' && !force && (PV_(req.c.provider).type || 'test') === 'test') return bad(res, 'כדי לעלות לאוויר צריך לחבר ספק סליקה אמיתי');
  if (s === 'live' && !force && NO_MANUAL.includes(PV_(req.c.provider).type)) return bad(res, 'דף תשלום חיצוני עם אישור ידני כבר לא נתמך. חברו ספק סליקה עם API (בטאב סליקה), ותרומות במזומן הוסיפו מהניהול.');
  if (s === 'live' && !force && PV_(req.c.provider).type === 'nedarim' && !PV_(req.c.provider).apiPassword) return bad(res, 'נדרים פלוס: חובה להזין ApiPassword לפני העלייה לאוויר – בלעדיו אי אפשר לאמת תרומות');
  if (s === 'live' && req.user.role !== 'admin' && req.user.acct === 'agency') { if ((J(req.c.settings).org || {}).verified !== 1) return res.status(409).json({ error: 'כדי לעלות לאוויר צריך להגדיר ולאמת את העמותה של הקמפיין הזה – בטאב "סליקה ועלייה לאוויר".', code: 'corg' }); }
  else if (s === 'live' && req.user.role !== 'admin' && db.prepare('SELECT org_verified FROM users WHERE id=?').get(req.user.oid)?.org_verified !== 1) return res.status(409).json({ error: 'כדי לעלות לאוויר צריך לאמת את העמותה – ב"החשבון שלי" ← העמותה ואימות. בניית הקמפיין והבדיקות פתוחות גם בלי.', code: 'org' });
  if (s === 'live' && req.user.role !== 'admin') { const u = db.prepare('SELECT email_verified FROM users WHERE id=?').get(req.user.me || req.user.id); if (mail.enabled() && !u.email_verified) return bad(res, 'כדי לעלות לאוויר יש לאמת את כתובת האימייל (בדקו את תיבת הדואר)'); const ct = db.prepare('SELECT status FROM contracts WHERE user_id=? ORDER BY id DESC LIMIT 1').get(req.user.id); if (!ct || ct.status === 'rejected') return bad(res, 'כדי לעלות לאוויר יש לחתום על הסכם השימוש'); if (ct.status !== 'approved') return bad(res, 'ההסכם והמסמכים בבדיקה אצלנו (בדרך כלל עד יום עסקים). נעדכן במייל כשאפשר לעלות לאוויר.'); const uu = db.prepare('SELECT plan_until,acct,plan_org FROM users WHERE id=?').get(req.user.oid); if (!req.c.paid && isBig(req.c)) return res.status(402).json(bigQuote(req.c) ? { error: `לקמפיין הזה סוכם מחיר בהצעה נפרדת (${nis(bigQuote(req.c).price)}). כדי לעלות לאוויר יש להסדיר את התשלום עליו.`, code: 'billing' } : { error: BIG_MSG(), code: 'quote' }); if (!req.c.paid && !planCovers(uu, req.c)) return res.status(402).json({ error: planActive(uu) ? 'המנוי השנתי מכסה עמותה אחת, והקמפיין הזה שייך לעמותה אחרת. כדי לעלות לאוויר יש להסדיר תשלום עבור הקמפיין.' : 'כדי לעלות לאוויר יש להסדיר תשלום עבור הקמפיין', code: 'billing' }); if (!req.c.paid && planFull(req.user.oid, req.c)) return res.status(402).json({ error: PLAN_FULL_MSG, code: 'billing' }); req._bindPlan = uu.acct === 'agency' && !req.c.paid && !uu.plan_org; }
  if (s === 'live' && req.user.role !== 'admin') { const st = J(req.c.settings); if (st.providerOk !== provFp(PV_(req.c.provider))) return res.status(409).json({ error: 'פרטי הסליקה בבדיקה אצלנו: מוודאים שחשבון הסליקה רשום על שם העמותה. בדרך כלל עד יום עסקים, ונעדכן במייל.', code: 'provider' }); }
  if (s === 'live' && req._bindPlan) { const n = String((J(req.c.settings).org || {}).number || ''); if (n) db.prepare("UPDATE users SET plan_org=? WHERE id=? AND COALESCE(plan_org,'')=''").run(n, req.user.oid); }
  if (s === 'live' && req.body?.clearTest) db.prepare('DELETE FROM donations WHERE campaign_id=? AND test=1').run(req.c.id);
  // a campaign taken off the air goes back to test AND stops being public; publishing again brings it back
  if ((s === 'test' && req.c.status === 'live') || (s === 'live' && J(req.c.settings).offAir)) {
    const st = J(req.c.settings); if (s === 'live') delete st.offAir; else st.offAir = true;
    db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify(st), req.c.id); pubCache.clear();
  }
  let clamped = '';
  if (s === 'live') { if (!req.c.live_at) { req.c.live_at = new Date().toISOString().slice(0, 19).replace('T', ' '); db.prepare('UPDATE campaigns SET live_at=? WHERE id=?').run(req.c.live_at, req.c.id); }
    const L = campLimit(req.c); if (L && (!req.c.end_at || String(req.c.end_at).slice(0, 16) > L.maxEnd)) { db.prepare('UPDATE campaigns SET end_at=? WHERE id=?').run(L.maxEnd, req.c.id); clamped = L.maxEnd; } }
  db.prepare('UPDATE campaigns SET status=? WHERE id=?').run(s, req.c.id); if (s !== req.c.status) ev(req, 'campaign.status', { cid: req.c.id, msg: `${req.c.title}: ${req.c.status} → ${s}${force ? ' (בלי סליקה)' : ''}` }); res.json({ ok: true, clamped });
});
app.get('/api/me/notify', auth, (req, res) => { const o = db.prepare('SELECT email FROM users WHERE id=?').get(req.user.oid) || {}; res.json({ cfg: orgNotify(req.user.oid), owner: o.email || '', mailOn: mail.enabled() }); });
app.put('/api/me/notify', auth, (req, res) => { if (req.user.sub) return bad(res, 'רק מנהל החשבון יכול לשנות את העדכונים', 403); const b = req.body || {}, cfg = {};
  for (const k of ['donation', 'donor', 'monthly', 'goal', 'daily']) cfg[k] = !!b[k];
  cfg.big = Math.max(0, Math.min(10000000, Math.round(+b.big || 0)));
  const to = String(b.to || '').split(/[,;\s]+/).filter(Boolean).slice(0, 5); if (to.some(x => !ADDR_OK(x))) return bad(res, 'אחת מכתובות המייל לא תקינה'); cfg.to = to.join(', ');
  db.prepare('INSERT INTO org_notify(org,cfg) VALUES(?,?) ON CONFLICT(org) DO UPDATE SET cfg=excluded.cfg').run(req.user.oid, JSON.stringify(cfg)); res.json({ ok: true, cfg }); });
app.delete('/api/campaigns/:id', auth, own, (req, res) => { if (J(req.c.settings).demo) return bad(res, 'זה קמפיין הדוגמה שמוצג בדף הבית של GiveIL, ולכן אי אפשר למחוק אותו. הוא לא מופיע ברשימת הקמפיינים שלכם, ואפשר לערוך אותו מניהול-על.'); const real = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) s FROM donations WHERE campaign_id=? AND test=0 AND status='paid'").get(req.c.id); if (real.n && req.user.role !== 'admin') return bad(res, `בקמפיין יש ${real.n} תרומות אמיתיות, ולכן אי אפשר למחוק אותו. אפשר לסיים אותו, או לפנות אלינו.`); db.prepare('DELETE FROM campaigns WHERE id=?').run(req.c.id); ev(req, 'campaign.delete', { level: real.n ? 'warn' : 'info', cid: req.c.id, msg: `${req.c.title}${real.n ? ` (${real.n} תרומות, ₪${real.s})` : ''}` }); res.json({ ok: true }); });
app.post('/api/campaigns/:id/duplicate', auth, own, (req, res) => {
  const c = req.c; let slug = c.slug + '-copy'; while (db.prepare('SELECT 1 FROM campaigns WHERE slug=?').get(slug)) slug += crypto.randomBytes(1).toString('hex');
  const r = db.prepare('INSERT INTO campaigns(user_id,slug,title,subtitle,story,goal,bonus_goal,currency,multiplier,start_at,end_at,cover,logo,video,color,lang,settings,provider) SELECT user_id,?,title||\' (עותק)\',subtitle,story,goal,bonus_goal,currency,multiplier,start_at,end_at,cover,logo,video,color,lang,settings,provider FROM campaigns WHERE id=?').run(slug, c.id);
  const id = r.lastInsertRowid;
  db.prepare('INSERT INTO levels(campaign_id,name,amount,descr,stock,pos) SELECT ?,name,amount,descr,stock,pos FROM levels WHERE campaign_id=?').run(id, c.id);
  db.prepare('INSERT INTO teams(campaign_id,slug,name,goal,phone,photo,descr,pos) SELECT ?,slug,name,goal,phone,photo,descr,pos FROM teams WHERE campaign_id=?').run(id, c.id);
  // groups are copied too, and each copied ambassador goes into the copy of their group (matched by the ambassador's slug)
  const gmap = {}; for (const g of groupsOf(c)) gmap[g.id] = db.prepare('INSERT INTO team_groups(campaign_id,name,goal,photo,descr,pos) VALUES(?,?,?,?,?,?)').run(id, g.name, g.goal, g.photo, g.descr, g.pos).lastInsertRowid;
  for (const t of db.prepare('SELECT slug,group_id FROM teams WHERE campaign_id=? AND group_id IS NOT NULL').all(c.id)) if (gmap[t.group_id]) db.prepare('UPDATE teams SET group_id=? WHERE campaign_id=? AND slug=?').run(gmap[t.group_id], id, t.slug);
  res.json({ id });
});
// teams
app.post('/api/campaigns/:id/teams', auth, own, (req, res) => { const b = req.body || {}; let slug = slugify(b.slug || b.name); while (db.prepare('SELECT 1 FROM teams WHERE campaign_id=? AND slug=?').get(req.c.id, slug)) slug += crypto.randomBytes(1).toString('hex'); const r = db.prepare('INSERT INTO teams(campaign_id,slug,name,goal,phone,email,photo,descr,pos,group_id) VALUES(?,?,?,?,?,?,?,?,?,?)').run(req.c.id, slug, String(b.name || '').slice(0, 80), +b.goal || 0, String(b.phone || '').slice(0, 20), String(b.email || '').trim().slice(0, 120), String(b.photo || '').slice(0, 300), String(b.descr || '').slice(0, 300), +b.pos || 0, groupIdIn(req.c, b.group_id)); if (!isTest(req.c)) consentGrant(req.c.user_id, { phone: b.phone, email: b.email }, 'org-added', req, 't' + r.lastInsertRowid, 'נוסף/ה בידי העמותה'); res.json({ id: r.lastInsertRowid, slug }); });
app.put('/api/campaigns/:id/teams/:tid', auth, own, (req, res) => { const b = req.body || {}; db.prepare('UPDATE teams SET name=?,goal=?,phone=?,email=?,photo=?,descr=?,pos=? WHERE id=? AND campaign_id=?').run(String(b.name || '').slice(0, 80), +b.goal || 0, String(b.phone || '').slice(0, 20), String(b.email || '').trim().slice(0, 120), String(b.photo || '').slice(0, 300), String(b.descr || '').slice(0, 300), +b.pos || 0, req.params.tid, req.c.id); if (b.group_id !== undefined) db.prepare('UPDATE teams SET group_id=? WHERE id=? AND campaign_id=?').run(groupIdIn(req.c, b.group_id), req.params.tid, req.c.id); res.json({ ok: true }); });
app.delete('/api/campaigns/:id/teams/:tid', auth, own, (req, res) => { db.prepare('DELETE FROM teams WHERE id=? AND campaign_id=?').run(req.params.tid, req.c.id); db.prepare('UPDATE donations SET team_id=NULL WHERE team_id=?').run(req.params.tid); res.json({ ok: true }); });
// groups of ambassadors. `members` (ambassador ids), when sent, is the full list of the group: the rest of its ambassadors leave it.
const groupIn = b => ({ name: String(b.name || '').trim().slice(0, 80), goal: Math.max(0, Math.min(1e9, Math.round(+b.goal || 0))), photo: String(b.photo || '').slice(0, 300), descr: String(b.descr || '').slice(0, 300), pos: Math.round(+b.pos || 0) });
const setMembers = (c, gid, ids) => {
  if (!Array.isArray(ids)) return;
  const want = new Set(ids.map(Number).filter(Boolean).slice(0, 5000));
  db.transaction(() => {
    db.prepare('UPDATE teams SET group_id=NULL WHERE campaign_id=? AND group_id=?').run(c.id, gid);
    const put = db.prepare('UPDATE teams SET group_id=? WHERE id=? AND campaign_id=?');
    for (const id of want) put.run(gid, id, c.id);
  })();
};
const groupsRefresh = c => { const test = isTest(c); emit(c.id, 'refresh', { stats: stats(c, test), teams: teamStats(c, test), groups: groupsOf(c) }); };
app.post('/api/campaigns/:id/groups', auth, own, (req, res) => {
  const b = req.body || {}, g = groupIn(b); if (!g.name) return bad(res, 'נא להזין שם לקבוצה');
  if (db.prepare('SELECT COUNT(*) n FROM team_groups WHERE campaign_id=?').get(req.c.id).n >= 300) return bad(res, 'אפשר עד 300 קבוצות בקמפיין');
  const id = db.prepare('INSERT INTO team_groups(campaign_id,name,goal,photo,descr,pos) VALUES(?,?,?,?,?,?)').run(req.c.id, g.name, g.goal, g.photo, g.descr, g.pos).lastInsertRowid;
  setMembers(req.c, id, b.members); groupsRefresh(req.c); res.json({ id });
});
app.put('/api/campaigns/:id/groups/:gid', auth, own, (req, res) => {
  const gid = +req.params.gid; if (!db.prepare('SELECT 1 FROM team_groups WHERE id=? AND campaign_id=?').get(gid, req.c.id)) return bad(res, 'not found', 404);
  const b = req.body || {}, g = groupIn(b); if (!g.name) return bad(res, 'נא להזין שם לקבוצה');
  db.prepare('UPDATE team_groups SET name=?,goal=?,photo=?,descr=?,pos=? WHERE id=? AND campaign_id=?').run(g.name, g.goal, g.photo, g.descr, g.pos, gid, req.c.id);
  setMembers(req.c, gid, b.members); groupsRefresh(req.c); res.json({ ok: true });
});
app.delete('/api/campaigns/:id/groups/:gid', auth, own, (req, res) => {
  const gid = +req.params.gid; if (!db.prepare('SELECT 1 FROM team_groups WHERE id=? AND campaign_id=?').get(gid, req.c.id)) return bad(res, 'not found', 404);
  db.transaction(() => { db.prepare('UPDATE teams SET group_id=NULL WHERE campaign_id=? AND group_id=?').run(req.c.id, gid); db.prepare('DELETE FROM team_groups WHERE id=? AND campaign_id=?').run(gid, req.c.id); })();
  groupsRefresh(req.c); res.json({ ok: true });
});
// donations (owner)
app.get('/api/campaigns/:id/updates', auth, own, (req, res) => res.json(db.prepare('SELECT * FROM updates WHERE campaign_id=? ORDER BY id DESC').all(req.c.id)));
app.post('/api/campaigns/:id/updates', auth, own, (req, res) => { const b = req.body || {}; if (!String(b.title || b.body || '').trim()) return bad(res, 'נא להזין תוכן'); const r = db.prepare('INSERT INTO updates(campaign_id,title,body,image) VALUES(?,?,?,?)').run(req.c.id, String(b.title || '').slice(0, 120), String(b.body || '').slice(0, 4000), String(b.image || '').slice(0, 300)); emit(req.c.id, 'update', { id: r.lastInsertRowid }); res.json({ ok: true, id: r.lastInsertRowid }); });
app.delete('/api/campaigns/:id/updates/:uid', auth, own, (req, res) => { db.prepare('DELETE FROM updates WHERE id=? AND campaign_id=?').run(req.params.uid, req.c.id); res.json({ ok: true }); });
// how a donation was paid, in one word: through the processor (and with which wallet), or off-line
const PAY_WAYS = ['cash', 'transfer', 'check', 'standing', 'card', 'bit', 'paybox', 'applepay', 'googlepay', 'other'];
function payWay(d) {
  const m = J(d.meta) || {};
  if (PAY_WAYS.includes(m.payMethod)) return m.payMethod;
  if (d.provider === 'manual') return 'other';
  if (d.provider === 'import') return 'import';
  if (d.provider === 'test') return 'test';
  return PAY_WAYS.includes(m.method) ? m.method : 'card';
}
// An attempt the same person later completed in this campaign is not an unfinished donation any more:
// it is not counted as one, not listed as one, and no reminder goes out for it. Matched by the recovery
// link it came from, or by the same phone or the same email, and only a success that came after it counts.
const DONE_LATER = `EXISTS (SELECT 1 FROM donations p WHERE p.campaign_id=d.campaign_id AND p.status='paid' AND p.test=d.test AND p.id>d.id AND (p.resumed_from=d.id
  OR (COALESCE(d.phone,'')<>'' AND REPLACE(REPLACE(COALESCE(p.phone,''),'-',''),' ','')=REPLACE(REPLACE(d.phone,'-',''),' ',''))
  OR (COALESCE(d.email,'')<>'' AND LOWER(COALESCE(p.email,''))=LOWER(d.email))))`;
app.get('/api/campaigns/:id/donations', auth, own, (req, res) => {
  const { q, status, test } = req.query; let sql = `SELECT d.*, t.name team, ${DONE_LATER} doneLater FROM donations d LEFT JOIN teams t ON t.id=d.team_id WHERE d.campaign_id=?`; const p = [req.c.id];
  // "active" = started in the last 20 minutes and not paid yet; "abandoned" = started earlier and never finished
  if (status === 'active') sql += ` AND d.status='pending' AND d.created >= datetime('now','-20 minutes') AND NOT ${DONE_LATER}`;
  else if (status === 'abandoned') sql += ` AND d.status='pending' AND d.created < datetime('now','-20 minutes') AND NOT ${DONE_LATER}`;
  else if (status === 'failed' || status === 'pending') { sql += ` AND d.status=? AND NOT ${DONE_LATER}`; p.push(status); }
  else if (status === 'donelater') sql += ` AND d.status IN ('pending','failed') AND ${DONE_LATER}`;
  else if (status) { sql += ' AND d.status=?'; p.push(status); }
  if (test !== undefined && test !== '') { sql += ' AND d.test=?'; p.push(test === '1' ? 1 : 0); }
  if (req.query.id) { sql += ' AND d.id=?'; p.push(+req.query.id || 0); }
  if (q) { sql += ' AND (d.name LIKE ? OR d.phone LIKE ? OR d.email LIKE ? OR d.dedication LIKE ?)'; p.push(...Array(4).fill('%' + q + '%')); }
  sql += ' ORDER BY d.id DESC LIMIT 2000'; const lite = req.user.sub && !req.user.sub.donations; // members without donor access get amounts & times only (for the live charts)
  // a possible double: two paid donations with the same Nedarim reference, or by the same donor (phone or email) with the same sum and
  // kind within 3 days - shown to the manager to check, nothing is changed
  const DUP = {}; if (!lite) { const paidAll = db.prepare("SELECT id,ref,phone,email,amount,monthly,installments,created,status FROM donations WHERE campaign_id=? AND test=? AND (status='paid' OR (status='cancelled' AND shown IS NOT NULL))").all(req.c.id, test === '1' ? 1 : 0), g = {};
    const add = (k, d) => { if (k) (g[k] ||= []).push(d); };
    for (const d of paidAll) { const ref = String(d.ref || ''); if (ref && !/^(manual|import:|TEST-)/.test(ref)) add('r' + ref, d);
      const ph = String(d.phone || '').replace(/\D/g, '').slice(-9), em = String(d.email || '').trim().toLowerCase(), kind = `${+d.amount}|${d.monthly ? 'm' : 'o'}|${d.installments || 1}`;
      if (ph.length === 9) add('p' + ph + kind, d); else if (em) add('e' + em + kind, d); }
    for (const [k, ds] of Object.entries(g)) { if (ds.length < 2) continue; const t = d => Date.parse(String(d.created).replace(' ', 'T') + 'Z');
      for (const a of ds) { const others = ds.filter(b => b.id !== a.id && (k[0] === 'r' || Math.abs(t(a) - t(b)) < 3 * 864e5)).map(b => b.id); if (others.length) DUP[a.id] = [...new Set([...(DUP[a.id] || []), ...others])]; } } }
  // the management screens count in the campaign's currency: a donation paid in another one comes by its value, with what was charged beside it
  res.json(db.prepare(sql).all(...p).map(d => d.fx && d.fx !== 1 ? { ...d, paid_in: { amount: d.amount, currency: d.currency, sym: CSYM(d.currency) }, amount: inCamp(d), shown: d.shown != null ? Math.round(d.shown * d.fx) : d.shown } : d).map(d => lite ? { id: d.id, amount: d.amount, status: d.status, test: d.test, created: d.created, paid_at: d.paid_at, monthly: d.monthly, team_id: d.team_id, doneLater: d.doneLater } : ({ ...d, how: payWay(d), meta: undefined, keva_missing: kevaMissing(d) || undefined, dup: DUP[d.id] })));
});
const XLSX = require('./lib/xlsx');
const ST_HE = { paid: 'שולם', pending: 'ממתין', failed: 'נכשל', refunded: 'הוחזר', cancelled: 'בוטל' };
const PROV_HE = { manual: 'ידני', import: 'ייבוא', test: 'בדיקה', nedarim: 'נדרים פלוס', meshulam: 'Grow', paypal: 'PayPal', link: 'דף תשלום', bit: 'ביט', paybox: 'PayBox' };
const HOW_HE = { cash: 'מזומן', transfer: 'העברה בנקאית', check: 'צ׳ק', standing: 'הוראת קבע בנקאית', card: 'כרטיס אשראי', bit: 'ביט', paybox: 'פייבוקס', applepay: 'Apple Pay', googlepay: 'Google Pay', other: 'אחר', import: 'ייבוא', test: 'בדיקה' };
const xlsxSend = (res, name, buf) => { res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'); res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(name)}.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}.xlsx`); res.send(buf); };
const today = () => new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
app.get('/api/campaigns/:id/donations.xlsx', auth, own, (req, res) => {
  const c = req.c; const all = db.prepare("SELECT d.*, t.name team, g.name grp FROM donations d LEFT JOIN teams t ON t.id=d.team_id LEFT JOIN team_groups g ON g.id=t.group_id WHERE d.campaign_id=? AND (d.test=? OR d.provider='import') ORDER BY COALESCE(d.paid_at,d.created), d.id").all(c.id, isTest(c) ? 1 : 0);
  const kind = d => d.monthly ? 'הוראת קבע' : (d.installments > 1 ? 'תשלומים' : 'חד-פעמי');
  // the report is in the campaign's currency: a donation paid in another one is listed by its value, and the note says what was charged
  for (const d of all) if (d.fx && d.fx !== 1) { d.note = `שולם ${CSYM(d.currency)}${(+d.amount || 0).toLocaleString('en-US')} (שער ${d.fx})${d.note ? ' · ' + d.note : ''}`; if (d.shown != null) d.shown = Math.round(d.shown * d.fx); d.amount = inCamp(d); }
  const GS = groupStats(c, isTest(c)), hasG = GS.length > 0;
  // each donation's history in one cell, oldest first: when, who, what changed
  const HL = {}, hd = v => new Date(String(v).replace(' ', 'T') + 'Z').toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
  for (const h of db.prepare('SELECT donation_id,at,who,text FROM donation_log WHERE campaign_id=? ORDER BY at,id').all(c.id)) (HL[h.donation_id] ||= []).push(`${hd(h.at)} · ${h.who || 'המערכת'}: ${String(h.text || '').replace(/\n/g, ' / ')}`);
  const histOf = d => (HL[d.id] || []).join('\n').slice(0, 32000);
  const cols = [{ h: '#', t: 'int', w: 6, count: 1 }, { h: 'תאריך', t: 'date', w: 17 }, { h: 'שם התורם', w: 24 }, { h: 'סכום כולל', t: 'money', w: 13, sum: 1 }, { h: 'סוג', w: 12 }, { h: 'לחודש', t: 'money', w: 11 }, { h: 'חודשים / תשלומים', t: 'int', w: 11 }, { h: 'הקדשה', t: 'wrap', w: 28 }, { h: 'שגריר', w: 16 }, ...(hasG ? [{ h: 'קבוצה', w: 16 }] : []), { h: 'טלפון', w: 14 }, { h: 'אימייל', w: 24 }, { h: 'ת.ז.', w: 11 }, { h: 'אופן התשלום', w: 14 }, { h: 'דרך', w: 11 }, { h: 'סטטוס', w: 9 }, { h: 'אסמכתא', w: 14 }, { h: 'אנונימי', w: 8 }, { h: 'הערה', t: 'wrap', w: 40 }, { h: 'היסטוריה', t: 'wrap', w: 80 }];
  const row = (d, i) => [i + 1, d.paid_at || d.created, d.name, d.amount, kind(d), d.monthly && d.installments > 1 ? Math.round(d.amount / d.installments * 100) / 100 : '', d.installments > 1 ? d.installments : '', d.dedication, d.team || '', ...(hasG ? [d.grp || ''] : []), d.phone, d.email, d.id_number || '', HOW_HE[payWay(d)] || '', PROV_HE[d.provider] || d.provider, ST_HE[d.status] || d.status, d.ref && !/^import:/.test(d.ref) ? d.ref : '', d.anonymous ? 'כן' : '', d.note || '', histOf(d)];
  const paid = all.filter(d => d.status === 'paid'), other = all.filter(d => d.status !== 'paid');
  const teams = teamStats(c, isTest(c)); const noTeam = paid.filter(d => !d.team_id);
  const sheets = [{ name: 'תרומות', title: `תרומות – ${c.title} · הופק ${today()}`, cols, rows: paid.map(row), totals: { label: 'סה"כ' } }];
  const gName = id => (GS.find(g => g.id === id) || {}).name || '';
  // the totals on the page never go down (a standing order cancelled or lowered keeps what it showed): where they differ from
  // what was counted, every sheet shows both, and a sheet of its own lists each donation behind the gap and why
  const showOf = d => d.status === 'paid' || (d.status === 'cancelled' && d.shown != null) ? Math.max(+d.shown || 0, d.status === 'paid' ? +d.amount || 0 : 0) : 0, cntOf = d => d.status === 'paid' ? +d.amount || 0 : 0;
  const gapD = all.filter(d => showOf(d) > cntOf(d)), hasGap = gapD.length > 0;
  const cntT = id => paid.filter(d => d.team_id === id).reduce((a, d) => a + d.amount, 0);
  if (hasGap) { const gap = gapD.reduce((a, d) => a + showOf(d) - cntOf(d), 0), st = stats(c, isTest(c)), cx = gapD.filter(d => d.status === 'cancelled').length;
    sheets.unshift({ name: 'סיכום', title: `סיכום – ${c.title} · הופק ${today()}`, cols: [{ h: 'פריט', w: 46, count: 0 }, { h: 'סכום', t: 'money', w: 16 }, { h: 'תרומות', t: 'int', w: 10 }, { h: 'הסבר', t: 'wrap', w: 70 }], rows: [
      ['מוצג בדף הקמפיין ובמונים', st.total, st.count, 'הסכום שהציבור והשגרירים רואים. הוא לא יורד כשהוראת קבע מבוטלת או מוקטנת.'],
      ['נספר בפועל (תרומות ששולמו)', st.counted, st.countedN, 'מה שהתרומות שווות היום: בהוראת קבע שבוטלה, רק מה שנגבה עד הביטול.'],
      ['הפרש', gap, gapD.length, `הוראות קבע שבוטלו או הוקטנו בנדרים אחרי שהופיעו בדף${cx ? ` (מהן ${cx} שבוטלו לפני שנגבה בהן חיוב)` : ''}. הפירוט בגיליון "הפרש מהדף".`]] });
    sheets.push({ name: 'הפרש מהדף', title: `תרומות שמופיעות בדף ביותר ממה שנספר – ${c.title}`, cols: [{ h: '#', t: 'int', w: 6, count: 1 }, { h: 'תאריך', t: 'date', w: 17 }, { h: 'שם התורם', w: 24 }, { h: 'שגריר', w: 16 }, { h: 'מופיע בדף', t: 'money', w: 13, sum: 1 }, { h: 'נספר בפועל', t: 'money', w: 13, sum: 1 }, { h: 'הפרש', t: 'money', w: 12, sum: 1 }, { h: 'סטטוס', w: 9 }, { h: 'למה', t: 'wrap', w: 60 }],
      rows: gapD.map((d, i) => [i + 1, d.paid_at || d.created, d.name, d.team || '', showOf(d), cntOf(d), showOf(d) - cntOf(d), ST_HE[d.status] || d.status, String(d.note || '').replace(/^[^\p{L}\d]+/u, '')]), totals: { label: 'סה"כ' } }); }
  const both = hasGap ? [{ h: 'גויס (בדף)', t: 'money', w: 14, sum: 1 }, { h: 'נספר בפועל', t: 'money', w: 13, sum: 1 }] : [{ h: 'גויס', t: 'money', w: 14, sum: 1 }];
  if (hasG) { const loose = teams.filter(t => !t.group_id), gc = g => teams.filter(t => t.group_id === g.id).reduce((a, t) => a + cntT(t.id), 0); sheets.push({ name: 'לפי קבוצה', title: `סיכום לפי קבוצה – ${c.title}`, cols: [{ h: 'קבוצה', w: 24, count: 0 }, { h: 'שגרירים', t: 'int', w: 10, sum: 1 }, { h: 'תרומות', t: 'int', w: 10, sum: 1 }, ...both, { h: 'יעד', t: 'money', w: 14, sum: 1 }, { h: '% מהיעד', t: 'pct', w: 10 }], rows: [...GS.map(g => [g.name, g.members, g.n, g.total, ...(hasGap ? [gc(g)] : []), g.goal || '', g.goal ? g.total / g.goal : '']), ...(loose.length ? [['שגרירים בלי קבוצה', loose.length, loose.reduce((a, t) => a + t.n, 0), loose.reduce((a, t) => a + t.total, 0), ...(hasGap ? [loose.reduce((a, t) => a + cntT(t.id), 0)] : []), '', '']] : [])], totals: { label: 'סה"כ' } }); }
  if (teams.length) sheets.push({ name: 'לפי שגריר', title: `סיכום לפי שגריר – ${c.title}`, cols: [{ h: 'שגריר', w: 24, count: 0 }, ...(hasG ? [{ h: 'קבוצה', w: 18 }] : []), { h: 'תרומות', t: 'int', w: 10, sum: 1 }, ...both, { h: 'יעד', t: 'money', w: 14, sum: 1 }, { h: '% מהיעד', t: 'pct', w: 10 }], rows: [...teams.map(t => [t.name, ...(hasG ? [gName(t.group_id)] : []), t.n, t.total, ...(hasGap ? [cntT(t.id)] : []), t.goal || '', t.goal ? t.total / t.goal : '']), ...(noTeam.length ? [['ללא שגריר', ...(hasG ? [''] : []), noTeam.length, all.filter(d => !d.team_id).reduce((a, d) => a + showOf(d), 0), ...(hasGap ? [noTeam.reduce((a, d) => a + d.amount, 0)] : []), '', '']] : [])], totals: { label: 'סה"כ' } });
  if (other.length) sheets.push({ name: 'לא הושלמו', title: 'תרומות שלא הושלמו (ממתינות / נכשלו)', cols, rows: other.map(row) });
  xlsxSend(res, `${c.title} - תרומות`, XLSX.build(sheets));
});
// income reports: by month, year, campaign and way of payment, standing orders and a 12-month forecast
require('./lib/reports')(app, { db, bad, auth, own, isTest: c => isTest(c), myCamps, payWay: d => payWay(d), HOW_HE, donorsActive });
app.get('/api/campaigns/:id/teams.xlsx', auth, own, (req, res) => {
  const c = req.c; const B = base(req); const teams = teamStats(c, isTest(c));
  const GS = groupsOf(c), hasG = GS.length > 0, gName = id => (GS.find(g => g.id === id) || {}).name || '';
  const phones = Object.fromEntries(db.prepare('SELECT id,phone FROM teams WHERE campaign_id=?').all(c.id).map(t => [t.id, t.phone]));
  const rows = teams.map((t, i) => [i + 1, t.name, ...(hasG ? [gName(t.group_id)] : []), phones[t.id] || '', `${B}/c/${c.slug}/${t.slug}`, t.goal || '', t.total, t.n, t.goal ? t.total / t.goal : '']);
  xlsxSend(res, `${c.title} - שגרירים`, XLSX.build([{ name: 'שגרירים', title: `שגרירים – ${c.title} · הופק ${today()}`, cols: [{ h: 'דירוג', t: 'int', w: 7 }, { h: 'שגריר', w: 24, count: 1 }, ...(hasG ? [{ h: 'קבוצה', w: 18 }] : []), { h: 'טלפון', w: 14 }, { h: 'קישור אישי', w: 44 }, { h: 'יעד', t: 'money', w: 13, sum: 1 }, { h: 'גויס', t: 'money', w: 13, sum: 1 }, { h: 'תרומות', t: 'int', w: 10, sum: 1 }, { h: '% מהיעד', t: 'pct', w: 10 }], rows, totals: { label: 'סה"כ' } }]));
});
app.get('/api/campaigns/:id/donations.csv', auth, own, (req, res) => {
  const rows = db.prepare("SELECT d.*, t.name team FROM donations d LEFT JOIN teams t ON t.id=d.team_id WHERE d.campaign_id=? AND d.test=? ORDER BY d.id").all(req.c.id, isTest(req.c) ? 1 : 0);
  const esc = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const csv = '﻿' + ['מזהה', 'תאריך', 'שם', 'טלפון', 'אימייל', 'ת.ז.', 'סכום', 'מטבע', 'תשלומים', 'הו"ק', 'הקדשה', 'שגריר', 'סטטוס', 'ספק', 'אסמכתא', 'אנונימי'].map(esc).join(',') + '\n' + rows.map(d => [d.id, d.paid_at || d.created, d.name, d.phone, d.email, d.id_number, d.amount, d.currency, d.installments, d.monthly ? 'כן' : '', d.dedication, d.team, d.status, d.provider, d.ref, d.anonymous ? 'כן' : ''].map(esc).join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${req.c.slug}-donations.csv"`); res.send(csv);
});
app.post('/api/campaigns/:id/donations', auth, own, (req, res) => {
  actor(actorOf(req.user)); const b = req.body || {}; const amt = Math.round(+b.amount || 0); if (amt <= 0) return bad(res, 'סכום');
  const way = PAY_WAYS.includes(b.method) ? b.method : 'cash';
  const r = db.prepare("INSERT INTO donations(campaign_id,team_id,amount,currency,name,phone,email,dedication,anonymous,status,test,provider,ref,installments,monthly,token,meta,paid_at) VALUES(?,?,?,?,?,?,?,?,?,'paid',?,'manual',?,?,?,?,?,datetime('now'))").run(req.c.id, +b.team_id || null, amt, req.c.currency, String(b.name || 'תורם').slice(0, 80), String(b.phone || '').slice(0, 20), String(b.email || '').slice(0, 120), String(b.dedication || '').slice(0, 300), b.anonymous ? 1 : 0, isTest(req.c) ? 1 : 0, String(b.ref || '').slice(0, 80), +b.installments || 1, b.monthly ? 1 : 0, crypto.randomBytes(12).toString('hex'), JSON.stringify({ payMethod: way }));
  const d = db.prepare('SELECT * FROM donations WHERE id=?').get(r.lastInsertRowid);
  emit(req.c.id, 'donation', { donation: publicDonation(d), stats: stats(req.c, d.test) }); emitTeams(req.c, d.test); res.json({ id: d.id });
});
// "YYYY-MM-DD HH:MM[:SS]" in Israel local time → UTC "YYYY-MM-DD HH:MM:SS" (DST-aware)
const ilToUtc = v => { const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/); if (!m) return null; const guess = Date.UTC(+m[1], m[2] - 1, +m[3], +(m[4] || 12), +(m[5] || 0), +(m[6] || 0)); const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(guess)).map(x => [x.type, x.value])); const asIL = Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second); return new Date(guess - (asIL - guess)).toISOString().slice(0, 19).replace('T', ' '); };
app.post('/api/campaigns/:id/donations/import', auth, own, limit(10, 60000), (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 5000) : []; const months = Math.min(120, Math.max(0, Math.round(+req.body?.months || 0)));
  if (!rows.length) return bad(res, 'לא נמצאו שורות לייבוא');
  const ins = db.prepare("INSERT INTO donations(campaign_id,amount,currency,name,dedication,anonymous,status,test,provider,ref,installments,monthly,token,created,paid_at) VALUES(?,?,?,?,?,?,'paid',0,'import',?,?,?,?,?,?)");
  const has = db.prepare("SELECT 1 FROM donations WHERE campaign_id=? AND ref=?");
  let added = 0, skipped = 0, sum = 0;
  db.transaction(() => { for (const r of rows) {
    const amt = Math.round(+String(r.amount || '').replace(/[^\d.]/g, '') || 0); if (amt <= 0) { skipped++; continue; }
    const ref = String(r.ref || '').slice(0, 80); if (ref && has.get(req.c.id, ref)) { skipped++; continue; }
    const dt = ilToUtc(r.date) || new Date().toISOString().slice(0, 19).replace('T', ' ');
    const anon = r.anonymous ? 1 : 0; const name = anon ? 'אנונימי' : String(r.name || 'תורם').trim().slice(0, 80);
    ins.run(req.c.id, amt, req.c.currency, name, String(r.dedication || '').slice(0, 300), anon, ref, months || 1, months ? 1 : 0, crypto.randomBytes(12).toString('hex'), dt, dt); added++; sum += amt;
  } })();
  ev(req, 'donation.import', { cid: req.c.id, msg: `${req.c.title}: ${added} תרומות · ₪${sum}${skipped ? ` · ${skipped} דולגו` : ''}` });
  res.json({ ok: true, added, skipped, sum, live: !isTest(req.c) });
});
app.get('/api/campaigns/:id/donations/:did', auth, own, (req, res) => { const d = db.prepare('SELECT d.*, t.name team FROM donations d LEFT JOIN teams t ON t.id=d.team_id WHERE d.id=? AND d.campaign_id=?').get(req.params.did, req.c.id); if (!d) return bad(res, 'not found', 404); res.json({ ...d, how: payWay(d), meta: undefined, keva_off: J(d.meta || '{}').kevaOff || null, keva_missing: kevaMissing(d), rec: (r => r ? { provider: r.key, name: r.he, id: r.id, caps: r.caps } : null)(REC.of(d)), history: db.prepare('SELECT at,who,kind,text FROM donation_log WHERE donation_id=? ORDER BY at, id').all(d.id) }); });
function donUpdate(c, d, b, user) {
  // a standing order cancelled at Nedarim is counted at what was charged: its sum and months are not edited by hand afterwards
  if ((J(d.meta || '{}').kevaOff || {}).act === 'cancel') { for (const k of ['amount', 'kind', 'months', 'installments', 'monthly', 'per']) delete b[k]; }
  if (b.note !== undefined && String(b.note ?? '').trim() === String(d.note || '').trim()) delete b.note; // an unchanged note is not cut to 300 characters on save
  if (b.status === 'paid' && d.status !== 'paid') { markPaid(d.id, { ref: b.ref || d.ref || 'manual', meta: { ...J(d.meta), manualBy: user.email, manualAt: new Date().toISOString(), verified: 1 } }); if (!b.note) b.note = `אושר ידנית על ידי ${user.email}`; delete b.status; }
  const f = {};
  if (b.name !== undefined) f.name = String(b.name).trim().slice(0, 80) || 'תורם';
  if (b.amount !== undefined && +b.amount > 0) f.amount = Math.round(+b.amount);
  for (const [k, n] of [['phone', 20], ['email', 120], ['dedication', 300], ['ref', 80], ['note', 300], ['id_number', 12]]) if (b[k] !== undefined) f[k] = String(b[k] ?? '').trim().slice(0, n);
  if (b.anonymous !== undefined) f.anonymous = b.anonymous ? 1 : 0;
  if (b.method !== undefined && PAY_WAYS.includes(b.method)) f.meta = JSON.stringify({ ...J(d.meta), payMethod: b.method }).slice(0, 4000);
  if (b.team_id !== undefined) f.team_id = +b.team_id && db.prepare('SELECT 1 FROM teams WHERE id=? AND campaign_id=?').get(+b.team_id, c.id) ? +b.team_id : null;
  if (b.status !== undefined && ['paid', 'pending', 'failed', 'refunded', 'cancelled'].includes(b.status)) f.status = b.status;
  if (b.kind !== undefined) { const n = Math.min(120, Math.max(1, Math.round(+b.months || 1))); if (b.kind === 'monthly') { f.monthly = 1; f.installments = Math.max(2, n); } else if (b.kind === 'installments') { f.monthly = 0; f.installments = Math.max(2, n); } else { f.monthly = 0; f.installments = 1; } }
  if (b.date !== undefined && b.date) { const u = ilToUtc(b.date); if (u && u.slice(0, 16) !== String(d.paid_at || '').slice(0, 16)) { f.paid_at = u; } } // the form shows minutes: the same minute is no change
  const keys = Object.keys(f); if (keys.length) db.prepare(`UPDATE donations SET ${keys.map(k => k + '=@' + k).join(',')} WHERE id=@id`).run({ ...f, id: d.id });
  if (d.provider === 'nedarim') kevaMissMark(d.id); // switched to a standing order with none at Nedarim - or fixed
}
app.patch('/api/campaigns/:id/donations/:did', auth, own, (req, res) => {
  actor(actorOf(req.user));
  const d = db.prepare('SELECT * FROM donations WHERE id=? AND campaign_id=?').get(req.params.did, req.c.id); if (!d) return bad(res, 'not found', 404);
  // a sum typed in the management screen is in the campaign's currency; a donation paid in another one keeps its own
  const body = { ...(req.body || {}) }; if (d.fx && d.fx !== 1 && body.amount !== undefined && +body.amount > 0) { const same = [inCamp(d), Math.round(inCamp(d) / Math.max(1, +d.installments || 1))].some(v => Math.abs(+body.amount - v) <= 1); if (!same) return bad(res, `התרומה שולמה ב${CUR.NAME[d.currency] || d.currency} (${CSYM(d.currency)}${d.amount}). את הסכום שלה לא משנים כאן`); delete body.amount; }
  donUpdate(req.c, d, body, req.user);
  emit(req.c.id, 'refresh', { stats: stats(req.c, d.test), teams: teamStats(req.c, d.test) }); res.json({ ok: true });
});
app.post('/api/campaigns/:id/donations/bulk', auth, own, (req, res) => {
  actor(actorOf(req.user));
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Boolean).slice(0, 5000); const act = req.body?.action; const v = req.body?.value || {};
  if (!ids.length) return bad(res, 'לא נבחרו תרומות');
  const rows = db.prepare(`SELECT * FROM donations WHERE campaign_id=? AND id IN (${ids.map(() => '?').join(',')})`).all(req.c.id, ...ids); let n = 0;
  db.transaction(() => { for (const d of rows) {
    if (act === 'delete') db.prepare('DELETE FROM donations WHERE id=?').run(d.id);
    else if (act === 'team') donUpdate(req.c, d, { team_id: v.team_id }, req.user);
    else if (act === 'kind') donUpdate(req.c, d, { kind: v.kind, months: v.months }, req.user);
    else if (act === 'status') donUpdate(req.c, d, { status: v.status }, req.user);
    else if (act === 'anonymous') donUpdate(req.c, d, { anonymous: !!v.anonymous }, req.user);
    else continue; n++;
  } })();
  emit(req.c.id, 'refresh', { stats: stats(req.c, isTest(req.c)), teams: teamStats(req.c, isTest(req.c)) }); res.json({ ok: true, n });
});

// a deleted donation is kept aside (never shown, never counted) so a record that was removed by mistake can still be explained or restored
db.exec("CREATE TABLE IF NOT EXISTS donations_trash(id INTEGER PRIMARY KEY AUTOINCREMENT, donation_id INTEGER, campaign_id INTEGER, by_user INTEGER, row TEXT, deleted TEXT DEFAULT (datetime('now')))");
app.delete('/api/campaigns/:id/donations/:did', auth, own, (req, res) => { actor(actorOf(req.user)); const d = db.prepare('SELECT * FROM donations WHERE id=? AND campaign_id=?').get(req.params.did, req.c.id);
  if (d) { try { db.prepare('INSERT INTO donations_trash(donation_id,campaign_id,by_user,row) VALUES(?,?,?,?)').run(d.id, req.c.id, req.user.id, JSON.stringify(d)); } catch (e) { console.error('donation trash', e.message); } console.log('donation deleted', d.id, JSON.stringify({ campaign: req.c.id, status: d.status, amount: d.amount, monthly: d.monthly, months: d.installments, provider: d.provider, ref: d.ref || '', note: String(d.note || '').slice(0, 160), by: req.user.id })); }
  db.prepare('DELETE FROM donations WHERE id=? AND campaign_id=?').run(req.params.did, req.c.id); if (d) emit(req.c.id, 'refresh', { stats: stats(req.c, d.test), teams: teamStats(req.c, d.test) }); res.json({ ok: true }); });
app.post('/api/campaigns/:id/clear-test', auth, own, (req, res) => { actor(actorOf(req.user)); db.prepare('DELETE FROM donations WHERE campaign_id=? AND test=1').run(req.c.id); emit(req.c.id, 'refresh', { stats: stats(req.c, true), teams: teamStats(req.c, true) }); res.json({ ok: true }); });
app.get('/api/currencies', (_, res) => res.json(CUR.LIST.map(([code, name]) => ({ code, name, sym: CUR.sym(code), rate: fxRate(code, 'ILS') }))));
app.get('/api/providers', (_, res) => res.json(Object.entries(providers).filter(([k]) => !NO_MANUAL.includes(k)).map(([k, v]) => ({ type: k, label: v.label, fields: v.fields, currencies: curOf(v), manual: !!v.manual, wallets: v.wallets || [], direct: v.direct || [], noMonthly: !!v.noMonthly, noInst: !!v.noInstallments, ilsOnly: !!v.ilsOnly, monthlyNeeds: !!v.monthlyOk, unverified: ['tranzila', 'morning'].includes(k) }))));

// ---------- superadmin ----------
const adm = (req, res, next) => req.user.role === 'admin' ? next() : bad(res, 'auth', 403);
app.get('/api/admin/overview', auth, adm, (req, res) => res.json({
  users: db.prepare('SELECT id,parent_id,manager_id,(SELECT m.email FROM users m WHERE m.id=users.manager_id) mgr_email,email,name,org,org_number,org_name,acct,org_verified,org_status,phone,role,created,role_title,address,city,website,s46,consent_at,marketing,email_verified,plan_until,blocked,block_note,last_seen,logins,(SELECT COUNT(*) FROM contracts WHERE user_id=users.id) contracts,(SELECT status FROM contracts WHERE user_id=users.id ORDER BY id DESC LIMIT 1) contract_status,(SELECT COUNT(*) FROM campaigns WHERE user_id=users.id) campaigns FROM users ORDER BY id DESC').all(),
  campaigns: db.prepare("SELECT c.id,c.slug,c.title,c.status,c.paid,c.user_id,c.settings,(SELECT COALESCE(SUM(n),0) FROM pv WHERE k='c:'||c.id AND day>=date('now','-6 day')) views7,u.plan_until,c.goal,c.multiplier,c.end_at,c.created,u.email owner,u.org_name, (SELECT COUNT(*) FROM donations d WHERE d.campaign_id=c.id AND d.status='paid' AND d.test=0) n, (SELECT COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) FROM donations d WHERE d.campaign_id=c.id AND d.status='paid' AND d.test=0) raised FROM campaigns c JOIN users u ON u.id=c.user_id ORDER BY c.id DESC").all().map(c => { const st = J(c.settings); return { ...c, settings: undefined, paused: !!st.adminPaused, providerOk: !!st.providerOk, msg: { email: (st.msg || {}).email !== false, wa: !!(st.msg || {}).wa, sms: !!(st.msg || {}).sms } }; }),
  totals: db.prepare("SELECT COUNT(*) donations, COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) raised FROM donations WHERE status='paid' AND test=0").get(),
  live: db.prepare("SELECT COUNT(*) c FROM campaigns WHERE status='live'").get().c,
  today: db.prepare("SELECT COUNT(*) n, COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) s FROM donations WHERE status='paid' AND test=0 AND date(paid_at)=date('now')").get(),
  daily: db.prepare("SELECT date(paid_at) d, COUNT(*) n, SUM(ROUND(amount*COALESCE(fx,1))) s FROM donations WHERE status='paid' AND test=0 AND paid_at>=date('now','-30 day') GROUP BY d ORDER BY d").all()
}));
app.get('/api/admin/contracts', auth, adm, (_, res) => res.json(db.prepare("SELECT id,user_id,name,id_number,role_title,org,org_number,email,phone,sent,created,method,file,docs,status,review_note FROM contracts ORDER BY status='pending' DESC, id DESC").all().map(c => ({ ...c, docs: J(c.docs) }))));
app.post('/api/admin/users/:id/reset', auth, adm, (req, res) => { const pw = 'Ttm' + crypto.randomBytes(3).toString('hex') + '!'; db.prepare('UPDATE users SET pass=?, tv=COALESCE(tv,0)+1 WHERE id=?').run(hashPw(pw), req.params.id); ev(req, 'admin.reset_pw', { meta: { target: +req.params.id } }); res.json({ ok: true, password: pw }); });
app.get('/api/admin/mail', auth, adm, (_, res) => res.json({ enabled: mail.enabled(), from: process.env.MAIL_FROM || '' }));
app.post('/api/admin/mail/test', auth, adm, limit(5, 600000), async (req, res) => {
  const r = await mail.send({ to: req.user.email, subject: 'בדיקת מייל מ-GiveIL ✓', html: mail.layout('זה עובד 🎉', '<p>אם קיבלת את המייל הזה – מיילי התודה לתורמים ואיפוס הסיסמה פועלים.</p>'), text: 'זה עובד – מיילים מ-GiveIL פועלים.' }).catch(e => ({ ok: false, error: e.message }));
  ev(req, 'mail.test', { level: r.ok ? 'info' : 'error', msg: (r.ok ? 'נשלח ל-' : 'נכשל: ') + (r.ok ? req.user.email : (r.error || JSON.stringify(r).slice(0, 200))) });
  res.json({ ok: !!r.ok, to: req.user.email, error: r.ok ? '' : (r.error || r.body || 'שליחה נכשלה') });
});
app.patch('/api/admin/users/:id', auth, adm, (req, res) => {
  if (req.body?.email_verified !== undefined) db.prepare('UPDATE users SET email_verified=? WHERE id=?').run(req.body.email_verified ? 1 : 0, req.params.id); const b = req.body || {}; db.prepare("UPDATE users SET role=COALESCE(?,role), org_verified=COALESCE(?,org_verified), org_status=CASE WHEN ? IS NULL THEN org_status ELSE 'אומת ידנית' END, org_name=COALESCE(?,org_name) WHERE id=?").run(b.role || null, b.org_verified ?? null, b.org_verified ?? null, b.org_name || null, req.params.id); if (b.acct !== undefined) { db.prepare('UPDATE users SET acct=? WHERE id=?').run(b.acct === 'agency' ? 'agency' : null, req.params.id); ev(req, 'admin.user_acct', { meta: { target: +req.params.id, acct: b.acct === 'agency' ? 'agency' : 'org' } }); } res.json({ ok: true }); });
// ---- an existing nonprofit account turned into a coordinator's: the row with everything in it (campaigns, donors, contract,
// payments, payment links, team) stays as his first nonprofit, and the person moves to a new row of his own with the same
// login. Old sessions end, so he signs in again with the same mail and password and lands in his own space.
app.post('/api/admin/users/:id/coordinator', auth, adm, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id); if (!u || u.parent_id || u.manager_id || u.role === 'admin') return bad(res, 'not found', 404);
  // an agency account that also carries a nonprofit of its own (number, name, verified) is split the same way; one without is already right
  const ownNo = String(u.org_number || '').replace(/\D/g, '').length >= 8;
  if (u.acct === 'agency' && !ownNo) return res.json({ ok: true, already: true, coordinator: u.id });
  const hasOrg = ownNo || !!db.prepare('SELECT 1 FROM campaigns WHERE user_id=?').get(u.id);
  if (!hasOrg) { db.prepare("UPDATE users SET acct='agency' WHERE id=?").run(u.id); ev(req, 'admin.coordinator', { msg: u.email + ' · רכז גיוס', meta: { target: u.id } }); return res.json({ ok: true, coordinator: u.id, org: null }); }
  let nid; db.transaction(() => {
    db.prepare("UPDATE users SET email=NULL, pass=NULL, tv=COALESCE(tv,0)+1, acct='org', name=COALESCE(NULLIF(org_name,''),NULLIF(org,''),name) WHERE id=?").run(u.id);
    nid = db.prepare("INSERT INTO users(email,pass,name,phone,role,acct,avatar,role_title,marketing,email_verified,consent_at,created,tv,last_seen,last_ip) VALUES(?,?,?,?,'user','agency',?,?,?,?,?,?,0,?,?)")
      .run(u.email, u.pass, u.name, u.phone || '', u.avatar || '', u.role_title || '', u.marketing || 0, u.email_verified || 0, u.consent_at || '', u.created, u.last_seen || null, u.last_ip || '').lastInsertRowid;
    db.prepare('UPDATE users SET manager_id=? WHERE id=?').run(nid, u.id);
  })();
  ev(req, 'admin.coordinator', { msg: `${u.email} · רכז גיוס; ${u.org_name || u.org || ''} עברה לרשימת העמותות שלו`, meta: { target: nid, org: u.id } });
  res.json({ ok: true, coordinator: nid, org: u.id });
});
// ---- a new account opened by the site admin: a nonprofit, a campaign manager (each campaign for another nonprofit) or a private initiative ----
app.post('/api/admin/users', auth, adm, limit(30, 600000), async (req, res) => {
  const b = req.body || {}, S = (v, n) => String(v || '').trim().slice(0, n);
  const addr = S(b.email, 160).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr)) return bad(res, 'כתובת המייל לא תקינה');
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(addr)) return bad(res, 'כתובת המייל כבר רשומה. אפשר למצוא את החשבון ברשימה.');
  if (S(b.name, 60).length < 2) return bad(res, 'נא להזין שם');
  const acct = ['org', 'agency', 'none'].includes(b.acct) ? b.acct : 'org';
  const num = acct === 'org' ? S(b.org_number, 12).replace(/\D/g, '') : '';
  if (num && num.length < 8) return bad(res, 'מספר העמותה לא תקין');
  const pw = 'Gv' + crypto.randomBytes(4).toString('hex') + '!';
  const r = db.prepare("INSERT INTO users(email,pass,name,phone,org,role,org_number,acct) VALUES(?,?,?,?,?,'user',?,?)").run(addr, hashPw(pw), S(b.name, 60), S(b.phone, 20), acct === 'none' ? '' : S(b.org, 80), num, acct === 'agency' ? 'agency' : null);
  const uid = r.lastInsertRowid;
  ev(req, 'admin.user_create', { msg: addr + (acct === 'agency' ? ' · סוכנות גיוס' : acct === 'none' ? ' · יוזמה פרטית' : ''), meta: { target: uid, acct } });
  if (num) lookupOrg(num).then(o => {
    if (!o) return db.prepare("UPDATE users SET org_verified=2, org_status='לא נמצא ברשם העמותות' WHERE id=?").run(uid);
    const active = /פעיל|רשומ/.test(o.status) && !/מחוק|פירוק|בוטל/.test(o.status);
    db.prepare("UPDATE users SET org_name=?, org_verified=?, org_status=?, org_data=?, org=COALESCE(NULLIF(org,''),?) WHERE id=?").run(o.name, active ? 1 : 2, o.status, JSON.stringify(o).slice(0, 6000), o.name, uid);
  }).catch(() => db.prepare("UPDATE users SET org_verified=2, org_status='ממתין לאימות ידני' WHERE id=? AND org_verified!=1").run(uid));
  // an invitation to choose a password, valid for a week; choosing it also confirms the address
  let invited = false;
  if (b.invite && mail.enabled()) {
    const token = crypto.randomBytes(24).toString('hex'); db.prepare('INSERT INTO resets(token,user_id,exp) VALUES(?,?,?)').run(token, uid, Date.now() + 7 * 864e5);
    const url = `${base(req)}/app#reset=${token}`;
    const what = acct === 'agency' ? 'כסוכנות גיוס לעמותות' : 'לגיוס תרומות';
    const m = await mail.send({ to: addr, subject: 'נפתח לכם חשבון ב-GiveIL', html: mail.layout('נפתח לכם חשבון ב-GiveIL', `<p>שלום ${mail.esc(S(b.name, 60))},</p><p>פתחנו לכם חשבון ב-GiveIL ${what}. כדי להיכנס, בחרו סיסמה (הקישור תקף לשבוע):</p><p><a href="${url}" style="background:#1c1917;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;display:inline-block;font-weight:600">בחירת סיסמה וכניסה</a></p>`) }).catch(() => ({ ok: false }));
    invited = !!(m && m.ok !== false);
  }
  res.json({ ok: true, id: uid, password: pw, invited });
});

// what disappears with this nonprofit - shown before anything is touched
const wipePlan = id => {
  const cids = db.prepare('SELECT id FROM campaigns WHERE user_id=?').all(id).map(c => c.id);
  const q = cids.length ? `(${cids.map(() => '?').join(',')})` : '(NULL)';
  const d = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(CASE WHEN status='paid' AND test=0 THEN ROUND(amount*COALESCE(fx,1)) END),0) s, COALESCE(SUM(CASE WHEN status='paid' AND test=0 THEN 1 END),0) paid FROM donations WHERE campaign_id IN ${q}`).get(...cids);
  return {
    cids, campaigns: cids.length, live: db.prepare(`SELECT COUNT(*) n FROM campaigns WHERE user_id=? AND status='live'`).get(id).n,
    donations: d.n, paid: d.paid, raised: d.s,
    contracts: db.prepare('SELECT COUNT(*) n FROM contracts WHERE user_id=?').get(id).n,
    payments: db.prepare('SELECT COUNT(*) n FROM payments WHERE user_id=?').get(id).n,
    events: db.prepare('SELECT COUNT(*) n FROM events WHERE user_id=?').get(id).n,
  };
};
app.get('/api/admin/users/:id/wipe', auth, adm, (req, res) => { const u = db.prepare('SELECT id,email,org_name,org,name,role FROM users WHERE id=?').get(req.params.id); if (!u) return bad(res, 'not found', 404); const p = wipePlan(u.id); delete p.cids; res.json({ user: u, plan: p, self: +req.params.id === req.user.id }); });
app.delete('/api/admin/users/:id', auth, adm, (req, res) => {
  const id = +req.params.id; if (id === req.user.id) return bad(res, 'אי אפשר למחוק את המשתמש שלכם');
  const u = db.prepare('SELECT id,email,name,org,org_name,role FROM users WHERE id=?').get(id); if (!u) return bad(res, 'not found', 404);
  if (u.role === 'admin') return bad(res, 'אי אפשר למחוק מנהל פלטפורמה. הורידו קודם את ההרשאה.');
  const name = String((u.org_name || u.org || u.name || u.email) || '').trim();
  if (String(req.body?.confirm || '').trim() !== name) return bad(res, 'כדי למחוק יש להקליד את שם העמותה בדיוק: ' + name);
  const p = wipePlan(id);
  if (p.paid && !req.body?.force) return bad(res, `לעמותה הזו יש ${p.paid} תרומות שנגבו (₪${p.raised}). מחיקה תמחק גם אותן ואת כל התיעוד שלהן.`, 409);
  db.transaction(() => {
    const q = p.cids.length ? `(${p.cids.map(() => '?').join(',')})` : '(NULL)';
    if (p.cids.length) db.prepare(`DELETE FROM likes WHERE donation_id IN (SELECT id FROM donations WHERE campaign_id IN ${q})`).run(...p.cids);
    db.prepare('DELETE FROM contracts WHERE user_id=?').run(id);
    db.prepare('DELETE FROM payments WHERE user_id=?').run(id);
    db.prepare('DELETE FROM messages WHERE user_id=?').run(id);
    db.prepare('DELETE FROM resets WHERE user_id=?').run(id);
    db.prepare('UPDATE visitors SET uid=NULL WHERE uid=?').run(id);
    if (p.cids.length) db.prepare(`DELETE FROM events WHERE campaign_id IN ${q}`).run(...p.cids);
    db.prepare('DELETE FROM events WHERE user_id=?').run(id);
    db.prepare('DELETE FROM users WHERE id=?').run(id); // campaigns, donations, levels, teams, matchers, updates and events cascade
  })();
  ev(req, 'admin.user_deleted', { level: 'warn', msg: name + ' נמחקה לצמיתות', meta: { campaigns: p.campaigns, donations: p.donations, raised: p.raised } });
  console.log('admin wipe', JSON.stringify({ by: req.user.id, campaigns: p.campaigns, donations: p.donations, raised: p.raised }));
  res.json({ ok: true, removed: p });
});
app.post('/api/admin/campaigns/:id/status', auth, adm, (req, res) => { const st = ['draft', 'test', 'live', 'ended'].includes(req.body?.status) ? req.body.status : 'draft'; db.prepare('UPDATE campaigns SET status=? WHERE id=?').run(st, req.params.id); ev(req, 'admin.campaign_status', { cid: +req.params.id, msg: '→ ' + st }); res.json({ ok: true }); });

// ---------- superadmin: live control room ----------
db.exec("CREATE TABLE IF NOT EXISTS pv(day TEXT, k TEXT, n INTEGER DEFAULT 0, PRIMARY KEY(day,k))");
const PV = db.prepare("INSERT INTO pv(day,k,n) VALUES(date('now'),?,1) ON CONFLICT(day,k) DO UPDATE SET n=n+1");
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|curl|wget|python|headless|lighthouse/i;
const pageView = (req, k) => { if (!BOT.test(req.get('user-agent') || '')) try { PV.run(k); } catch { } };
const BOOT = Date.now();
// fonts are served from our own address (see lib/fonts.js): nothing on a page depends on an outside server that a content filter may block
// the same for a stock photo a page shows: it is fetched once and served as /ximg/u/... (ownImg rewrites the address)
function ownImg(s) { return String(s || '').split('https://images.unsplash.com/').join('/ximg/u/'); }
{ const F = require('./lib/fonts')(app, DATA_DIR); setTimeout(() => F.warm(['family=Heebo:wght@400;500;600;700;800;900&display=swap', 'family=Rubik:wght@500;600;700;800;900&text=0123456789%2C.%E2%82%AA%24%E2%82%AC%C2%A3%25%2B-&display=swap']), 5000).unref(); }
const BK_DIR = path.join(DATA_DIR, 'backups'); try { fs.mkdirSync(BK_DIR, { recursive: true }); } catch { }
async function backupDb(kind) {
  const f = path.join(BK_DIR, `${kind}-${new Date().toISOString().slice(0, kind === 'daily' ? 10 : 13).replace(/[:T]/g, '-')}.db`);
  if (fs.existsSync(f)) return; const t0 = Date.now();
  try { await db.backup(f); const keep = kind === 'daily' ? 30 : 48; const old = fs.readdirSync(BK_DIR).filter(x => x.startsWith(kind + '-')).sort(); for (const x of old.slice(0, Math.max(0, old.length - keep))) fs.unlinkSync(path.join(BK_DIR, x)); logEvent('backup', { msg: `${kind} · ${Math.round(fs.statSync(f).size / 1024)}KB · ${Date.now() - t0}ms` }); }
  catch (e) { logEvent('backup.error', { level: 'error', msg: String(e.message).slice(0, 200) }); }
}
setTimeout(() => backupDb('hourly'), 60e3).unref(); setInterval(() => { backupDb('hourly'); backupDb('daily'); }, 30 * 60e3).unref();
// The backups above sit on the same disk as the database. This hands the site's manager a fresh, complete copy to keep
// somewhere else (a copy that survives the loss of the disk itself). Managers only; every download is written to the log.
app.get('/api/admin/backup.db', auth, adm, async (req, res) => {
  const f = path.join(BK_DIR, `download-${Date.now()}.db`), rm = () => { try { fs.unlinkSync(f); } catch { } };
  try { await db.backup(f); ev(req, 'backup.download', { level: 'warn', msg: `${Math.round(fs.statSync(f).size / 1024)}KB` });
    res.set('Cache-Control', 'no-store').download(f, `giveil-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.db`, rm); }
  catch (e) { rm(); res.status(500).json({ error: 'הגיבוי נכשל: ' + String(e.message).slice(0, 120) }); }
});
let sizeCache = { at: 0 };
function dirSize(d) { let n = 0, f = 0; try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { const r = dirSize(p); n += r.n; f += r.f; } else { n += fs.statSync(p).size; f++; } } } catch { } return { n, f }; }
function sizes() { if (Date.now() - sizeCache.at < 10 * 60e3) return sizeCache; const fsz = f => { try { return fs.statSync(f).size; } catch { return 0; } }; const db0 = path.join(DATA_DIR, 'givex.db'); sizeCache = { at: Date.now(), db: fsz(db0) + fsz(db0 + '-wal'), uploads: dirSize(path.join(DATA_DIR, 'uploads')), priv: dirSize(privDir) }; return sizeCache; }
const evRows = (where, params, lim) => db.prepare(`SELECT e.*, u.email, u.name uname, c.title ctitle, c.slug cslug FROM events e LEFT JOIN users u ON u.id=e.user_id LEFT JOIN campaigns c ON c.id=e.campaign_id ${where} ORDER BY e.id DESC LIMIT ?`).all(...params, lim).map(r => ({ ...r, meta: J(r.meta) }));
app.get('/api/admin/live', auth, adm, (req, res) => {
  const q1 = (sql, ...p) => db.prepare(sql).get(...p);
  const m = process.memoryUsage(); const z = sizes();
  const viewers = []; for (const [cid, set] of subs) if (set.size) { const c = db.prepare('SELECT id,title,slug,status FROM campaigns WHERE id=?').get(cid); if (c) viewers.push({ ...c, n: set.size }); }
  viewers.sort((a, b) => b.n - a.n);
  const dayCount = (type, mod = "'-0 day'") => q1(`SELECT COUNT(*) n FROM events WHERE type=? AND at>=datetime('now','start of day')`, type).n;
  res.json({
    now: new Date().toISOString(),
    health: { uptime: Math.round((Date.now() - BOOT) / 1000), rss: m.rss, heap: m.heapUsed, node: process.version, db: z.db, uploads: z.uploads, priv: z.priv, commit: (process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7), backups: (() => { try { const l = fs.readdirSync(BK_DIR).sort(); return { n: l.length, last: l.filter(x => x.startsWith('hourly')).pop() || '' }; } catch { return { n: 0, last: '' }; } })(), mail: mail.enabled(), sse: [...subs.values()].reduce((a, s) => a + s.size, 0) },
    today: {
      signups: dayCount('user.signup'), logins: dayCount('auth.login'), failed: dayCount('auth.fail'), created: dayCount('campaign.create'),
      donations: q1("SELECT COUNT(*) n, COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) s FROM donations WHERE status='paid' AND test=0 AND paid_at>=datetime('now','start of day')"),
      pending: q1("SELECT COUNT(*) n FROM donations WHERE status='pending' AND test=0 AND created>=datetime('now','start of day')").n,
      recovered: q1("SELECT COUNT(*) n, COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) s FROM donations WHERE status='paid' AND test=0 AND resumed_from IS NOT NULL AND paid_at>=datetime('now','start of day')"),
      failedPay: q1("SELECT COUNT(*) n FROM donations WHERE status='failed' AND test=0 AND created>=datetime('now','start of day')").n,
      views: db.prepare("SELECT k, n FROM pv WHERE day=date('now') ORDER BY n DESC").all(),
      errors: q1("SELECT COUNT(*) n FROM events WHERE level='error' AND at>=datetime('now','-1 day')").n,
      warns: q1("SELECT COUNT(*) n FROM events WHERE level='warn' AND at>=datetime('now','-1 day')").n
    },
    ads: (() => { const since = '2026-11-21'; const pv = k => q1("SELECT COALESCE(SUM(n),0) n FROM pv WHERE k=? AND day>=?", k, since).n; const users = db.prepare("SELECT user_id FROM events WHERE type='user.signup' AND json_extract(meta,'$.src')='ads' AND at>=?").all(since).map(r => r.user_id).filter(Boolean); const inList = users.length ? users.join(',') : '0'; return { since, visits: pv('ads:visit'), signups: pv('ads:signup'), campaigns: q1(`SELECT COUNT(*) n FROM campaigns WHERE user_id IN (${inList})`).n, live: q1(`SELECT COUNT(*) n FROM campaigns WHERE status IN ('live','ended') AND user_id IN (${inList})`).n, list: db.prepare(`SELECT u.email, COALESCE(u.org_name,u.org) org, u.created FROM users u WHERE u.id IN (${inList}) ORDER BY u.id DESC LIMIT 20`).all() }; })(),
    views7: db.prepare("SELECT day, SUM(n) n FROM pv WHERE day>=date('now','-13 day') AND k NOT LIKE 'src:%' AND k NOT LIKE 'ads:%' GROUP BY day ORDER BY day").all(),
    sources: db.prepare("SELECT substr(k,5) src, SUM(n) n, SUM(CASE WHEN day=date('now') THEN n ELSE 0 END) today FROM pv WHERE k LIKE 'src:%' AND k!='src:internal' AND day>=date('now','-13 day') GROUP BY k ORDER BY n DESC LIMIT 15").all(),
    homeToday: (db.prepare("SELECT COALESCE(SUM(n),0) n FROM pv WHERE k='home' AND day=date('now')").get() || {}).n,
    online: db.prepare("SELECT id,email,name,org_name,org,role,last_seen,last_ip FROM users WHERE last_seen>=datetime('now','-15 minute') ORDER BY last_seen DESC LIMIT 50").all(),
    viewers,
    todo: {
      contracts: q1("SELECT COUNT(*) n FROM contracts WHERE status='pending'").n,
      payments: q1("SELECT COUNT(*) n FROM payments WHERE status='pending'").n,
      providers: db.prepare("SELECT settings FROM campaigns WHERE settings LIKE '%providerReview%'").all().filter(r => { const st = J(r.settings); return st.providerReview?.status === 'pending'; }).length,
      orgs: q1("SELECT COUNT(*) n FROM users WHERE org_verified=2").n,
      leads: q1("SELECT COUNT(*) n FROM leads WHERE done=0 AND handled=0 AND (phone!='' OR email!='') AND upd < datetime('now','-10 minute')").n,
      mails: q1("SELECT COUNT(*) n FROM users WHERE email_verified=0 AND role!='admin' AND created>=datetime('now','-14 day')").n,
      liveUnpaid: q1("SELECT COUNT(*) n FROM campaigns c JOIN users u ON u.id=c.user_id WHERE c.status='live' AND c.paid=0 AND (u.plan_until='' OR u.plan_until<date('now'))").n,
      endingSoon: db.prepare("SELECT id,title,slug,end_at FROM campaigns WHERE status='live' AND end_at!='' AND end_at<=strftime('%Y-%m-%dT%H:%M','now','+2 day') ORDER BY end_at LIMIT 10").all()
    },
    alerts: evRows("WHERE e.level IN ('error','warn')", [], 12),
    feed: evRows("WHERE e.type NOT IN ('donation.test')", [], 40),
    board: {
      camps: db.prepare("SELECT c.id,c.slug,c.title,c.goal,c.paid,c.end_at,c.settings,u.plan_until,u.org_name,u.org,u.email,u.id uid,(SELECT COUNT(*) FROM donations d WHERE d.campaign_id=c.id AND d.status='paid' AND d.test=0) n,(SELECT COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) FROM donations d WHERE d.campaign_id=c.id AND d.status='paid' AND d.test=0) raised,(SELECT COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) FROM donations d WHERE d.campaign_id=c.id AND d.status='paid' AND d.test=0 AND d.paid_at>=datetime('now','start of day')) sToday,(SELECT COUNT(*) FROM donations d WHERE d.campaign_id=c.id AND d.status='paid' AND d.test=0 AND d.paid_at>=datetime('now','start of day')) nToday,(SELECT COUNT(*) FROM donations d WHERE d.campaign_id=c.id AND d.status='pending' AND d.test=0 AND d.created<datetime('now','-30 minute') AND d.created>=datetime('now','-7 day') AND NOT EXISTS (SELECT 1 FROM donations p WHERE p.campaign_id=d.campaign_id AND p.status='paid' AND p.test=d.test AND p.id>d.id AND (p.resumed_from=d.id OR (COALESCE(d.phone,'')<>'' AND REPLACE(REPLACE(COALESCE(p.phone,''),'-',''),' ','')=REPLACE(REPLACE(d.phone,'-',''),' ','')) OR (COALESCE(d.email,'')<>'' AND LOWER(COALESCE(p.email,''))=LOWER(d.email))))) stuck,(SELECT MAX(paid_at) FROM donations d WHERE d.campaign_id=c.id AND d.status='paid' AND d.test=0) last FROM campaigns c JOIN users u ON u.id=c.user_id WHERE c.status='live' ORDER BY sToday DESC, raised DESC").all().map(c => { const st = J(c.settings); return { ...c, settings: undefined, paused: !!st.adminPaused, provider: st.provider?.type || '', providerOk: !!st.providerOk, providerWait: st.providerReview?.status === 'pending', unpaid: !c.paid && !(c.plan_until && c.plan_until >= new Date().toISOString().slice(0, 10)), viewers: (subs.get(c.id) || { size: 0 }).size }; }),
      stuck: q1(`SELECT COUNT(*) n, COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) s FROM donations d WHERE status='pending' AND test=0 AND created<datetime('now','-30 minute') AND created>=datetime('now','-7 day') AND NOT ${DONE_LATER}`),
      payFail: q1("SELECT COUNT(*) n FROM events WHERE type='payment.error' AND at>=datetime('now','-1 day')").n,
      pays: db.prepare("SELECT p.id,p.kind,p.amount,p.ref,p.created,p.user_id,u.org_name,u.org,u.email,c.title FROM payments p LEFT JOIN users u ON u.id=p.user_id LEFT JOIN campaigns c ON c.id=p.campaign_id WHERE p.status='pending' ORDER BY p.id DESC LIMIT 12").all()
    }
  });
});
app.get('/api/admin/events', auth, adm, (req, res) => {
  const w = [], p = []; const Q = req.query;
  if (Q.type) { const t = String(Q.type); if (t.endsWith('.')) { w.push('e.type LIKE ?'); p.push(t + '%'); } else { w.push('e.type=?'); p.push(t); } }
  if (['info', 'warn', 'error'].includes(Q.level)) { w.push('e.level=?'); p.push(Q.level); }
  if (+Q.uid) { w.push('e.user_id=?'); p.push(+Q.uid); }
  if (+Q.cid) { w.push('e.campaign_id=?'); p.push(+Q.cid); }
  if (+Q.before) { w.push('e.id<?'); p.push(+Q.before); }
  if (Q.q) { const s = '%' + String(Q.q).slice(0, 60) + '%'; w.push('(e.msg LIKE ? OR e.ip LIKE ? OR u.email LIKE ? OR c.title LIKE ?)'); p.push(s, s, s, s); }
  if (Q.hideTest !== '0') w.push("e.type!='donation.test'");
  res.json(evRows(w.length ? 'WHERE ' + w.join(' AND ') : '', p, Math.min(500, +Q.limit || 100)));
});
app.get('/api/admin/search', auth, adm, (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 60); if (q.length < 2) return res.json({ users: [], campaigns: [], donations: [] });
  const s = '%' + q + '%', dg = q.replace(/\D/g, ''), ds = dg.length >= 4 ? '%' + dg + '%' : '@@none@@';
  res.json({
    users: db.prepare("SELECT id,email,name,phone,org,org_name,org_number,org_verified,blocked,last_seen,role FROM users WHERE email LIKE ? OR name LIKE ? OR org LIKE ? OR org_name LIKE ? OR phone LIKE ? OR org_number LIKE ? OR id=? ORDER BY id DESC LIMIT 15").all(s, s, s, s, ds, ds, +q || -1),
    campaigns: db.prepare("SELECT c.id,c.title,c.slug,c.status,c.settings,u.org_name,u.email FROM campaigns c LEFT JOIN users u ON u.id=c.user_id WHERE c.title LIKE ? OR c.slug LIKE ? OR c.id=? ORDER BY c.id DESC LIMIT 15").all(s, s, +q || -1).map(c => ({ ...c, paused: !!J(c.settings).adminPaused, settings: undefined })),
    donations: db.prepare("SELECT d.id,d.campaign_id,d.name,d.amount,d.status,d.test,d.phone,d.email,d.ref,d.created,d.paid_at,d.monthly,d.installments,c.title FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE d.name LIKE ? OR d.email LIKE ? OR d.ref LIKE ? OR d.phone LIKE ? OR d.id_number LIKE ? OR d.id=? ORDER BY d.id DESC LIMIT 25").all(s, s, s, ds, ds, +q || -1)
  });
});
app.get('/api/admin/donations', auth, adm, (req, res) => {
  const w = ['d.test=?'], p = [req.query.test === '1' ? 1 : 0]; const Q = req.query;
  if (['paid', 'pending', 'failed'].includes(Q.status)) { w.push('d.status=?'); p.push(Q.status); }
  if (+Q.cid) { w.push('d.campaign_id=?'); p.push(+Q.cid); }
  if (+Q.before) { w.push('d.id<?'); p.push(+Q.before); }
  res.json(db.prepare(`SELECT d.id,d.campaign_id,d.name,d.amount,d.status,d.test,d.phone,d.email,d.ref,d.provider,d.created,d.paid_at,d.monthly,d.installments,d.anonymous,d.meta,c.title,c.slug FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE ${w.join(' AND ')} ORDER BY d.id DESC LIMIT ?`).all(...p, Math.min(300, +Q.limit || 100)).map(d => ({ ...d, error: J(d.meta).error || '', meta: undefined })));
});
app.get('/api/admin/users/:id', auth, adm, (req, res) => {
  const u = db.prepare('SELECT id,email,name,phone,org,org_name,org_number,acct,org_verified,org_status,role,role_title,address,city,website,created,email_verified,plan_until,blocked,block_note,last_seen,last_ip,logins,price_campaign,price_monthly,manager_id FROM users WHERE id=?').get(req.params.id); if (!u) return bad(res, 'not found', 404);
  // a coordinator and the nonprofits he runs, both ways
  const manager = u.manager_id ? db.prepare('SELECT id,name,phone,email FROM users WHERE id=?').get(u.manager_id) : null;
  const managed = db.prepare("SELECT u.id,u.org_name,u.org,u.org_number,u.org_verified,(SELECT COUNT(*) FROM campaigns c WHERE c.user_id=u.id) campaigns,(SELECT COUNT(*) FROM campaigns c WHERE c.user_id=u.id AND c.status='live') live,(SELECT COALESCE(SUM(ROUND(d.amount*COALESCE(d.fx,1))),0) FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE c.user_id=u.id AND d.status='paid' AND d.test=0) raised FROM users u WHERE u.manager_id=? ORDER BY u.id").all(u.id);
  res.json({ user: u, manager, managed, base: pricing(), team: db.prepare('SELECT id,name,phone,role_title,last_seen,' + 'em' + 'ail FROM users WHERE parent_id=? ORDER BY id').all(u.id), campaigns: db.prepare("SELECT c.id,c.title,c.slug,c.status,c.paid,c.goal,c.currency,c.settings,(SELECT COUNT(*) FROM donations d WHERE d.campaign_id=c.id AND d.status='paid' AND d.test=0) n,(SELECT COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) FROM donations d WHERE d.campaign_id=c.id AND d.status='paid' AND d.test=0) raised FROM campaigns c WHERE c.user_id=? ORDER BY c.id DESC").all(u.id).map(c => ({ ...c, big: isBig(c), quote: bigQuote(c) ? bigQuote(c).price : null, asked: !!J(c.settings).quoteAsked, settings: undefined })), payments: db.prepare('SELECT id,kind,amount,status,created FROM payments WHERE user_id=? ORDER BY id DESC LIMIT 20').all(u.id), contracts: db.prepare('SELECT id,status,created,method FROM contracts WHERE user_id=? ORDER BY id DESC LIMIT 5').all(u.id), events: evRows('WHERE e.user_id=?', [u.id], 60) });
});
app.post('/api/admin/users/:id/block', auth, adm, (req, res) => {
  const id = +req.params.id; if (id === req.user.id) return bad(res, 'אי אפשר להשעות את עצמכם');
  const on = !!req.body?.blocked; const note = String(req.body?.note || '').slice(0, 300);
  db.prepare('UPDATE users SET blocked=?, block_note=?, tv=COALESCE(tv,0)+1 WHERE id=?').run(on ? 1 : 0, note, id); // tv bump signs them out everywhere
  ev(req, on ? 'admin.block' : 'admin.unblock', { level: on ? 'warn' : 'info', msg: note, meta: { target: id } }); res.json({ ok: true });
});
app.post('/api/admin/campaigns/:id/channels', auth, adm, (req, res) => {
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(req.params.id); if (!c) return bad(res, 'not found', 404);
  const st = J(c.settings); const b = req.body || {}; st.msg = { email: b.email !== false, wa: !!b.wa, sms: !!b.sms }; db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify(st), c.id);
  ev(req, 'admin.channels', { cid: c.id, msg: `${c.title}: ${['email', 'wa', 'sms'].filter(k => st.msg[k]).join(', ') || 'הכול סגור'}` }); res.json({ ok: true, msg: st.msg });
});
app.post('/api/admin/campaigns/:id/pause', auth, adm, (req, res) => {
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(req.params.id); if (!c) return bad(res, 'not found', 404);
  const st = J(c.settings); st.adminPaused = !!req.body?.paused; db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify(st), c.id);
  emit(c.id, 'refresh', { stats: stats(c, isTest(c)), teams: teamStats(c, isTest(c)) });
  ev(req, st.adminPaused ? 'admin.pause' : 'admin.resume', { level: 'warn', cid: c.id, msg: c.title }); res.json({ ok: true, paused: st.adminPaused });
});
app.post('/api/admin/users/:id/impersonate', auth, adm, (req, res) => {
  if (req.user.imp) return bad(res, 'כבר במצב צפייה כמשתמש');
  const u = db.prepare('SELECT id,email,role,blocked,manager_id,org_name,org FROM users WHERE id=?').get(req.params.id); if (!u) return bad(res, 'not found', 404); if (u.role === 'admin') return bad(res, 'לא נכנסים כמנהל אחר');
  // a nonprofit run by a coordinator: in as the coordinator, already inside that nonprofit
  const m = u.manager_id ? db.prepare('SELECT id,email FROM users WHERE id=?').get(u.manager_id) : null;
  ev(req, 'admin.impersonate', { level: 'warn', msg: m ? `${m.email} · בתוך ${u.org_name || u.org || ''}` : u.email, meta: { target: m ? m.id : u.id } });
  res.cookie('sid_adm', req.cookies.sid, { httpOnly: true, sameSite: 'lax', maxAge: 4 * 36e5, secure: !!process.env.RAILWAY_ENVIRONMENT });
  setSid(res, m ? m.id : u.id, { imp: req.user.id, exp: Date.now() + 4 * 36e5, ...(m ? { ws: u.id } : {}) }); res.json({ ok: true });
});
app.post('/api/impersonate/stop', (req, res) => {
  const a = verify(req.cookies.sid_adm); const me = verify(req.cookies.sid);
  if (!a || !me?.imp || a.uid !== me.imp) return bad(res, 'no');
  res.cookie('sid', req.cookies.sid_adm, { httpOnly: true, sameSite: 'lax', maxAge: 90 * 864e5, secure: !!process.env.RAILWAY_ENVIRONMENT }); res.clearCookie('sid_adm'); res.json({ ok: true });
});
// ---------- public campaign API ----------
const getC = slug => db.prepare('SELECT * FROM campaigns WHERE slug=?').get(slug);
// short-lived cache of the public campaign payload: absorbs traffic spikes (thousands of page loads at once);
// dropped immediately when a donation lands (see emit) so totals stay live
const pubCache = new Map();
app.get('/api/c/:slug', (req, res, next) => {
  const key = req.params.slug + '|' + (req.query.team || ''); const hit = pubCache.get(key);
  if (hit && Date.now() - hit.t < 3000) { res.setHeader('Content-Type', 'application/json; charset=utf-8'); return res.send(hit.body); }
  const json = res.json.bind(res);
  res.json = obj => { if (res.statusCode === 200 && obj && obj.campaign) { const body = ownImg(JSON.stringify(obj)); if (pubCache.size > 500) pubCache.clear(); pubCache.set(key, { t: Date.now(), body, cid: obj.campaign.id }); res.setHeader('Content-Type', 'application/json; charset=utf-8'); return res.send(body); } return json(obj); };
  next();
});
// who is raising the money: the registered name and number of the nonprofit, shown on every campaign page
// the registry writes the Hebrew abbreviation mark as "~" (ע~ר, בע~מ); people read it as "
const heMark = s => String(s || '').replace(/([\u05d0-\u05ea])~(?=[\u05d0-\u05ea])/g, '$1"');
const orgOf = c => {
  const u = db.prepare('SELECT org,org_name,org_number FROM users WHERE id=?').get(c.user_id) || {};
  const name = heMark(String(u.org_name || u.org || '').trim()), number = String(u.org_number || '').trim().slice(0, 20);
  return name || number ? { name, number, profile: opSlugOf(c.user_id) } : null;
};
// the owner and we can still open a campaign that was taken off the air; nobody else can
const offAir = (req, c) => { if (!J(c.settings).offAir) return false; const u = user(req); return !(u && (u.role === 'admin' || u.oid === c.user_id)); };
app.get('/api/c/:slug', (req, res) => {
  const c = getC(req.params.slug); if (!c) return bad(res, 'not found', 404);
  if (offAir(req, c)) return bad(res, 'not found', 404);
  const test = isTest(c); const s = J(c.settings); const paused = !!s.adminPaused; for (const k of ADMIN_KEYS) delete s[k];
  const t = req.query.team ? db.prepare('SELECT id,slug,name,goal,photo,descr,group_id FROM teams WHERE campaign_id=? AND slug=?').get(c.id, req.query.team) : null;
  const ts = teamStats(c, test);
  res.json({
    campaign: { closed: (!isTest(c) && (PV_(c.provider).type || 'test') === 'test') || paused || (isEnded(c) && !openAfterEnd(c)) ||(!!J(c.settings).standing && !!campLimit(c)), paused, ended: isEnded(c), openAfter: openAfterEnd(c), payMethods: payMethods(c), updates: db.prepare('SELECT id,title,body,image,created FROM updates WHERE campaign_id=? ORDER BY id DESC LIMIT 20').all(c.id), id: c.id, slug: c.slug, title: c.title, subtitle: c.subtitle, story: c.story, goal: c.goal, bonus_goal: c.bonus_goal, currency: c.currency, curs: payCurs(c).map(k => ({ code: k, sym: CSYM(k), rate: fxRate(k, c.currency || 'ILS') })), multiplier: c.multiplier, start_at: c.start_at, end_at: c.end_at, status: c.status, cover: c.cover, logo: c.logo, video: c.video, color: c.color, lang: c.lang, settings: s, test, providerType: PV_(c.provider).type || 'test', noMonthly: monthlyOff(c), noInst: instOff(c), org: orgOf(c) },
    levels: db.prepare('SELECT id,name,amount,descr,stock,icon,monthly,months,kind,(SELECT COALESCE(SUM(COALESCE(qty,1)),0) FROM donations WHERE level_id=levels.id AND status=\'paid\' AND test=?) used FROM levels WHERE campaign_id=? ORDER BY pos,id').all(test ? 1 : 0, c.id).filter(l => !(l.monthly && monthlyOff(c))),
    torah: (() => { const t = TORAH(c); if (!t.on) return null; const by = {}; for (const r of db.prepare("SELECT l.kind k, COALESCE(SUM(COALESCE(d.qty,1)),0) n FROM donations d JOIN levels l ON l.id=d.level_id WHERE d.campaign_id=? AND d.status='paid' AND d.test=? GROUP BY l.kind").all(c.id, test ? 1 : 0)) if (r.k) by[r.k] = r.n; return { ...t, sold: by, parashot: PARASHA, taken: takenParashot(c, test) }; })(),
    teams: ts, groups: groupStats(c, test, ts), team: t, matchers: db.prepare('SELECT name,logo FROM matchers WHERE campaign_id=? ORDER BY pos,id').all(c.id),
    stats: stats(c, test),
    donations: db.prepare("SELECT * FROM donations WHERE campaign_id=? AND status='paid' AND test=? ORDER BY paid_at DESC, id DESC LIMIT 60").all(c.id, test ? 1 : 0).map(publicDonation)
  });
});
app.get('/api/c/:slug/donations', (req, res) => { const c = getC(req.params.slug); if (!c) return bad(res, 'not found', 404); const off = +req.query.offset || 0; const team = +req.query.team || 0; const q = String(req.query.q || '').slice(0, 60); const p = [c.id, isTest(c) ? 1 : 0]; let w = ''; if (team) { w += ' AND team_id=?'; p.push(team); } if (q) { w += " AND anonymous=0 AND (name LIKE ? OR dedication LIKE ?)"; p.push('%' + q + '%', '%' + q + '%'); } p.push(off); res.json(db.prepare(`SELECT * FROM donations WHERE campaign_id=? AND status='paid' AND test=?${w} ORDER BY ${req.query.sort === 'top' ? 'amount DESC, id DESC' : 'paid_at DESC, id DESC'} LIMIT 60 OFFSET ?`).all(...p).map(publicDonation)); });
// a heart on someone else's gift. No cookie on a campaign page: the browser keeps its own random id in
// localStorage and sends it here, so one viewer counts once and nothing identifying is stored.
app.post('/api/c/:slug/donations/:did/like', limit(300, 60000), (req, res) => {
  const c = getC(req.params.slug); if (!c || offAir(req, c)) return bad(res, 'not found', 404);
  const vid = String(req.body?.vid || ''); if (!/^[a-f0-9]{16,40}$/.test(vid)) return bad(res, 'vid');
  const d = db.prepare("SELECT id,likes FROM donations WHERE id=? AND campaign_id=? AND status='paid'").get(+req.params.did || 0, c.id);
  if (!d) return bad(res, 'not found', 404);
  const off = req.body?.off === true;
  try {
    if (off) { const r = db.prepare('DELETE FROM likes WHERE donation_id=? AND vid=?').run(d.id, vid); if (r.changes) db.prepare('UPDATE donations SET likes=MAX(0,likes-1) WHERE id=?').run(d.id); }
    else { const r = db.prepare('INSERT OR IGNORE INTO likes(donation_id,vid) VALUES(?,?)').run(d.id, vid); if (r.changes) db.prepare('UPDATE donations SET likes=likes+1 WHERE id=?').run(d.id); }
  } catch { return bad(res, 'busy', 503); }
  const likes = db.prepare('SELECT likes FROM donations WHERE id=?').get(d.id).likes;
  emit(c.id, 'like', { id: d.id, likes }); pubCache.clear();
  res.json({ ok: true, likes, on: !off });
});
// which of the donations on the page this browser has already hearted
app.post('/api/c/:slug/likes', limit(120, 60000), (req, res) => {
  const c = getC(req.params.slug); if (!c) return bad(res, 'not found', 404);
  const vid = String(req.body?.vid || ''); if (!/^[a-f0-9]{16,40}$/.test(vid)) return res.json({ mine: [] });
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Boolean).slice(0, 300);
  if (!ids.length) return res.json({ mine: [] });
  res.json({ mine: db.prepare(`SELECT donation_id FROM likes WHERE vid=? AND donation_id IN (${ids.map(() => '?').join(',')})`).all(vid, ...ids).map(r => r.donation_id) });
});
app.get('/api/c/:slug/stream', (req, res) => {
  const c = getC(req.params.slug); if (!c) return res.status(404).end();
  const ipN = sseIp.get(req.ip) || 0; if (ipN >= 1500) return res.status(429).end(); sseIp.set(req.ip, ipN + 1);
  // no-transform stops the edge proxy from compressing (and so buffering) the stream; the 2KB comment pushes past any initial buffer
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' }); res.flushHeaders && res.flushHeaders(); res.write(':' + ' '.repeat(2048) + '\n\n:ok\n\n');
  if (!subs.has(c.id)) subs.set(c.id, new Set()); res.__ip = req.ip; subs.get(c.id).add(res); viewersSoon(c.id);
  const ping = setInterval(() => { try { res.write(':p\n\n'); } catch { } }, 10000); // the edge proxy drops a stream that is quiet for ~15s
  req.on('close', () => { clearInterval(ping); subs.get(c.id)?.delete(res); viewersSoon(c.id); const n = (sseIp.get(req.ip) || 1) - 1; if (n > 0) sseIp.set(req.ip, n); else sseIp.delete(req.ip); });
});
// live "people viewing now" (unique IPs on the campaign stream), throttled
const viewerTimers = new Map();
function viewersSoon(cid) {
  if (viewerTimers.has(cid)) return;
  viewerTimers.set(cid, setTimeout(() => { viewerTimers.delete(cid); const set = subs.get(cid); if (!set) return; const n = new Set([...set].map(r => r.__ip)).size; emit(cid, 'viewers', { n }); }, 3000));
}
// the living book: one stretch of the text at a time, with who dedicated each letter in it and a map of the whole book
app.get('/api/c/:slug/torah/book', limit(300, 60000), (req, res) => {
  const c = getC(req.params.slug); if (!c || offAir(req, c) || !TORAH(c).on || !TORAH(c).book) return bad(res, 'not found', 404);
  const test = isTest(c);
  try { TB.backfill(c, test); } catch (e) { logEvent('torah.place', { level: 'warn', cid: c.id, msg: String(e?.message || e).slice(0, 200) }); }
  res.setHeader('Cache-Control', 'no-store');
  res.json(TB.view(c, test, +req.query.from || 0, +req.query.to || 0));
});
// Before launch the nonprofit's own people (and we) can give a real gift through the payment account they connected,
// to see money arrive before the campaign goes live. Only once the account passed our check that it is the nonprofit's
// own; everyone else keeps getting the test mode until the campaign is live.
const realTry = (req, c) => {
  const u = user(req); if (!u || !(u.role === 'admin' || u.oid === c.user_id)) return false;
  const p = PV_(c.provider), t = p.type || 'test';
  if (t === 'test' || NO_MANUAL.includes(t) || !providers[t]) return false;
  if (t === 'nedarim' && !p.apiPassword) return false;
  return J(c.settings).providerOk === provFp(p);
};
app.get('/api/c/:slug/realtry', (req, res) => { const c = getC(req.params.slug); res.json({ on: !!(c && isTest(c) && !isEnded(c) && realTry(req, c)) }); });
app.post('/api/c/:slug/donate', limit(600, 60000), async (req, res) => {
  const c0 = getC(req.params.slug); if (!c0) return bad(res, 'not found', 404);
  // a real gift before launch is handled exactly as one in a live campaign
  const c = isTest(c0) && realTry(req, c0) ? { ...c0, status: 'live' } : c0;
  if (isEnded(c) && !openAfterEnd(c)) return bad(res, 'הקמפיין הסתיים – תודה לכל מי שתרם!');
  const s = J(c.settings); const b = req.body || {};
  if (s.adminPaused) return bad(res, 'התרומות בקמפיין מושהות זמנית');
  // the donor may pay in another currency the campaign opened: the amount is then in that currency, and the rate is kept with the donation
  const baseCur = c.currency || 'ILS', payCur = b.cur && String(b.cur) !== baseCur ? String(b.cur) : baseCur, fx = payCur === baseCur ? null : (payCurs(c).includes(payCur) ? fxRate(payCur, baseCur) : 0);
  if (payCur !== baseCur && !fx) return bad(res, 'אי אפשר לתרום במטבע הזה בקמפיין – בחרו מטבע אחר');
  if (payCur !== baseCur && (b.level_id || b.parasha || +b.qty > 1)) return bad(res, `תרומה זו נעשית ב${CUR.NAME[baseCur] || baseCur} בלבד`);
  const amount = Math.round(+b.amount || 0), minPay = fx ? Math.max(1, Math.ceil((s.minAmount || 1) / fx)) : (s.minAmount || 1);
  if (amount < minPay) return bad(res, `סכום מינימלי ${CSYM(payCur)}${minPay}`); if (amount * (fx || 1) > 5000000) return bad(res, 'סכום גבוה מדי');
  const name = String(b.name || '').trim().slice(0, 80); if (name.length < 2) return bad(res, 'נא להזין שם');
  const phone = String(b.phone || '').replace(/[^\d+]/g, '').slice(0, 20); const email = String(b.email || '').trim().slice(0, 120);
  // each field is judged on its own, so the donor is told which one is wrong - and a mistyped
  // address is never saved, because the thank-you and the certificate would be sent into nowhere
  const okMail = /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email), digits = phone.replace(/\D/g, '').length, okPhone = digits >= 9 && digits <= 15;
  if (email && !okMail) return bad(res, 'כתובת המייל לא תקינה – בדקו אותה או השאירו ריק');
  if (phone && !okPhone) return bad(res, 'מספר הטלפון לא תקין');
  if (!okPhone && !okMail) return bad(res, 'נא להזין טלפון או אימייל');
  const level = b.level_id ? db.prepare('SELECT * FROM levels WHERE id=? AND campaign_id=?').get(b.level_id, c.id) : null;
  // one gift may buy several letters, so stock counts units and not gifts
  let qty = Math.min(500, Math.max(1, Math.round(+b.qty || 1)));
  // a whole portion is one named portion, and only one buyer can have it
  let parasha = String(b.parasha || '').trim().slice(0, 40);
  if (parasha && !PARASHA.includes(parasha)) return bad(res, 'פרשה לא מוכרת');
  if (level && level.kind === 'portion') {
    qty = 1;
    if (!parasha) return bad(res, 'נא לבחור פרשה');
    if (takenParashot(c, isTest(c)).includes(parasha)) return bad(res, `פרשת ${parasha} כבר נתפסה — נא לבחור פרשה אחרת`);
  }
  // letters bought for a name: one letter for each letter of the name, each written where that letter stands in the book
  const tname = level && level.kind === 'letter' && TORAH(c).book ? [...String(b.tname || '')].filter(ch => /[א-ת]/.test(ch)).slice(0, 40).join('') : '';
  if (tname) qty = [...tname].length;
  if (level && level.stock > 0) {
    // units are counted when paid, and also held for 20 minutes by a gift that is in the middle of being paid, so the
    // last units are never sold twice (the donor's own earlier attempt, which this one resumes, holds nothing)
    const T = isTest(c) ? 1 : 0, own = String(b.resume || '');
    const used = db.prepare("SELECT COALESCE(SUM(COALESCE(qty,1)),0) n FROM donations WHERE level_id=? AND status='paid' AND test=?").get(level.id, T).n;
    const held = db.prepare("SELECT COALESCE(SUM(COALESCE(qty,1)),0) n FROM donations WHERE level_id=? AND status='pending' AND test=? AND created > datetime('now','-20 minutes') AND token!=?").get(level.id, T, own).n;
    const free = level.stock - used;
    if (free <= 0) return bad(res, 'הרמה הזו אזלה');
    if (qty > free - held) return bad(res, free - held <= 0 ? 'היחידות האחרונות שמורות כרגע לתורמים שבאמצע תשלום. נסו שוב בעוד כמה דקות.' : free - held === 1 ? 'נותרה יחידה אחת בלבד ברמה הזו' : `נותרו ${free - held} יחידות בלבד ברמה הזו`);
  }
  if (level && !level.monthly && amount < level.amount) return bad(res, `הסכום ברמה הזו הוא לפחות ₪${level.amount}`);
  const team = b.team_id ? db.prepare('SELECT id FROM teams WHERE id=? AND campaign_id=?').get(b.team_id, c.id) : null;
  const method = ['card', 'bit', 'paybox', 'applepay', 'googlepay', 'paypal', 'transfer'].includes(b.method) ? b.method : 'card';
  // a method the main provider does not offer goes to the extra provider beside it (PayPal)
  const via = !isTest(c) && (payMethods(c).find(m => m.k === method) || {}).via, prov = via ? extraCfg(PV_(c.provider), via) : PV_(c.provider);
  const type = isTest(c) ? 'test' : (prov.type || 'test'); const cfg = prov;
  if (!isTest(c) && type === 'test') return bad(res, 'התרומות בקמפיין זה סגורות');
  const P = providers[type]; if (!P) return bad(res, 'ספק סליקה לא מוגדר');
  if (!isTest(c) && !curOf(P).includes(payCur)) return bad(res, (curOf(P).length === 1 ? `${P.label} גובה בשקלים בלבד` : `${P.label} לא גובה במטבע הזה`) + ' – פנו לעמותה');
  const viaNoMonthly = via && (P.noMonthly || (P.monthlyOk && !P.monthlyOk(cfg)));
  if (viaNoMonthly && (b.monthly || (level && level.monthly))) return bad(res, `ב-${P.label} התרומה היא חד-פעמית. להוראת קבע בחרו כרטיס אשראי`);
  if (via && P.noInstallments && (+b.installments || 1) > 1) return bad(res, `ב-${P.label} התרומה היא בתשלום אחד`);
  // a provider that takes Israeli mobiles only (Grow): a number from abroad is told so before the payment page
  if (P.phoneIL && !/^05\d{8}$/.test(phone.replace(/^\+972/, '0'))) return bad(res, phone.startsWith('+') && !phone.startsWith('+972') ? 'בתשלום כאן צריך מספר נייד ישראלי (05…). מספר מחו"ל לא מתקבל אצל חברת הסליקה של הקמפיין' : 'נא להזין מספר נייד ישראלי (05…)');
  let inst = instOff(c) ? 1 : Math.min(Math.max(1, +b.installments || 1), (s.installments === undefined || s.installments === '' ? 12 : +s.installments) || 1);
  // monthly quick button: the donor pledges amount × months; the processor charges `amount` every month for `months` months
  let finalAmount = amount, isMonthly = !!(b.monthly || (level && level.monthly)) && s.allowMonthly !== false;
  if (level && level.kind && qty > 1 && !level.monthly) finalAmount = Math.max(amount, level.amount * qty);   // three letters at ₪36 are ₪108 (+ the fee, if the donor covers it)
  if (level && level.monthly) { inst = Math.max(1, +level.months || 12); finalAmount = level.amount * inst; isMonthly = true; }
  else if (isMonthly) { inst = Math.min(Math.max(1, +b.months || 12), 120); finalAmount = amount * inst; }
  if (finalAmount > 20000000) return bad(res, 'סכום גבוה מדי');
  if (isMonthly && (via ? viaNoMonthly : monthlyOff(c))) return bad(res, 'הוראת קבע עדיין לא נתמכת בספק הסליקה של הקמפיין – אפשר לתרום חד-פעמי או בתשלומים');
  // Bit, PayBox and the phone wallets take one payment (every provider's documentation says so); standing orders and instalments go by card
  if (method !== 'card' && method !== 'paypal' && (isMonthly || inst > 1)) return bad(res, 'בביט ובארנקים דיגיטליים התרומה היא בתשלום אחד. להוראת קבע או לתשלומים בחרו כרטיס אשראי.');
  const resumed = b.resume ? db.prepare("SELECT id FROM donations WHERE token=? AND campaign_id=? AND (status IN ('pending','failed') OR (status='paid' AND note LIKE ?))").get(String(b.resume), c.id, RECHARGE_LIKE) : null;
  const token = crypto.randomBytes(16).toString('hex');
  if (s.idField === 'required') { const z = String(b.id_number || '').replace(/\D/g, ''); if (z.length < 8 || z.length > 9) return bad(res, 'נא להזין מספר תעודת זהות תקין'); }
  // the link's own parameters: up to 20, plain keys, short values (anything else is dropped, never refused)
  const params = {}; if (b.params && typeof b.params === 'object' && !Array.isArray(b.params)) for (const [k, v] of Object.entries(b.params).slice(0, 20)) { if (/^[A-Za-z0-9_.\-]{1,40}$/.test(k) && (typeof v === 'string' || typeof v === 'number')) params[k] = String(v).slice(0, 200); }
  const r = db.prepare('INSERT INTO donations(campaign_id,team_id,level_id,amount,currency,name,phone,email,id_number,dedication,anonymous,status,test,provider,installments,monthly,token,qty,parasha,ded_kind,params) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(c.id, team ? team.id : null, level ? level.id : null, finalAmount, payCur, name, phone, email, String(b.id_number || '').replace(/\D/g, '').slice(0, 9), String(b.dedication || '').slice(0, 300), b.anonymous && s.allowAnon !== false ? 1 : 0, 'pending', isTest(c) ? 1 : 0, type, inst, isMonthly ? 1 : 0, token, qty, parasha || null, ['לזכות','לעילוי נשמת','לרפואת','לזכר','להצלחת','לרפואה שלמה'].includes(String(b.ded_kind||'').trim()) ? String(b.ded_kind).trim() : null, Object.keys(params).length ? JSON.stringify(params) : null);
  if (resumed) db.prepare('UPDATE donations SET resumed_from=? WHERE id=?').run(resumed.id, r.lastInsertRowid);
  if (fx) db.prepare('UPDATE donations SET fx=? WHERE id=?').run(Math.round(fx * 1e6) / 1e6, r.lastInsertRowid);
  if (tname) db.prepare('UPDATE donations SET tname=? WHERE id=?').run(tname, r.lastInsertRowid);
  if (b.mkt === true && !isTest(c)) { const on = ((s.org || {}).name) || senderOf(c.user_id).name || c.title; db.prepare('UPDATE donations SET mkt=1 WHERE id=?').run(r.lastInsertRowid); consentGrant(c.user_id, { phone, email }, 'donation', req, 'd' + r.lastInsertRowid, CONSENT_TXT(on)); }
  try { queueSse(c.id, 'started', null); } catch { } // the dashboard shows the donation as "in process" right away (at most once per batch)
  const donation = db.prepare('SELECT * FROM donations WHERE id=?').get(r.lastInsertRowid);
  try {
    const out = await P.start({ base: base(req), donation, campaign: c, cfg, method });
    // the donor chose to cover the card fee: the sum is already in the amount, and kept here so the organisation knows
    const fee = Math.round(+b.fee || 0), feeOk = fee > 0 && fee <= Math.ceil(amount * 0.11) + 1;
    if (method !== 'card' || feeOk) db.prepare('UPDATE donations SET meta=? WHERE id=?').run(JSON.stringify({ ...(method !== 'card' ? { method } : {}), ...(feeOk ? { fee } : {}) }), donation.id);
    if (out.ref) db.prepare('UPDATE donations SET ref=? WHERE id=?').run(String(out.ref), donation.id);
    // a standing order whose first month is charged at once: the notices that come back are read with that in mind
    if (out.hkFirst) { const m0 = J(db.prepare('SELECT meta FROM donations WHERE id=?').get(donation.id)?.meta || '{}'); db.prepare('UPDATE donations SET meta=? WHERE id=?').run(JSON.stringify({ ...m0, hkFirst: 1 }), donation.id); }
    res.json({ ...out, donationId: donation.id, token, returnUrl: `${base(req)}/pay/return/${token}` });
  } catch (e) { db.prepare("UPDATE donations SET status='failed', meta=? WHERE id=?").run(JSON.stringify({ error: e.message }), donation.id); logEvent('payment.error', { level: 'error', cid: c.id, ip: req.ip, msg: `${c.title} · ${type}: ${e.message}`.slice(0, 300) }); bad(res, 'שגיאה בחיבור לספק הסליקה: ' + e.message, 502); }
});
app.post('/api/c/:slug/join', limit(40, 600000), (req, res) => {
  const c = getC(req.params.slug); if (!c) return bad(res, 'not found', 404); const s = J(c.settings); if (s.allowJoin === false || isEnded(c)) return bad(res, 'ההצטרפות סגורה');
  const b = req.body || {}; const name = String(b.name || '').trim().slice(0, 80); const phone = String(b.phone || '').replace(/[^\d+]/g, '').slice(0, 20);
  if (name.length < 2) return bad(res, 'נא להזין שם'); if (phone.replace(/\D/g, '').length < 9) return bad(res, 'נא להזין טלפון תקין');
  if (db.prepare('SELECT 1 FROM teams WHERE campaign_id=? AND phone=?').get(c.id, phone)) { const t = db.prepare('SELECT * FROM teams WHERE campaign_id=? AND phone=?').get(c.id, phone); return res.json({ ok: true, slug: t.slug, existed: true, area: `/c/${c.slug}/${t.slug}` }); }
  const nt = newTeam(c, { name, phone, email: String(b.email || '').trim().slice(0, 120), goal: b.goal, descr: String(b.descr || '').slice(0, 300) }); const slug = nt.slug;
  { const gid = groupIdIn(c, b.group_id); if (gid) { db.prepare('UPDATE teams SET group_id=? WHERE id=?').run(gid, nt.id); nt.group_id = gid; } }
  if (b.mkt === true && !isTest(c)) { const on = ((s.org || {}).name) || senderOf(c.user_id).name || c.title; db.prepare('UPDATE teams SET mkt=1 WHERE id=?').run(nt.id); consentGrant(c.user_id, { phone, email: b.email }, 'join', req, 't' + nt.id, CONSENT_TXT(on)); }
  welcomeAmbassador(c, nt).catch(() => { });
  const em = String(b.email || '').trim().toLowerCase(); if (autoOf(c).ambWelcomeMail && mail.enabled() && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) { try { if (optedOut(c.user_id, { email: em })) throw 0; const { subject, html } = renderMail(c, 'ambassador', { name, amount: 0, email: em, link: '/c/' + c.slug + '/' + slug }, base(req), adFooter(c.user_id, { phone, email: em })); mail.send({ to: em, subject, html }).catch(() => { }); } catch { } }
  emit(c.id, 'refresh', { stats: stats(c, isTest(c)), teams: teamStats(c, isTest(c)) }); logEvent('team.join', { cid: c.id, ip: req.ip, msg: `${name} הצטרף/ה כשגריר/ה · ${c.title}` });
  res.json({ ok: true, slug, area: `/c/${c.slug}/${slug}` });
});
app.get('/api/public/campaigns', (_, res) => {
  const rows = db.prepare("SELECT * FROM campaigns WHERE status IN ('live','ended') OR (status='test' AND settings LIKE '%\"demo\":true%') ORDER BY status='live' DESC, id DESC LIMIT 90").all().map(c => ({ c, e: isEnded(c), demo: !!J(c.settings).demo })).sort((a, b) => a.e - b.e);
  // on the air first, the one that raised the most leading; then the ones that finished; the sample always closes the row
  const ILS = c => (c.currency === 'USD' ? 3.6 : c.currency === 'EUR' ? 3.9 : c.currency === 'GBP' ? 4.6 : 1);
  for (const x of rows) { x.st = stats(x.c, isTest(x.c)); x.w = (+x.st.total || 0) * ILS(x.c); }
  const byTotal = (a, b) => b.w - a.w || b.c.id - a.c.id;
  const real = rows.filter(x => !x.demo), demo = rows.filter(x => x.demo).slice(0, 1);
  const on = real.filter(x => !x.e).sort(byTotal).slice(0, 60), off = real.filter(x => x.e).sort(byTotal).slice(0, 12);
  res.json([...on, ...off, ...demo].map(({ c, st }) => { const s = J(c.settings); return { slug: c.slug, title: c.title, subtitle: c.subtitle, cover: ownImg(c.cover || (s.media?.default?.desktop || [])[0] || ''), currency: c.currency, goal: c.goal, total: st.total, pct: st.pct, count: st.count, end_at: c.end_at, demo: !!s.demo, ended: isEnded(c), live: c.status === 'live' && !isEnded(c) }; }));
});
const HK_KICK = new Map();
// Which payment methods a Nedarim institution has open (Nedarim's public GetMosad, the same call their payment page makes).
// Asked rarely by their rules, so each answer is kept for 6 hours.
const NED_MOSAD = new Map();
async function nedMosad(mosadId) {
  const id = String(mosadId || '').replace(/\D/g, ''); if (!id) return null;
  const hit = NED_MOSAD.get(id); if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.v;
  const body = await new Promise((ok, no) => { const q = https.get(`https://www.matara.pro/nedarimplus/online/Files/Manage.aspx?Action=GetMosad&MosadId=${id}`, rs => { let t = ''; rs.on('data', c => t += c); rs.on('end', () => ok(t)); }); q.on('error', no); q.setTimeout(8000, () => q.destroy(new Error('timeout'))); });
  let j = null; try { j = JSON.parse(body); } catch { }
  const v = !j || j.Status ? { ok: false, msg: String(j ? j.Status : body).replace(/<[^>]*>/g, ' ').trim().slice(0, 160) } : { ok: true, name: j.MosadName || '', bit: String(j.Bit || '') === '1', digital: String(j.DigitalTransfer || '') === '1' };
  NED_MOSAD.set(id, { at: Date.now(), v }); if (NED_MOSAD.size > 2000) NED_MOSAD.clear();
  return v;
}
// before a payment method is shown on the page: can we tell that it is open in the nonprofit's payment account?
app.get('/api/campaigns/:id/wallet-check', auth, own, async (req, res) => {
  const w = String(req.query.w || ''), p = PV_(req.c.provider), t = p.type || 'test';
  if (t === 'nedarim' && (w === 'bit' || w === 'transfer')) {
    try { const m = await nedMosad(p.mosadId); if (!m) return res.json({ known: false, msg: 'חסר מספר מוסד בהגדרות הסליקה' }); if (!m.ok) return res.json({ known: true, open: false, msg: m.msg || 'המוסד לא פתוח לתשלום מקוון בנדרים' }); return res.json({ known: true, open: w === 'bit' ? m.bit : m.digital, name: m.name }); }
    catch (e) { return res.json({ known: false, msg: 'לא הצלחנו לבדוק מול נדרים כרגע: ' + e.message }); }
  }
  res.json({ known: false });
});
// A Bit request through Nedarim: while the donor's page waits, ask Nedarim whether they approved it in the app (at most every
// 8 seconds per gift), in case Nedarim's own notice is slow or lost. As with every Nedarim charge, it is counted only after it is
// read back from Nedarim's history with the API password.
const BIT_POLL = new Map();
async function nedBitPoll(d) {
  const now = Date.now(); if (now - (BIT_POLL.get(d.id) || 0) < 8000) return; BIT_POLL.set(d.id, now);
  if (BIT_POLL.size > 5000) BIT_POLL.clear();
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id); if (!c) return; const cfg = PV_(c.provider);
  try {
    const r = await providers.nedarim.checkBit({ cfg, preId: String(d.ref).replace(/^BIT/, '') });
    if (r.refused) { db.prepare("UPDATE donations SET status='failed', note=? WHERE id=? AND status='pending'").run('ביט: התשלום לא אושר באפליקציה', d.id); return; }
    if (!r.paid || !r.transactionId || !cfg.apiPassword) return;
    if (db.prepare('SELECT status FROM donations WHERE id=?').get(d.id)?.status === 'paid') return;
    const v = await providers.nedarim.verify({ cfg, transactionId: r.transactionId });
    if (!v.found) return;
    if (Math.abs(v.amount - d.amount) > 1) { db.prepare('UPDATE donations SET note=? WHERE id=?').run(`⚠ ביט: הסכום בנדרים (${v.amount}) שונה מהבקשה (${d.amount}) – לא נספר.`, d.id); return; }
    markPaid(d.id, { ref: r.transactionId, meta: { verified: 1, bit: true, nedarim: v.record }, amount: d.amount });
    db.prepare('UPDATE donations SET verified=1, note=? WHERE id=?').run('ביט – אומת מול נדרים ✓', d.id);
  } catch (e) { console.log('nedarim bit poll', d.id, e.message); }
}
app.get('/api/d/:token', (req, res) => { const d = db.prepare('SELECT d.*, c.slug, c.title, c.settings FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE d.token=?').get(req.params.token); if (!d) return bad(res, 'not found', 404);
  if (d.status === 'pending' && d.provider === 'nedarim' && !d.test && /^BIT\d+/.test(String(d.ref || ''))) nedBitPoll(d);
  // the donor's page is waiting on a standing order: look it up at Nedarim right away (at most once in 20 seconds per campaign)
  if (d.status === 'pending' && d.monthly && d.provider === 'nedarim' && !d.test) { const now = Date.now(); if (now - (HK_KICK.get(d.campaign_id) || 0) > 60000) { HK_KICK.set(d.campaign_id, now); const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id); if (c) reconcileNedarim(c).catch(e => console.error('reconcile (kick)', c.id, e.message)); } }
 // a paid gift that is written in the book: where, so the thank-you can show the donor their letters
 let book = null; if (d.status === 'paid' && (J(d.settings).torah || {}).on && (J(d.settings).torah || {}).book === true) { try { const ms = db.prepare('SELECT pos,len FROM torah_marks WHERE donation_id=? AND len>0 ORDER BY id').all(d.id); if (ms.length) book = { marks: ms.map(m => [m.pos, m.len]), tname: d.tname || '', places: TB.placesOf(d.id, 6) }; } catch { } }
 // a standing order: what the donor has, in plain words on the thank-you page (per month, how many months, the next charge)
 let hk = null; if (d.monthly) { const mm = J(d.meta || '{}'), months = Math.max(1, +d.installments || 1), nx = (String(d.note || '').match(/חיוב (?:הבא|ראשון): (\d\d\/\d\d\/\d{4})/) || [])[1] || '';
   hk = { per: Math.round(d.amount / months), months, first: !!mm.hkFirst, next: nx || (mm.hkFirst ? hkNextDate(d.created) : '') }; }
 res.json({ id: d.id, status: d.status, amount: d.amount, currency: d.currency, name: d.name, slug: d.slug, title: d.title, thanks: J(d.settings).thanks, test: !!d.test, provider: d.provider, bit: /^BIT\d+/.test(String(d.ref || '')), book, hk }); });
// every 5 minutes: a first month that was charged at once, with no standing order for the months left 15 minutes later
// (the donor closed the page between the two steps, or gave up after a failure) - marked plainly, so nobody counts on an order that does not exist
// The same for any paid Nedarim donation counted as a standing order with no order at Nedarim behind it - most often a one-time
// donation (or one marked paid by hand) switched to a standing order from the admin: nothing will be charged for the months counted.
setInterval(kevaMissScan, 5 * 60000).unref(); setTimeout(kevaMissScan, 20000).unref();
const KEVA_MISS_RE = /^⚠ (הוראת הקבע לא הוקמה בנדרים|החודש הראשון חויב, אבל הוראת הקבע)[^·]*(· )?/;
// a paid Nedarim donation counted as a standing order, with no order number from Nedarim (HK…), 15 minutes after it was paid
function kevaMissing(d) { if (!d || d.provider !== 'nedarim' || !d.monthly || d.status !== 'paid' || /^HK\d+$/.test(String(d.ref || ''))) return false;
  const t = Date.parse(String(d.paid_at || d.created || '').replace(' ', 'T') + 'Z'); return !(t > Date.now() - 15 * 60000); }
function kevaMissNote(d) { const mm = J(d.meta || '{}'), ref = String(d.ref || '').trim(), charged = ref && ref !== 'manual' && !mm.manualBy;
  if (mm.hkFirst && charged) return '⚠ החודש הראשון חויב, אבל הוראת הקבע לחודשים הבאים לא הוקמה בנדרים (התורם לא השלים את השלב השני). התרומה נספרת בסכום המלא; יש לפנות לתורם או להקים את ההוראה בנדרים.';
  return charged ? '⚠ הוראת הקבע לא הוקמה בנדרים: בנדרים נגבה מהתורם חיוב רגיל אחד, והתרומה שונתה מהניהול להוראת קבע. החודשים הבאים לא ייגבו. צריך להקים את ההוראה בנדרים ולחבר אותה כאן, או להחזיר את התרומה לחד-פעמית.'
    : '⚠ הוראת הקבע לא הוקמה בנדרים: התרומה סומנה מהניהול כהוראת קבע ששולמה, אבל בנדרים אין לה הוראה ושום חיוב לא נגבה דרך המערכת. צריך להקים את ההוראה בנדרים ולחבר אותה כאן, או לתקן את התרומה.'; }
// writes the note on such a donation (the manager's own note kept after it); the note goes away when the donation is fixed
function kevaMissMark(id) { const d = db.prepare('SELECT * FROM donations WHERE id=?').get(id); if (!d) return;
  const old = String(d.note || ''), rest = old.replace(KEVA_MISS_RE, '').replace(/^⚠ החודש הראשון חויב[^]*?בנדרים\.\s*/, '').trim();
  if (!kevaMissing(d)) { if (KEVA_MISS_RE.test(old)) db.prepare('UPDATE donations SET note=? WHERE id=?').run(rest, d.id); return; }
  const n = kevaMissNote(d); if (old.startsWith(n)) return;
  db.prepare('UPDATE donations SET note=? WHERE id=?').run(rest ? n + ' · ' + rest : n, d.id);
  if (!KEVA_MISS_RE.test(old)) API.event(d, 'recurring.missing', { reason: J(d.meta || '{}').hkFirst ? 'first_month_charged_order_not_set_up' : 'marked_recurring_without_order' });
  console.log('nedarim standing order missing', d.id, J(d.meta || '{}').hkFirst ? 'first month' : 'set by admin');
}
function kevaMissScan() { try {
  for (const d of db.prepare(`SELECT id FROM donations WHERE provider='nedarim' AND monthly=1 AND status='paid' AND ref NOT LIKE 'HK%' AND COALESCE(paid_at,created) < datetime('now','-15 minutes')`).all()) kevaMissMark(d.id);
  for (const d of db.prepare(`SELECT id FROM donations WHERE note LIKE '⚠ הוראת הקבע לא הוקמה בנדרים%' OR note LIKE '⚠ החודש הראשון חויב, אבל הוראת הקבע%'`).all()) kevaMissMark(d.id); // fixed since: the note goes
} catch (e) { console.error('standing order check', e.message); } }
// the first charge of the order for the months left, when the first month was charged at once: the same day next month (28 at most)
function hkNextDate(created) { const t = created ? new Date(String(created).replace(' ', 'T') + 'Z') : new Date(); const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(t).map(x => [x.type, x.value])); let y = +p.year, m = +p.month + 1; if (m > 12) { m = 1; y++; } return `${String(Math.min(+p.day, 28)).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`; }

// ---------- WhatsApp ambassador network ----------
// every donor is invited (WhatsApp + thank-you screen) to become an ambassador with one tap;
// every ambassador gets a personal campaign page (/c/<slug>/<team>) and a WhatsApp/email ping on each donation through them
for (const col of ["key TEXT DEFAULT ''", "from_donation INTEGER", "created TEXT DEFAULT ''", "visits INTEGER DEFAULT 0"]) { try { db.exec('ALTER TABLE teams ADD COLUMN ' + col); } catch { } }
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS t_key ON teams(key) WHERE key!=''"); } catch { }
const SITE = () => CANON;
const teamKey = t => { if (t.key) return t.key; const k = crypto.randomBytes(12).toString('base64url'); db.prepare('UPDATE teams SET key=? WHERE id=?').run(k, t.id); t.key = k; return k; };
const first = n => String(n || '').trim().split(/\s+/)[0] || '';
const nis = (n, c) => (CSYM(c?.currency)) + Math.round(+n || 0).toLocaleString('he-IL');
const WA_T = {
  thanks: '{name}, תודה רבה! 💙\nתרומתך בסך {amount} ל{campaign} התקבלה.\n\nרוצים לעזור לנו להגיע ליעד? הצטרפו למערך השגרירים – בלחיצה אחת מקבלים קישור אישי, וכל תרומה דרכו נזקפת לזכותכם:\n{join}',
  welcome: 'ברוכים הבאים למערך השגרירים של {campaign} 🙌\n\nזה הקישור האישי שלכם – כל מי שתורם דרכו נספר לזכותכם:\n{link}\n\nבדף שלכם רואים את היעד, כמה גייסתם ומי תרם דרככם.',
  donation: '🎉 {donor} תרם/ה {amount} דרך הקישור שלכם!\nעד עכשיו גייסתם {raised}{ofgoal} מ-{count} תורמים.\n\nממשיכים? הקישור שלכם: {link}'
};
const waTpl = (c, k) => { const t = J(c.settings).waT || {}; return (t[k] && String(t[k]).trim()) || WA_T[k]; };
const waFill = (tpl, v) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => v[k] ?? '');
const waOn = c => J(c.settings).waFlow !== false && chAllowed(c, 'wa');
async function waSend(c, phone, text, kind) {
  const cfg = getKV('msg').wa || {}; const p = String(phone || '').replace(/[^\d+]/g, '');
  if (!cfg.type || p.replace(/\D/g, '').length < 9) return false;
  try { await sendSms(cfg, p, text); countMsg(c.id, 'wa', 1, 1); logEvent('wa.sent', { cid: c.id, msg: `${kind} → ${p.slice(0, 4)}…${p.slice(-3)}` }); return true; }
  catch (e) { logEvent('wa.error', { level: 'warn', cid: c.id, msg: `${kind}: ${e.message}`.slice(0, 200) }); return false; }
}
function teamProgress(t, test) { return db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(${SHOWN_AMT('')}),0) s FROM donations WHERE team_id=? AND ${SHOWN_IN('')} AND test=?`).get(t.id, test ? 1 : 0); }
async function ambassadorFlow(c, d) { // called after a donation is paid
  const pre = d.test ? '[בדיקה] ' : '', A = autoOf(c), wa = waOn(c);
  // the thank-you also invites the donor to raise money for the campaign, so it goes only to a donor who ticked the box
  if (wa && d.phone && (d.test || mktOk(c.user_id, d)) && J(c.settings).allowJoin !== false && !isEnded(c) && !db.prepare('SELECT 1 FROM teams WHERE campaign_id=? AND (phone=? OR from_donation=?)').get(c.id, d.phone, d.id))
    await waSend(c, d.phone, pre + waFill(waTpl(c, 'thanks'), { name: first(d.name), amount: nis(d.amount, d.currency ? d : c), campaign: c.title, join: `${SITE()}/j/${d.token}`, link: `${SITE()}/c/${c.slug}` }) + tailOut(c.user_id, d), 'תודה לתורם');
  if (d.team_id) {
    const t = db.prepare('SELECT * FROM teams WHERE id=?').get(d.team_id); if (!t || optedOut(c.user_id, t)) return;
    const p = teamProgress(t, d.test); const v = { donor: d.anonymous ? 'תורם/ת אנונימי/ת' : first(d.name), amount: nis(d.amount, d.currency ? d : c), raised: nis(p.s, c), ofgoal: t.goal ? ` מתוך ${nis(t.goal, c)}` : '', count: p.n, link: `${SITE()}/c/${c.slug}/${t.slug}`, area: `${SITE()}/c/${c.slug}/${t.slug}`, name: first(t.name), campaign: c.title };
    if (wa && t.phone) await waSend(c, t.phone, pre + waFill(waTpl(c, 'donation'), v) + tailOut(c.user_id, t), 'עדכון לשגריר');
    if (A.ambDonSms && !d.test && t.phone && chOn(c, 'sms')) smsFor(c, String(t.phone).replace(/[^\d+]/g, ''), smsClean(waFill(A.ambDonSmsText, { ...v, campaign: smsName(c), link: bareUrl(v.link), area: bareUrl(v.area) })), { svc: true }).catch(e => logEvent('sms.error', { level: 'warn', cid: c.id, msg: `עדכון לשגריר: ${e.message}`.slice(0, 200) }));
    if (A.ambDonMail && t.email && mail.enabled() && !d.test) mailFor(c, { to: t.email, subject: `🎉 ${v.donor} תרם/ה ${v.amount} דרככם – ${c.title}`, html: mail.layout(`${v.donor} תרם/ה ${v.amount} דרככם! 🎉`, `<p>עד עכשיו גייסתם <b>${v.raised}</b>${v.ofgoal} מ-${v.count} תורמים.</p><p>הדף שלכם בקמפיין: <a href="${v.link}">${v.link}</a></p>`, adFooter(c.user_id, t)) }).catch(() => { });
  }
}
// at most 60 welcome SMS a day per campaign: the join form is public, and each message costs the organisation
const ambSmsDay = new Map();
const ambSmsGate = cid => { const d = new Date().toISOString().slice(0, 10), k = cid + ':' + d, n = ambSmsDay.get(k) || 0; if (ambSmsDay.size > 5000) ambSmsDay.clear(); if (n >= 60) { if (n === 60) { ambSmsDay.set(k, 61); logEvent('sms.error', { level: 'warn', cid, msg: 'נעצרה שליחת SMS לשגרירים חדשים להיום: יותר מ-60 הצטרפויות ביום' }); } return false; } ambSmsDay.set(k, n + 1); return true; };
async function welcomeAmbassador(c, t) {
  const v = { name: first(t.name), campaign: c.title, link: `${SITE()}/c/${c.slug}/${t.slug}`, area: `${SITE()}/c/${c.slug}/${t.slug}` };
  if (optedOut(c.user_id, t)) return;
  if (t.phone && waOn(c)) await waSend(c, t.phone, waFill(waTpl(c, 'welcome'), v) + tailOut(c.user_id, t), 'ברוכים הבאים לשגריר');
  const A = autoOf(c); if (A.ambWelcomeSms && t.phone && chOn(c, 'sms') && !isTest(c) && ambSmsGate(c.id)) await smsFor(c, String(t.phone).replace(/[^\d+]/g, ''), smsClean(waFill(A.ambWelcomeSmsText, { ...v, campaign: smsName(c), link: bareUrl(v.link), area: bareUrl(v.area) })), { svc: true }).catch(e => logEvent('sms.error', { level: 'warn', cid: c.id, msg: `ברוכים הבאים לשגריר: ${e.message}`.slice(0, 200) }));
}
function newTeam(c, { name, phone, email = '', goal = 0, descr = '', fromDonation = null }) {
  let slug = slugify(name); while (db.prepare('SELECT 1 FROM teams WHERE campaign_id=? AND slug=?').get(c.id, slug)) slug += crypto.randomBytes(1).toString('hex');
  const k = crypto.randomBytes(12).toString('base64url');
  const r = db.prepare("INSERT INTO teams(campaign_id,slug,name,goal,phone,email,descr,pos,key,from_donation,created) VALUES(?,?,?,?,?,?,?,99,?,?,datetime('now'))").run(c.id, slug, name, Math.max(0, +goal || 0), phone, email, descr, k, fromDonation);
  return db.prepare('SELECT * FROM teams WHERE id=?').get(r.lastInsertRowid);
}
// donor → ambassador in one tap (from the thank-you screen or the WhatsApp link)
app.post('/api/d/:token/ambassador', limit(10, 600000), (req, res) => {
  const d = db.prepare('SELECT * FROM donations WHERE token=?').get(req.params.token); if (!d) return bad(res, 'not found', 404);
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id); if (!c) return bad(res, 'not found', 404);
  if (J(c.settings).allowJoin === false || isEnded(c)) return bad(res, 'ההצטרפות לשגרירים בקמפיין הזה סגורה');
  let t = db.prepare('SELECT * FROM teams WHERE campaign_id=? AND (from_donation=? OR (phone!=\'\' AND phone=?))').get(c.id, d.id, d.phone || '#');
  const name = String(req.body?.name || d.name || '').trim().slice(0, 80); if (name.length < 2) return bad(res, 'נא להזין שם');
  if (!t) { t = newTeam(c, { name, phone: d.phone || '', email: d.email || '', goal: Math.max(0, +req.body?.goal || 0), fromDonation: d.id }); emit(c.id, 'refresh', { stats: stats(c, isTest(c)), teams: teamStats(c, isTest(c)) }); logEvent('team.join', { cid: c.id, ip: req.ip, msg: `${name} – תורם/ת שהפך/ה לשגריר/ה · ${c.title}` }); welcomeAmbassador(c, t).catch(() => { }); }
  res.json({ ok: true, slug: t.slug, key: teamKey(t), link: `/c/${c.slug}/${t.slug}`, area: `/c/${c.slug}/${t.slug}` });
});
app.get('/r/:token', (req, res) => {
  const d = db.prepare('SELECT d.status, d.token, d.team_id, d.note, c.slug FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE d.token=?').get(req.params.token); if (!d) return res.redirect('/');
  if (d.status === 'paid' && !needsRecharge(d)) return res.redirect(`/c/${d.slug}?thanks=${d.token}`);
  const t = d.team_id ? db.prepare('SELECT slug FROM teams WHERE id=?').get(d.team_id) : null;
  res.redirect(`/c/${d.slug}${t ? '/' + t.slug : ''}?resume=${d.token}`);
});
app.get('/api/resume/:token', (req, res) => {
  const d = db.prepare('SELECT * FROM donations WHERE token=?').get(req.params.token); if (!d || (d.status === 'paid' && !needsRecharge(d))) return bad(res, 'not found', 404);
  res.json({ name: d.name, phone: d.phone, email: d.email, dedication: d.dedication, anonymous: !!d.anonymous, team_id: d.team_id, level_id: d.level_id, monthly: !!d.monthly, months: d.installments, cur: d.currency, amount: d.monthly && d.installments > 1 ? Math.round(d.amount / d.installments) : d.amount });
});
app.get('/a/:key', (req, res) => { const x = ambGet(req.params.key); res.redirect(x ? `/c/${encodeURIComponent(x.c.slug)}/${encodeURIComponent(x.t.slug)}` : '/'); });
app.get('/j/:token', (req, res) => { res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Robots-Tag', 'noindex'); res.sendFile(pub('amb.html')); });
const ambGet = key => { const t = key && db.prepare('SELECT * FROM teams WHERE key=?').get(String(key)); if (!t) return null; const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(t.campaign_id); return c ? { t, c } : null; };
app.get('/api/amb/:key', (req, res) => {
  const x = ambGet(req.params.key); if (!x) return bad(res, 'not found', 404); const { t, c } = x; const test = isTest(c); const s = J(c.settings);
  const p = teamProgress(t, test); const all = teamStats(c, test); const rank = all.findIndex(a => a.id === t.id) + 1;
  const GS = t.group_id ? groupStats(c, test, all) : [], gi = GS.findIndex(g => g.id === t.group_id), g = GS[gi];
  const donors = db.prepare("SELECT name, anonymous, amount, currency, dedication, paid_at FROM donations WHERE team_id=? AND status='paid' AND test=? ORDER BY id DESC LIMIT 200").all(t.id, test ? 1 : 0).map(d => ({ name: d.anonymous ? '' : d.name, amount: d.amount, currency: d.currency, dedication: d.dedication || '', at: d.paid_at }));
  res.json({ team: { name: t.name, slug: t.slug, goal: t.goal, descr: t.descr, phone: t.phone ? t.phone.slice(0, 3) + '•••' + t.phone.slice(-3) : '' }, campaign: { title: c.title, slug: c.slug, goal: c.goal, currency: c.currency, end_at: c.end_at, cover: c.cover || (s.media?.default?.desktop || [])[0] || '', color: c.color, ended: isEnded(c), test, stats: stats(c, test) }, me: { raised: p.s, count: p.n, rank, of: all.length }, group: g ? { name: g.name, goal: g.goal, raised: g.total, count: g.n, members: g.members, rank: gi + 1, of: GS.length } : null, top: all.slice(0, 5).map(a => ({ name: a.name, s: a.s, me: a.id === t.id })), donors, link: `${SITE()}/c/${c.slug}/${t.slug}`, waAuto: !!(getKV('msg').wa || {}).type && waOn(c) });
});
app.put('/api/amb/:key', limit(20, 600000), (req, res) => {
  const x = ambGet(req.params.key); if (!x) return bad(res, 'not found', 404); const b = req.body || {};
  const name = String(b.name ?? x.t.name).trim().slice(0, 80); if (name.length < 2) return bad(res, 'נא להזין שם');
  db.prepare('UPDATE teams SET name=?, goal=?, descr=? WHERE id=?').run(name, Math.max(0, Math.min(1e8, +b.goal || 0)), String(b.descr ?? x.t.descr).slice(0, 300), x.t.id);
  emit(x.c.id, 'refresh', { stats: stats(x.c, isTest(x.c)), teams: teamStats(x.c, isTest(x.c)) }); res.json({ ok: true });
});
app.get('/api/j/:token', (req, res) => { const d = db.prepare('SELECT d.name, d.amount, d.campaign_id, c.title, c.slug, c.settings, c.status, c.end_at, c.cover, c.color, c.currency FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE d.token=?').get(req.params.token); if (!d) return bad(res, 'not found', 404); const c = { status: d.status, end_at: d.end_at }; res.json({ name: d.name, title: d.title, slug: d.slug, cover: d.cover, color: d.color, open: J(d.settings).allowJoin !== false && !isEnded(c) }); });
// ---------- payment pages & callbacks ----------
app.get('/pay/test/:token', (req, res) => res.sendFile(path.join(__dirname, 'public', 'paytest.html')));
app.post('/pay/test/:token', (req, res) => {
  const d = db.prepare('SELECT * FROM donations WHERE token=? AND test=1').get(req.params.token); if (!d) return bad(res, 'not found', 404);
  if (req.body?.result === 'fail') { db.prepare("UPDATE donations SET status='failed' WHERE id=?").run(d.id); return res.json({ ok: false }); }
  markPaid(d.id, { ref: 'TEST-' + d.id, meta: { simulated: true } }); res.json({ ok: true });
});
app.get('/pay/return/:token', (req, res) => { const d = db.prepare('SELECT d.*, c.slug FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE d.token=?').get(req.params.token); if (!d) return res.redirect('/'); if (d.status === 'pending' && d.provider === 'link') { /* manual providers: keep pending, owner confirms */ }
  // Bit through Nedarim sends the donor back here either way; the page shows "declined" or waits for the check with Nedarim
  const bit = d.provider === 'nedarim' && /^BIT\d+/.test(String(d.ref || ''));
  if (bit && d.status === 'pending') { BIT_POLL.delete(d.id); nedBitPoll(d); }
  res.redirect(`/c/${d.slug}?thanks=${d.token}${bit && req.query.r === 'fail' && d.status !== 'paid' ? '&pay=fail' : ''}`); });
// ---------- generic hosted-page processors (lib/gateways.js) ----------
async function gwSettle(d, c, input, raw = '') {
  // the settings of the provider the donation went through: the main one, or PayPal beside it (a monthly PayPal gift is checked here too)
  const cfg = cfgFor(c, d.provider); const P = providers[cfg.type]; if (!(P?.gateway || (cfg.type === 'paypal' && d.monthly)) || !P.verify || cfg.type !== d.provider || d.status === 'paid') return d.status === 'paid';
  const r = await P.verify({ cfg, donation: d, input, rawQuery: raw });
  // which parameters came back and what was decided – names and outcome only, never the donor's details
  if (cfg.type === 'kesher') console.log('kesher settle', JSON.stringify({ did: d.id, keys: Object.keys(input || {}), state: r.state, verified: !!r.verified, amount: r.amount, note: String(r.note || '').slice(0, 160) }));
  const note = n => n && db.prepare('UPDATE donations SET note=? WHERE id=?').run(String(n).slice(0, 300), d.id);
  if (r.state === 'failed') { db.prepare("UPDATE donations SET status='failed' WHERE id=? AND status='pending'").run(d.id); note(r.note); return false; }
  if (r.state !== 'paid') { note(r.note); if (r.ref && !d.ref) db.prepare("UPDATE donations SET ref=? WHERE id=? AND status='pending'").run(String(r.ref).slice(0, 80), d.id); return false; }
  // one charge at the provider is one donation here: a transaction number that already counted another donation is not counted again
  if (r.ref && db.prepare("SELECT 1 FROM donations WHERE provider=? AND ref=? AND id!=? AND status='paid'").get(d.provider, String(r.ref), d.id)) { note('⚠ מספר העסקה ' + String(r.ref).slice(0, 30) + ' כבר נספר בתרומה אחרת – לא נספר שוב. בדקו בדוח של הספק.'); return false; }
  const per = d.monthly && d.installments > 1 ? d.amount / d.installments : d.amount;
  // The provider is the source of truth for money. When it reports a different sum than we recorded, a
  // confirmed report (its own server answering us, or its webhook on this account's private address)
  // corrects the donation to what was actually charged, so the campaign's books match the bank. An
  // unconfirmed one only raises a flag and nothing is counted.
  let fixed = 0, wasAmt = d.amount;
  if (r.amount !== undefined && r.amount !== null && r.amount !== '' && Math.abs(+r.amount - per) > 1) {
    // a difference of exactly a hundred times is a unit mistake somewhere, not a donor who paid 100x more:
    // such a report never rewrites a donation, it stops it and asks for human eyes
    const ratio = per > 0 ? +r.amount / per : 0;
    if (+r.amount <= 0 || Math.abs(ratio - 100) < 1 || Math.abs(ratio - 0.01) < 0.0005) {
      note(`⚠ ${providers[cfg.type].label} דיווח ${r.amount} מול ${per} – פער שנראה כמו שגיאת יחידות, התרומה לא נספרה. בדקו בדוח של הספק.`);
      logEvent('pay.unit_suspect', { level: 'error', cid: c.id, msg: `${providers[cfg.type].label}: דיווח ${r.amount} מול ${per} – חשד לשגיאת יחידות`, meta: { did: d.id } });
      return false;
    }
    if (!(r.verified || r.meta?.hook)) { note(`⚠ סכום לא תואם (${r.amount} מול ${per}) – לא נספר`); logEvent('pay.mismatch', { level: 'warn', cid: c.id, msg: `${providers[cfg.type].label}: הספק דיווח ${r.amount} מול ${per} שנרשם – התרומה לא נספרה`, meta: { did: d.id } }); return false; }
    fixed = Math.round(+r.amount * (d.monthly && d.installments > 1 ? d.installments : 1) * 100) / 100;
    db.prepare('UPDATE donations SET amount=? WHERE id=?').run(fixed, d.id);
    logEvent('pay.amount_fixed', { level: 'warn', cid: c.id, msg: `${providers[cfg.type].label}: הסכום תוקן מ-${d.amount} ל-${fixed} לפי מה שנגבה בפועל`, meta: { did: d.id, was: d.amount, now: fixed } });
    d = { ...d, amount: fixed };
  }
  markPaid(d.id, { ref: r.ref || '', meta: { ...(r.meta || {}), gateway: cfg.type, verified: r.verified ? 1 : 0, ...(fixed ? { fixedFrom: wasAmt } : {}) } });
  if (r.verified && !fixed) db.prepare("UPDATE donations SET note='' WHERE id=?").run(d.id);
  if (d.monthly && REC.A[cfg.type] && REC.A[cfg.type].findId) recEnsure(db.prepare('SELECT * FROM donations WHERE id=?').get(d.id)).catch(() => { }); // the order's number, from the provider, in the background
  if (fixed) note(`\u26a0 \u05d4\u05e1\u05db\u05d5\u05dd \u05ea\u05d5\u05e7\u05df \u05dc\u05e4\u05d9 ${providers[cfg.type].label}: \u05e0\u05d2\u05d1\u05d4 ${fixed} \u05d5\u05dc\u05d0 ${per}. ${r.note || ''}`.trim());
  if (!r.verified) { note(r.note || 'לא אומת מול הספק – בדקו שהתשלום התקבל'); logEvent('pay.unverified', { level: 'warn', cid: c.id, msg: `${providers[cfg.type].label}: תרומה #${d.id} נספרה בלי אימות שרת` }); }
  // a monthly donation whose first month was charged, but the provider did not open the standing order for the months after it
  if (d.monthly && r.meta && r.meta.recError) { const nd = db.prepare('SELECT * FROM donations WHERE id=?').get(d.id), was = String(nd.note || '');
    note(`⚠ החודש הראשון נגבה ב${bw(providers[cfg.type].label)}, אבל הוראת הקבע לחודשים הבאים לא נוצרה (${String(r.meta.recError).slice(0, 120)}). התרומה נספרת בסכום המלא; צריך להקים את ההוראה אצל הספק או לפנות לתורם.` + (was ? ' · ' + was : ''));
    logEvent('pay.recurring', { level: 'error', cid: c.id, msg: `${providers[cfg.type].label}: הוראת הקבע לתרומה #${d.id} לא נוצרה – ${r.meta.recError}`, meta: { did: d.id } });
    API.event(nd, 'recurring.missing', { reason: 'order_not_created', provider_error: String(r.meta.recError).slice(0, 200) }); }
  return true;
}
const gwFind = (type, token) => db.prepare('SELECT d.*, c.slug FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE d.token=? AND d.provider=?').get(String(token), String(type));
// gxhook and gxstrict are our own markers, set only by our server when a processor's private webhook calls us.
// A public return or notify address must never carry them: anyone can type them into a URL.
const gwInput = req => { const o = { ...req.query, ...(req.body || {}) }; for (const k of Object.keys(o)) if (/^gx(hook|strict)$/i.test(k)) delete o[k]; return o; };
app.all('/pay/g/:type/return/:token', limit(60, 60000), async (req, res) => {
  const d = gwFind(req.params.type, req.params.token); if (!d) return res.redirect('/');
  const raw = (req.originalUrl.split('?')[1] || '');
  try { const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id); await gwSettle(d, c, gwInput(req), raw); } catch (e) { logEvent('pay.error', { level: 'error', cid: d.campaign_id, msg: `${req.params.type} return: ${e.message}` }); }
  res.redirect(`/c/${d.slug}?thanks=${d.token}`);
});
app.all('/pay/g/:type/notify/:token', limit(240, 60000), async (req, res) => {
  const d = gwFind(req.params.type, req.params.token); if (!d) return res.status(404).send('no donation');
  res.send('OK');
  try { const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id); await gwSettle(d, c, gwInput(req), req.originalUrl.split('?')[1] || ''); } catch (e) { logEvent('pay.error', { level: 'error', cid: d.campaign_id, msg: `${req.params.type} notify: ${e.message}` }); }
});
// Kesher's webhook is set once per company (הגדרות חברה ← שירותי CRM ← webhook), so it carries no donation
// of ours in the path. We find the donation by the gx-d-<id> we send with every payment, and the payload is
// only a trigger: the amount and the status are read back from Kesher's own server before anything is counted.
// Each account also gets a webhook address of its own, ending in a key only it and we know. A call that arrives
// on that address did come from that nonprofit's Kesher account, so its own status and sum are enough to settle
// a donation of that account even when the lookup is unavailable – which is what catches the donor who paid and
// never came back to the page. The bare address stays a trigger only.
// A gift counted while Kesher still showed it as "awaiting transmission" carries meta.kwait. Kesher's final word
// either clears the mark or takes the gift back out of the count, with a note and an alert for the nonprofit.
function kesherFinal(d) { const m = J(d.meta); if (!m.kwait) return; delete m.kwait; db.prepare('UPDATE donations SET meta=? WHERE id=?').run(JSON.stringify(m).slice(0, 4000), d.id); }
function kesherReverse(d, c, why) {
  const m = J(d.meta); delete m.kwait;
  db.prepare("UPDATE donations SET status='failed', verified=0, meta=?, note=? WHERE id=? AND status='paid'").run(JSON.stringify(m).slice(0, 4000), `⚠ קשר: העסקה לא עברה בסופו של דבר (${String(why).slice(0, 80)}) – הוסרה מהספירה`.slice(0, 300), d.id);
  pubCache.clear(); emit(c.id, 'refresh', { stats: stats(c, d.test), teams: teamStats(c, d.test) });
  logEvent('pay.reversed', { level: 'warn', cid: c.id, msg: `קשר: תרומה #${d.id} (₪${d.amount}) הוסרה מהספירה – ${String(why).slice(0, 80)}` });
}
// with API access, gifts still marked kwait are re-read from Kesher until they are final (10 days at most)
async function kesherRecheck() {
  const rows = db.prepare("SELECT d.* FROM donations d WHERE d.provider='kesher' AND d.status='paid' AND d.test=0 AND d.ref!='' AND d.meta LIKE '%\"kwait\":1%' AND d.paid_at > datetime('now','-10 days') AND d.paid_at < datetime('now','-20 minutes') LIMIT 100").all();
  for (const d of rows) { try {
    const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id); const cfg = PV_(c.provider); if (cfg.type !== 'kesher' || !cfg.userName || !cfg.password) continue;
    const r = await providers.kesher.verify({ cfg, donation: d, input: { gxstrict: 1, transactionNumber: d.ref } });
    if (r.state === 'failed') kesherReverse(d, c, r.note || 'נכשל'); else if (r.state === 'paid' && r.verified && !(r.meta && r.meta.kwait)) kesherFinal(d);
  } catch (e) { console.error('kesher recheck', d.id, e.message); } }
}
setInterval(() => kesherRecheck().catch(() => { }), 30 * 60e3).unref();
const kesherHookKey = uid => `${uid}-${hmac('kesher-hook:' + uid).replace(/[^A-Za-z0-9]/g, '').slice(0, 22)}`;
app.all(['/pay/kesher/webhook', '/pay/kesher/webhook/:key'], limit(600, 60000), async (req, res) => {
  res.send('OK');
  try {
    const body = { ...(req.query || {}), ...(req.body || {}) }; let tag = '', tn = '', sum = '', code = '', stxt = '', ttype = '';
    (function walk(v, depth) {
      if (!v || depth > 6) return;
      if (typeof v === 'string') { const m = /^gx-d-(\d+)$/.exec(v.trim()); if (m) tag = tag || v.trim(); return; }
      if (typeof v !== 'object') return;
      if (v.NumTransaction) tn = tn || String(v.NumTransaction);
      if (v.Sum !== undefined && v.Sum !== null && sum === '') sum = String(v.Sum);
      if (v.KesherStatus !== undefined && code === '') code = String(v.KesherStatus && typeof v.KesherStatus === 'object' ? (v.KesherStatus.Code ?? '') : v.KesherStatus);
      if (typeof v.Status === 'string' && !stxt) stxt = v.Status;
      if (typeof v.TransactionType === 'string' && !ttype) ttype = v.TransactionType;
      for (const k of Object.keys(v)) walk(v[k], depth + 1);
    })(body, 0);
    if (!tag) { // a charge of this account that did not start on our pages (a standing order, a terminal charge): field names only, no personal details
      const keys = v => v && typeof v === 'object' ? Object.keys(v).slice(0, 60) : [];
      const inner = Object.fromEntries(Object.entries(body).filter(([, v]) => v && typeof v === 'object').slice(0, 6).map(([k, v]) => [k, keys(v)]));
      console.log('kesher hook: not ours', JSON.stringify({ ctype: String(req.headers['content-type'] || '').slice(0, 60), method: req.method, keys: keys(body), inner, hasTn: !!tn, code, status: stxt.slice(0, 40), type: ttype.slice(0, 40), accept: String(req.headers.accept || '').slice(0, 60) }));
      return;
    }
    const d = db.prepare("SELECT d.* FROM donations d WHERE d.id=? AND d.provider='kesher' AND d.status IN ('pending','paid')").get(+tag.slice(5));
    if (!d) return;
    const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id);
    const key = String(req.params.key || ''), mine = !!key && key === kesherHookKey(c.user_id);
    if (key && !mine) return logEvent('pay.error', { level: 'warn', cid: c.id, msg: 'kesher webhook: מפתח לא תואם לחשבון של התרומה' });
    console.log('kesher hook', JSON.stringify({ did: d.id, was: d.status, mine, code, status: stxt.slice(0, 40), type: ttype }));
    if (d.status === 'paid') { // Kesher updates a transaction after the fact: one that later bounced or was cancelled leaves the count
      if (mine && (/^(2|5|6|7|9|14|15|16|23)$/.test(code) || /נכשל|בוטל|חזר|לא עבר|לא יסלק|הוסרה/.test(stxt))) kesherReverse(d, c, stxt || 'קוד ' + code);
      else if (mine && /^(4|11)$/.test(code)) kesherFinal(d);
      return;
    }
    await gwSettle(d, c, mine ? { gxhook: 1, transactionNumber: tn, total: sum, hcode: code, hstatus: stxt, htype: ttype } : { gxstrict: 1, ...(tn ? { transactionNumber: tn } : {}) });
  } catch (e) { logEvent('pay.error', { level: 'error', msg: 'kesher webhook: ' + e.message }); }
});
app.get('/api/campaigns/:id/kesher-hook', auth, own, (req, res) => res.json({ url: `${base(req)}/pay/kesher/webhook/${kesherHookKey(req.c.user_id)}` }));
// donors who paid and closed the tab: poll the processors that have a lookup by our stored session id
async function reconcileGateways() {
  // Kesher has no session id of ours to store, so it is looked up by the gx-d-<id> comment we send with every payment
  const rows = db.prepare("SELECT d.* FROM donations d WHERE d.status='pending' AND d.test=0 AND (d.ref!='' OR d.provider='kesher') AND d.provider IN ('cardcom','payplus','payme','zcredit','kesher') AND d.created > datetime('now','-2 days') AND d.created < datetime('now','-3 minutes') LIMIT 200").all();
  for (const d of rows) { try { const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id); await gwSettle(d, c, {}); } catch (e) { console.error('gw reconcile', d.id, e.message); } }
}
setInterval(() => reconcileGateways().catch(() => { }), 15 * 60e3).unref();

// SUMIT → donor comes back with OG-PaymentID. We re-read the payment from SUMIT (with the NGO's key) before counting it.
async function sumitSettle(d, c, paymentId) {
  const cfg = PV_(c.provider); if (cfg.type !== 'sumit' || !paymentId) return false;
  const p = await sumit.getPayment(cfg, paymentId); if (!sumit.isPaid(p)) { db.prepare("UPDATE donations SET note=? WHERE id=?").run('SUMIT: התשלום לא אושר' + (p?.StatusDescription ? ' – ' + p.StatusDescription : ''), d.id); return false; }
  if (p.ExternalIdentifier && p.ExternalIdentifier !== 'gx-d-' + d.id) { logEvent('pay.mismatch', { level: 'warn', cid: c.id, msg: `SUMIT: מזהה לא תואם לתרומה #${d.id}` }); return false; }
  const per = d.monthly && d.installments > 1 ? d.amount / d.installments : d.amount;
  if (Math.abs((+p.Amount || 0) - per) > 1) { db.prepare("UPDATE donations SET note=? WHERE id=?").run(`⚠ SUMIT: סכום לא תואם (${p.Amount} מול ${per}) – לא נספר`, d.id); return false; }
  markPaid(d.id, { ref: String(p.ID), meta: { verified: 1, sumit: { payment: p.ID, customer: p.CustomerID, document: p.DocumentID, auth: p.AuthNumber } } });
  if (d.monthly && d.installments > 1 && p.CustomerID) { // remaining months as a standing order on the saved card
    const fresh = db.prepare('SELECT meta FROM donations WHERE id=?').get(d.id); const m = J(fresh.meta);
    if (!m.sumitRecurring) {
      m.sumitRecurring = 'starting'; db.prepare('UPDATE donations SET meta=? WHERE id=?').run(JSON.stringify(m), d.id);
      try { const docType = { receipt: sumit.DOC.receipt, invoice: sumit.DOC.invoiceReceipt }[String(cfg.docType || '').trim()] ?? sumit.DOC.donationReceipt; const r = await sumit.startRecurring(cfg, { customerId: p.CustomerID, amount: per, currency: d.currency, count: d.installments - 1, start: sumit.nextMonth(), itemName: `תרומה חודשית – ${c.title}`.slice(0, 120), docType }); m.sumitRecurring = r.itemId || 'ok'; }
      catch (e) { m.sumitRecurring = 'error: ' + e.message; logEvent('pay.recurring', { level: 'error', cid: c.id, msg: `SUMIT הו״ק לתרומה #${d.id}: ${e.message}` }); }
      db.prepare('UPDATE donations SET meta=? WHERE id=?').run(JSON.stringify(m), d.id);
    }
  }
  return true;
}
app.get('/pay/sumit/return/:token', limit(60, 60000), async (req, res) => {
  const d = db.prepare('SELECT d.*, c.slug FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE d.token=?').get(req.params.token); if (!d) return res.redirect('/');
  if (d.status !== 'paid') { try { const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id); await sumitSettle(d, c, String(req.query['OG-PaymentID'] || '').replace(/\D/g, '')); } catch (e) { logEvent('pay.error', { level: 'error', cid: d.campaign_id, msg: 'SUMIT return: ' + e.message }); } }
  res.redirect(`/c/${d.slug}?thanks=${d.token}`);
});
// donors who paid but closed the tab before coming back: every 10 min match recent SUMIT payments by our reference
async function reconcileSumit() {
  const camps = db.prepare("SELECT c.* FROM campaigns c WHERE c.provider LIKE '%\"sumit\"%' AND EXISTS(SELECT 1 FROM donations d WHERE d.campaign_id=c.id AND d.provider='sumit' AND d.status='pending' AND d.test=0 AND d.created > datetime('now','-2 days'))").all();
  for (const c of camps) {
    try {
      const from = new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 19), to = new Date(Date.now() + 864e5).toISOString().slice(0, 19);
      const list = await sumit.listPayments(PV_(c.provider), from, to);
      for (const p of list) { const m = /^gx-d-(\d+)$/.exec(p.ExternalIdentifier || ''); if (!m) continue; const d = db.prepare("SELECT * FROM donations WHERE id=? AND campaign_id=? AND status='pending'").get(+m[1], c.id); if (d) await sumitSettle(d, c, p.ID); }
    } catch (e) { console.error('sumit reconcile', c.id, e.message); }
  }
}
setInterval(() => reconcileSumit().catch(() => { }), 20 * 60e3).unref();

// ---- platform billing through GiveIL's own SUMIT account (campaign fee / monthly plan, automatic invoice-receipt) ----
const billCfg = () => { const k = getKV('billing'); return { companyId: k.companyId || process.env.SUMIT_COMPANY_ID || '', apiKey: k.apiKey || process.env.SUMIT_API_KEY || '', docType: k.docType || 'receipt', months: +(k.months ?? 12) }; };
const billOn = () => { const b = billCfg(); return !!(b.companyId && b.apiKey); };
app.post('/api/billing/pay', auth, limit(10, 600000), async (req, res) => {
  if (!billOn()) return bad(res, 'תשלום בכרטיס עדיין לא מחובר');
  const kind = PKIND(req.body?.kind); const cid = kind === 'campaign' || kind === 'sms' ? +req.body?.campaignId || null : null; const p = pricingFor(req.user.id); const b = billCfg(); const back = +req.body?.campaignId || 0;
  let c = null; if (kind === 'campaign' || (kind === 'sms' && cid)) { c = cid && db.prepare('SELECT id,title,user_id,paid,goal,currency,settings FROM campaigns WHERE id=?').get(cid); if (!c || c.user_id !== (req.user.oid || req.user.id)) return bad(res, 'קמפיין לא נמצא'); if (kind === 'campaign' && c.paid) return bad(res, 'הקמפיין כבר שולם'); if (kind === 'campaign' && isBig(c) && !bigQuote(c)) return bad(res, BIG_MSG()); }
  const pk = kind === 'sms' ? (p.packs.find(x => x.k === (+req.body?.pack || 1)) || null) : null;
  if (kind === 'sms') { if (!chReady('sms')) return bad(res, 'שליחת SMS עדיין לא מחוברת במערכת'); if (!pk) return bad(res, 'החבילה הזו לא זמינה לרכישה כרגע'); }
  const u = acctRow(req); const amount = pk ? pk.price : kind === 'campaign' ? campPrice(p, c) : priceOf(p, kind);
  const gross = p.vat === 'plus' ? Math.round(amount * 1.18 * 100) / 100 : amount;
  const id = db.prepare("INSERT INTO payments(user_id,campaign_id,kind,amount,ref,note,qty) VALUES(?,?,?,?,?,?,?)").run(kind === 'sms' ? (req.user.oid || u.id) : u.id, cid, kind, amount, 'SUMIT', 'ממתין לתשלום בכרטיס', pk ? pk.qty : 0).lastInsertRowid;
  try {
    const r = await sumit.beginRedirect(b, { name: u.org_name || u.org || u.name, email: u.email, phone: u.phone, companyNumber: u.org_number || null, customerRef: 'gx-u-' + u.id, amount: gross,
      itemName: kind === 'sms' ? `GiveIL – חבילת ${pk.qty.toLocaleString('en-US')} הודעות SMS` : kind === 'monthly' ? 'מנוי GiveIL – חודש ראשון' : kind === 'yearly' ? 'מנוי GiveIL – שנה מראש' : `GiveIL – קמפיין: ${c.title}`.slice(0, 120), docType: { receipt: sumit.DOC.receipt, donation: sumit.DOC.donationReceipt }[b.docType] ?? sumit.DOC.invoiceReceipt,
      ref: 'gx-p-' + id, returnUrl: `${base(req)}/billing/sumit/return/${id}`, cancelUrl: `${base(req)}/app${kind === 'sms' ? (cid ? '#/c/' + cid + '/messages' : '#/mail') : cid ? '#/c/' + cid + '/payment' : back ? '#/c/' + back + '/overview' : '#/plan'}`, saveCard: kind === 'monthly' });
    ev(req, 'billing.start', { cid, msg: `${u.org_name || u.email} · ${PKNAME[kind]} ₪${gross} (SUMIT)` });
    res.json({ url: r.url });
  } catch (e) { db.prepare("UPDATE payments SET status='rejected', note=? WHERE id=?").run(e.message.slice(0, 300), id); logEvent('billing.error', { level: 'error', uid: u.id, msg: e.message }); bad(res, e.message, 502); }
});
async function billSettle(pay, paymentId) {
  if (pay.status === 'approved') return true; const b = billCfg(); const p = await sumit.getPayment(b, paymentId);
  if (!sumit.isPaid(p) || (p.ExternalIdentifier && p.ExternalIdentifier !== 'gx-p-' + pay.id)) return false;
  const pr = pricing(); const gross = pr.vat === 'plus' ? pay.amount * 1.18 : pay.amount; if (Math.abs((+p.Amount || 0) - gross) > 1) { logEvent('billing.mismatch', { level: 'warn', uid: pay.user_id, msg: `SUMIT ${p.Amount} מול ${gross}` }); return false; }
  db.prepare("UPDATE payments SET status='approved', ref=?, note=?, approved_at=datetime('now') WHERE id=? AND status='pending'").run('SUMIT ' + p.ID, 'שולם בכרטיס · מסמך ' + (p.DocumentID || ''), pay.id);
  if (pay.kind === 'sms') smsPackAdd(pay.user_id, pay.campaign_id, pay.id, pay.amount, pay.qty);
  else if (pay.kind === 'campaign' && pay.campaign_id) db.prepare('UPDATE campaigns SET paid=1 WHERE id=?').run(pay.campaign_id);
  else if (pay.kind === 'yearly') { const u = db.prepare('SELECT plan_until FROM users WHERE id=?').get(pay.user_id); db.prepare("UPDATE users SET plan='annual', plan_until=? WHERE id=?").run(addYear(u.plan_until), pay.user_id); }   // one payment, one year, nothing recurring
  else {
    const u = db.prepare('SELECT plan_until,sms FROM users WHERE id=?').get(pay.user_id); db.prepare("UPDATE users SET plan='annual', plan_until=? WHERE id=?").run(addMonth(u.plan_until), pay.user_id);
    if (p.CustomerID && !getKV('sub:' + pay.user_id).item) { // following months: SUMIT charges the saved card and issues the document automatically
      try { const r = await sumit.startRecurring(b, { customerId: p.CustomerID, amount: gross, count: b.months > 1 ? b.months - 1 : null, start: sumit.nextMonth(), itemName: 'מנוי GiveIL חודשי', docType: { receipt: sumit.DOC.receipt }[b.docType] ?? sumit.DOC.invoiceReceipt }); setKV('sub:' + pay.user_id, { customer: p.CustomerID, item: r.itemId, amount: gross, since: new Date().toISOString() }); }
      catch (e) { logEvent('billing.error', { level: 'error', uid: pay.user_id, msg: 'הו״ק מנוי: ' + e.message }); }
    }
  }
  logEvent('billing.paid', { uid: pay.user_id, cid: pay.campaign_id, msg: `${PKNAME[pay.kind] || pay.kind} ₪${Math.round(gross)} · SUMIT ${p.ID}` });
  return true;
}
app.get('/billing/sumit/return/:id', limit(60, 60000), async (req, res) => {
  const pay = db.prepare('SELECT * FROM payments WHERE id=?').get(+req.params.id); if (!pay) return res.redirect('/app');
  let ok = false; try { ok = await billSettle(pay, String(req.query['OG-PaymentID'] || '').replace(/\D/g, '')); } catch (e) { logEvent('billing.error', { level: 'error', uid: pay.user_id, msg: e.message }); }
  res.redirect(`/app${pay.kind === 'sms' ? (pay.campaign_id ? '#/c/' + pay.campaign_id + '/messages' : '#/mail') + '?sms=' + (ok ? 'ok' : 'wait') : pay.campaign_id ? '#/c/' + pay.campaign_id + '/payment' : '#/plan'}`);
});
// monthly plans: each renewal SUMIT charges by itself → extend plan_until when we see the payment
async function billRenewals() {
  if (!billOn()) return; const b = billCfg();
  const hasSubs = db.prepare("SELECT 1 FROM kv WHERE k LIKE 'sub:%' LIMIT 1").get(); const hasPend = db.prepare("SELECT 1 FROM payments WHERE ref='SUMIT' AND status='pending' AND created > datetime('now','-3 days') LIMIT 1").get();
  if (!hasSubs && !hasPend) return; // nothing to look for – save API calls (SUMIT keys have a call quota)
  const from = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 19), to = new Date(Date.now() + 864e5).toISOString().slice(0, 19);
  const list = await sumit.listPayments(b, from, to); const seen = getKV('billSeen'); const ids = new Set(seen.ids || []);
  for (const p of list) {
    if (ids.has(p.ID)) continue; const pend = /^gx-p-(\d+)$/.exec(p.ExternalIdentifier || '');
    if (pend) { const pay = db.prepare("SELECT * FROM payments WHERE id=? AND status='pending'").get(+pend[1]); if (pay) await billSettle(pay, p.ID); ids.add(p.ID); continue; }
    const subs = db.prepare("SELECT k, v FROM kv WHERE k LIKE 'sub:%'").all().map(r => ({ uid: +r.k.slice(4), ...J(r.v) })).filter(x => +x.customer === +p.CustomerID && ((p.RecurringCustomerItemIDs || []).length ? p.RecurringCustomerItemIDs.map(Number).includes(+x.item) : !p.ExternalIdentifier && Math.abs((+p.Amount || 0) - x.amount) <= 1));
    for (const sub of subs) { const u = db.prepare('SELECT plan_until FROM users WHERE id=?').get(sub.uid); db.prepare("UPDATE users SET plan='annual', plan_until=? WHERE id=?").run(addMonth(u?.plan_until), sub.uid); db.prepare("INSERT INTO payments(user_id,kind,amount,status,ref,note,approved_at) VALUES(?,'monthly',?,'approved',?,'חידוש אוטומטי – SUMIT',datetime('now'))").run(sub.uid, Math.round(+p.Amount || sub.amount), 'SUMIT ' + p.ID); logEvent('billing.renew', { uid: sub.uid, msg: `חידוש מנוי ₪${p.Amount}` }); }
    ids.add(p.ID);
  }
  setKV('billSeen', { ids: [...ids].slice(-2000) });
}
setInterval(() => billRenewals().catch(e => console.error('billRenewals', e.message)), 3 * 3600e3).unref();
app.get('/api/admin/notify', auth, adm, (_, res) => { const k = getKV('notify'); res.json({ email: k.email || '', off: !!k.off, types: { ...NOTIFY_DEF, ...(k.types || {}) }, labels: NOTIFY_T, admins: db.prepare("SELECT email FROM users WHERE role='admin' AND blocked=0").all().map(r => r.email), mail: mail.enabled() }); });
app.put('/api/admin/notify', auth, adm, (req, res) => { const x = req.body || {}; const types = {}; for (const k of Object.keys(NOTIFY_T)) types[k] = !!x.types?.[k]; setKV('notify', { email: String(x.email || '').slice(0, 300), off: !!x.off, types }); ev(req, 'admin.notify', { msg: x.off ? 'כובה' : String(x.email || 'למנהלים') }); res.json({ ok: true }); });
app.post('/api/admin/notify/test', auth, adm, limit(5, 60000), async (req, res) => { try { if (!mail.enabled()) return res.json({ ok: false, msg: 'שליחת מיילים לא מחוברת בשרת' }); const k = getKV('notify'); if (k.off) return res.json({ ok: false, msg: 'העדכונים כבויים' }); const r = await adminNotify('user.signup', { uid: req.user.id, msg: 'זו הודעת בדיקה – ככה ייראה עדכון על נרשם חדש' }); res.json(r?.ok ? { ok: true } : { ok: false, msg: r ? 'Resend: ' + (r.body || r.status) : 'העדכון על נרשמים כבוי בהגדרות' }); } catch (e) { res.json({ ok: false, msg: e.message }); } });
app.get('/api/admin/billing', auth, adm, (_, res) => { const b = billCfg(); res.json({ companyId: b.companyId, apiKey: b.apiKey ? '••••' + b.apiKey.slice(-4) : '', docType: b.docType, months: b.months, fromEnv: !getKV('billing').apiKey && !!process.env.SUMIT_API_KEY, subs: db.prepare("SELECT k, v FROM kv WHERE k LIKE 'sub:%'").all().length }); });
app.put('/api/admin/billing', auth, adm, (req, res) => { const cur = getKV('billing'); const x = req.body || {}; const next = { companyId: String(x.companyId ?? cur.companyId ?? '').replace(/\D/g, '').slice(0, 12), apiKey: x.apiKey && !String(x.apiKey).startsWith('••••') ? String(x.apiKey).trim().slice(0, 200) : cur.apiKey || '', docType: ['invoice', 'receipt'].includes(x.docType) ? x.docType : 'invoice', months: Math.max(0, Math.min(120, +x.months || 0)) }; setKV('billing', next); ev(req, 'admin.billing', { msg: `SUMIT חברה ${next.companyId}` }); res.json({ ok: true }); });
// ---- גשר SUMIT לאתרים נוספים של DA פרויקטים (למשל קנית·זכית). אימות במפתח משותף EXT_KEY ----
const extAuth = (req, res, next) => { const k = String(req.headers['x-ext-key'] || ''); const e = process.env.EXT_KEY || ''; if (!e || k.length !== e.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(e))) return res.status(401).json({ error: 'unauthorized' }); next(); };
app.post('/api/ext/sumit/ping', extAuth, limit(20, 60000), async (_, res) => { const b = billCfg(); if (!b.apiKey) return res.json({ ok: false, msg: 'SUMIT לא מוגדר ב-GiveIL' }); try { await sumit.ping(b); res.json({ ok: true }); } catch (e) { res.json({ ok: false, msg: e.message }); } });
app.post('/api/ext/sumit/begin', extAuth, limit(60, 60000), async (req, res) => {
  const b = billCfg(), o = req.body || {}; if (!b.apiKey) return res.status(503).json({ error: 'SUMIT לא מוגדר' });
  const amount = +o.amount; if (!(amount > 0 && amount < 100000) || !/^https:\/\//.test(o.returnUrl || '')) return res.status(400).json({ error: 'פרטים חסרים' });
  try { const r = await sumit.beginRedirect(b, { name: String(o.name || 'לקוח').slice(0, 80), phone: o.phone || null, email: o.email || null, customerRef: o.customerRef ? String(o.customerRef).slice(0, 60) : null, amount, itemName: String(o.itemName || 'תשלום').slice(0, 120), docType: { receipt: sumit.DOC.receipt }[b.docType] ?? sumit.DOC.invoiceReceipt, ref: String(o.ref || '').slice(0, 60), returnUrl: o.returnUrl, cancelUrl: o.cancelUrl || null });
    logEvent('ext.sumit.begin', { msg: String(o.ref || '') + ' ' + amount }); res.json({ url: r.url }); } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/ext/notify', extAuth, limit(30, 60000), async (req, res) => {
  const to = process.env.ADMIN_EMAIL || 'da@101.org.il'; const subj = String(req.body.subject || 'הודעה').slice(0, 150); const text = String(req.body.text || '').slice(0, 5000);
  try { await mail.send({ to, subject: subj, html: mail.template({ title: subj, body: text, btnText: req.body.btnText || '', btnUrl: req.body.btnUrl || '' }) }); res.json({ ok: true }); } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/ext/sumit/verify', extAuth, limit(60, 60000), async (req, res) => {
  const b = billCfg(); try { const p = await sumit.getPayment(b, +req.body.paymentId); const ok = sumit.isPaid(p) && (!req.body.ref || p.ExternalIdentifier === req.body.ref);
    res.json({ paid: ok, amount: p ? p.Amount : null, ref: p ? p.ExternalIdentifier : null }); } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/admin/billing/test', auth, adm, limit(10, 60000), async (_, res) => { try { await sumit.ping(billCfg()); res.json({ ok: true, msg: 'SUMIT אישר את המפתחות ✓' }); } catch (e) { res.json({ ok: false, msg: e.message }); } });

// Nedarim Plus → our server. Trust model: the donation is matched by id+token, the amount must equal what the
// donor asked for, Mosad (if sent) must be ours, a TransactionId is required, and when ApiPassword is set we
// re-read the transaction from Nedarim's own history before counting it. Anything short of that is logged, not counted.
const AMEX_RE = /אמריקן|אמקס|אמאקס|amex|american\s*express/i;
// Nedarim Plus API document: callbacks leave from these two addresses only
// a refusal that names the card brand teaches the campaign to warn donors before they type the card
const learnAmex = (c, why) => { try { if (!c || !AMEX_RE.test(String(why || ''))) return; const cs = J(c.settings); if (cs.noAmex === undefined) { db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify({ ...cs, noAmex: true }), c.id); console.log('campaign learned: American Express is refused', c.id); } } catch { } };
const NED_IPS = new Set(['18.196.146.117', '18.194.219.73']);
// Nedarim publishes the current addresses at a public file and does not announce changes: read it every 6 hours
async function nedIpsRefresh() { try { const r = await new Promise((ok, no) => { const q = require('https').get('https://www.matara.pro/nedarimplus/webhook-ips.txt', rs => { let t = ''; rs.on('data', c => t += c); rs.on('end', () => ok({ status: rs.statusCode, body: t })); }); q.on('error', no); q.setTimeout(8000, () => q.destroy(new Error('timeout'))); });
  if (r.status !== 200) return; const ips = r.body.split(/\r?\n/).map(x => x.replace(/#.*/, '').trim()).filter(x => /^\d{1,3}(\.\d{1,3}){3}$/.test(x)); if (!ips.length) return;
  const add = ips.filter(x => !NED_IPS.has(x)); for (const x of ips) NED_IPS.add(x); if (add.length) console.log('nedarim webhook addresses added', add.join(',')); } catch (e) { console.error('nedarim ips', e.message); } }
setTimeout(nedIpsRefresh, 20000).unref(); setInterval(nedIpsRefresh, 6 * 3600e3).unref();
// Is this notice really from Nedarim, for this campaign? With an HMAC key set on the campaign only a valid signature counts;
// without one, the sender address must be one of Nedarim's.
function nedSig(req, secret) {
  const ts = String(req.headers['x-nedarim-timestamp'] || ''), sig = String(req.headers['x-nedarim-signature'] || '').replace(/^v1=/, '');
  if (!secret) return 'none'; if (!ts || !sig || req.rawBody === undefined) return 'missing';
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 600) return 'stale';
  const exp = crypto.createHmac('sha256', secret).update(ts + '.' + req.rawBody).digest('hex');
  return exp.length === sig.length && crypto.timingSafeEqual(Buffer.from(exp), Buffer.from(sig)) ? 'valid' : 'bad';
}
function nedTrusted(req, c) { const sec = c ? String(PV_(c.provider).webhookSecret || '').trim() : ''; const s2 = nedSig(req, sec); return sec ? s2 === 'valid' : NED_IPS.has(ipOfReq(req)); }
// the address the hosting edge saw (X-Real-IP is written by the edge itself); both it and the proxy chain must agree
const ipOfReq = req => { const real = String(req.headers['x-real-ip'] || '').trim().replace(/^::ffff:/, ''); return real || String(req.ip || '').replace(/^::ffff:/, ''); };
// GetHistoryJson / GetKevaJson are limited by Nedarim to 20 calls an hour; we stop ourselves at 16 so a busy evening never gets the institution blocked
const NED_CALLS = new Map();
const nedBudget = (cfg, action) => { const k = String(cfg.mosadId) + ':' + action, now = Date.now(), a = (NED_CALLS.get(k) || []).filter(t => now - t < 3600e3); if (a.length >= 16) { NED_CALLS.set(k, a); return false; } a.push(now); NED_CALLS.set(k, a); return true; };
for (const [fn, action] of [['fetchHistory', 'GetHistoryJson'], ['fetchKeva', 'GetKevaJson']]) { const orig = providers.nedarim[fn]; providers.nedarim[fn] = async a => { if (!nedBudget(a.cfg, action)) throw new Error('מכסת הפניות לנדרים לשעה זו נוצלה, ננסה שוב מאוחר יותר'); return orig(a); }; }
app.all('/pay/nedarim/callback', limit(120, 60000), async (req, res) => {
  const b = { ...req.query, ...req.body }; const r = providers.nedarim.callback(b);
  // The institution Webhook ("transaction updates" / "standing order set up") has no Status field at all: it is sent on success only,
  // and it carries Param1/Param2 of charges that started on our pages. A notice without Status is therefore a success when it names
  // a transaction or a standing order - never a refusal (refusals always say Status: Error).
  if (b.Status === undefined && b.status === undefined) r.paid = !!(String(b.TransactionId || '').trim() || String(b.KevaId || '').trim() || (r.bit && String(b.ID || b.Id || '').trim()));
  // what arrived, without personal or card details, so a callback that is not counted can be explained afterwards
  const seen = { keys: Object.keys(b).slice(0, 40), Status: b.Status, TransactionId: b.TransactionId, KevaId: b.KevaId, Amount: b.Amount, Tashloumim: b.Tashloumim, PaymentType: b.PaymentType || b.TransactionType, Mosad: b.Mosad || b.MosadId || b.MosadNumber, Message: String(b.Message || '').slice(0, 200), ID: b.ID, NextDate: b.NextDate, Month: b.Month, hasAuth: !!String(b.AuthorisationNumber || '').trim(), hasConfirmation: !!String(b.Confirmation || '').trim(), Brand: b.CompagnyCard, ErrorCode: b.ErrorCode, BackMessage: b.BackMessage, fromNedarim: NED_IPS.has(ipOfReq(req)), via: { real: String(req.headers['x-real-ip'] || ''), ip: String(req.ip || ''), xff: String(req.headers['x-forwarded-for'] || '').slice(0, 120) }, donation: r.donationId };
  const d = r.donationId ? db.prepare('SELECT * FROM donations WHERE id=? AND token=?').get(r.donationId, String(r.token || '')) : null;
  if (r.donationId && !d) console.log('nedarim notice with an unknown or used Param', JSON.stringify({ ...seen, sender: ipOfReq(req) }));
  if (!d) {
    const kid = String(b.KevaId || '').replace(/\D/g, '');
    if (kid) {
      const hk = db.prepare("SELECT * FROM donations WHERE provider='nedarim' AND monthly=1 AND test=0 AND ref IN (?,?) ORDER BY id DESC").get('HK' + kid, kid);
      if (hk && !nedTrusted(req, db.prepare('SELECT * FROM campaigns WHERE id=?').get(hk.campaign_id))) { console.log('nedarim keva notice NOT trusted (address or signature)', hk.id, JSON.stringify({ ...seen, sender: ipOfReq(req), signed: !!req.headers['x-nedarim-signature'] })); return res.json({ WEBDocID: 0 }); }
      if (hk) { res.json({ WEBDocID: hk.id }); console.log('nedarim keva update', hk.id, JSON.stringify(seen)); try { kevaUpdate(hk, b); } catch (e) { console.error('nedarim keva update', e.message); } return; }
    }
    // The institution Webhook "a standing order was set up": no Param, so it is tied to a waiting donation of that institution
    // by phone and monthly sum (a second road, in case the notice from the payment frame itself was lost).
    if (kid && !String(b.TransactionId || '').trim() && !/^error$/i.test(String(b.Status || '').trim())) {
      const ph = String(b.Phone || '').replace(/\D/g, '').slice(-9), per = Math.round(+b.Amount || 0), mosad = String(b.MosadNumber || b.Mosad || '').trim();
      if (ph.length === 9 && per > 0 && mosad) for (const w of db.prepare("SELECT * FROM donations WHERE provider='nedarim' AND monthly=1 AND test=0 AND status='pending' AND created > datetime('now','-2 hours') ORDER BY id DESC").all()) {
        const wc = db.prepare('SELECT * FROM campaigns WHERE id=?').get(w.campaign_id); if (!wc || String(PV_(wc.provider).mosadId || '').trim() !== mosad || !nedTrusted(req, wc)) continue;
        if (String(w.phone || '').replace(/\D/g, '').slice(-9) !== ph || Math.abs(Math.round(w.amount / Math.max(1, w.installments || 1)) - per) > 1) continue;
        res.json({ WEBDocID: w.id }); markPaid(w.id, { ref: 'HK' + kid, meta: { verified: 0, hk: true, byWebhook: 1 }, amount: w.amount });
        db.prepare('UPDATE donations SET verified=0, note=? WHERE id=?').run(`⏳ הוראת קבע הוקמה בנדרים (מזהה ${kid})${b.NextDate ? ', חיוב ראשון: ' + String(b.NextDate).slice(0, 20) : ''}. התקבל בעדכון המוסד; חברת האשראי עוד לא אישרה חיוב. אם החיוב הראשון ייכשל, התרומה תרד מהספירה לבד.`, w.id);
        console.log('nedarim keva setup matched by institution notice', w.id, kid); return;
      }
    }
    // Anything else that is not ours (a charge made elsewhere, a test send from Nedarim's settings screen) is acknowledged and left alone:
    // Nedarim treats an answer other than 2xx as a failed delivery and e-mails the institution, and it stores the WEBDocID of
    // the answer; a plain-text "OK" is the likely cause of "תקלה ברישום הקאלבק" on their side, so every answer has the same JSON shape.
    console.log('nedarim notice: not ours, acknowledged', JSON.stringify({ ...seen, sender: NED_IPS.has(ipOfReq(req)) ? 'nedarim' : ipOfReq(req) || 'unknown', signed: !!req.headers['x-nedarim-signature'] }));
    return res.json({ WEBDocID: 0 });
  }
  // answer Nedarim at once; WEBDocID is stored on their side and comes back as CallBackId in their history (cross-check)
  res.json({ WEBDocID: d.id });
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id); const cfg = PV_(c.provider);
  const fromNed = nedTrusted(req, c), sigState = nedSig(req, String(cfg.webhookSecret || '').trim());
  console.log('nedarim callback in', d.id, d.status, JSON.stringify({ ...seen, trusted: fromNed, signature: sigState }));
  if (sigState === 'bad' || sigState === 'stale') console.log('⚠ nedarim notice with a wrong signature', d.id, sigState, ipOfReq(req));
  // a standing order whose first month was charged at once: two notices on one donation, the charge (TransactionId) and the
  // order for the months left (KevaId). Whichever comes first counts the donation, once; the other only completes the record.
  const HKF = !!d.monthly && !!J(d.meta || '{}').hkFirst, kidB = String(b.KevaId || '').replace(/\D/g, ''), tidB = String(b.TransactionId || '').trim();
  const firstNow = HKF && !!tidB && !kidB;
  if (HKF && d.status === 'paid') {
    if (!fromNed) return;
    const n0 = String(d.note || '');
    if (r.paid && kidB) {
      db.prepare('UPDATE donations SET ref=? WHERE id=?').run('HK' + kidB, d.id);
      db.prepare('UPDATE donations SET note=? WHERE id=?').run(`${/חויבה בהצלחה/.test(n0) ? n0.replace(/ ⏳.*$/, '') + ' ' : ''}הוראת קבע לחודשים הבאים הוקמה בנדרים (מזהה ${kidB})${b.NextDate ? ', חיוב הבא: ' + String(b.NextDate).slice(0, 20) : ''} ✓`.slice(0, 600), d.id);
      console.log('nedarim first-month order: the order for the months left is set up', d.id, kidB); return;
    }
    if (r.paid && firstNow && !/חויבה בהצלחה/.test(n0)) { const k0 = /^HK\d+/.test(String(d.ref || '')) ? String(d.ref).slice(2) : ''; db.prepare('UPDATE donations SET verified=1, note=? WHERE id=?').run(`החודש הראשון של הוראת הקבע חויבה בהצלחה מיד (עסקה ${tidB.slice(0, 14)}) ✓${k0 ? ` הוראת קבע לחודשים הבאים הוקמה בנדרים (מזהה ${k0}) ✓` : ''}`, d.id); return; }
    if (!r.paid && !String(b.BackMessage || '').trim() && !/הוראת קבע לחודשים הבאים הוקמה/.test(n0)) {
      const why = String(b.Message || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
      db.prepare('UPDATE donations SET note=? WHERE id=?').run(`⚠ החודש הראשון חויב, אבל הוראת הקבע לחודשים הבאים לא הוקמה בנדרים${why ? ': ' + why : ''}. התרומה נשארת בספירה; יש לפנות לתורם או להקים את ההוראה בנדרים.`, d.id);
      console.log('nedarim first-month order: the order for the months left failed', d.id, why); return;
    }
    return;
  }
  if (d.status === 'paid') return;
  const log = (note, extra = {}) => { console.log('nedarim callback not counted', d.id, note); return db.prepare("UPDATE donations SET note=?, meta=? WHERE id=?").run(note, JSON.stringify({ ...r.meta, ...extra, ...(HKF ? { hkFirst: 1 } : {}), at: new Date().toISOString() }).slice(0, 4000), d.id); };
  if (!r.paid && String(b.BackMessage || '').trim()) return; // NEED CAPTCHA / NEED PHONE …: the donor is still in the middle, per Nedarim's document
  if (!r.paid) {
    db.prepare("UPDATE donations SET status='failed' WHERE id=? AND status='pending'").run(d.id); const why = String(b.Message || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
    // a card brand the organisation's terminal refuses: from now on the donors of this campaign are told before they type the card
    if (AMEX_RE.test(why)) { const cs = J(c.settings); if (cs.noAmex === undefined) db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify({ ...cs, noAmex: true }), c.id); }
    return log('נדרים: העסקה נדחתה' + (why ? ' – ' + why : ' (' + String(b.Status || '') + ')'));
  }
  const isHK = !firstNow && (!!d.monthly || /^hk$/i.test(String(b.PaymentType || b.TransactionType || '')) || (!!b.KevaId && !b.TransactionId));
  if (!r.ref && isHK) r.ref = String(b.HKId || b.HkId || b.KevaID || b.MasavId || b.ID || b.Id || '');
  if (!r.ref && !isHK) return log('⚠ התקבל אישור ללא מספר עסקה – לא נספר. בדקו בנדרים.');
  if (r.mosad && cfg.mosadId && r.mosad !== String(cfg.mosadId)) return log('⚠ מספר מוסד לא תואם – לא נספר.');
  const perPay = d.installments > 1 ? d.amount / d.installments : d.amount; // Nedarim may report the per-installment amount
  const amtOk = !r.amount || Math.abs(r.amount - d.amount) <= 1 || Math.abs(r.amount - perPay) <= 1;
  if (!amtOk) return log(`⚠ סכום לא תואם (נדרים: ${r.amount}, בקשה: ${d.amount}) – לא נספר.`);
  const curN = String(b.Currency || '').trim(); if (curN && curN !== (d.currency === 'USD' ? '2' : '1')) return log(`⚠ מטבע לא תואם (נדרים: ${curN === '2' ? 'דולר' : 'שקל'}) – לא נספר.`);
  const monN = +String(b.Month || (isHK ? b.Tashloumim : '') || '').trim(); if (isHK && monN > 0 && d.installments > 1 && monN !== +d.installments && !(HKF && monN === +d.installments - 1)) return log(`⚠ מספר החודשים בנדרים (${monN}) שונה מהבקשה (${d.installments}) – לא נספר. בדקו את ההוראה בנדרים.`);
  db.prepare('UPDATE donations SET ref=? WHERE id=? AND ref=\'\'').run(r.ref, d.id);
  console.log('nedarim callback', d.id, JSON.stringify({ Status: b.Status, TransactionId: b.TransactionId, KevaId: b.KevaId, Amount: b.Amount, Mosad: b.Mosad, PaymentType: b.PaymentType }));
  // STRICT: a one-time charge is counted only after we read it back from Nedarim's own history (ApiPassword).
  if (!cfg.apiPassword) return log('⏳ ממתין לאימות: חסר ApiPassword בהגדרות הסליקה. הוסיפו אותו ולחצו "סנכרון מול נדרים" – התרומה תאומת ותיספר.');
  if (isHK) {
    // Setting up a standing order is not a charge. AuthorisationNumber full = the card company approved the order (good for the first month at least);
    // empty = nothing was checked with the card company yet, and only the first charge (within about 3 hours) will tell.
    const auth = !!String(b.AuthorisationNumber || '').trim(), next = b.NextDate ? ', חיוב ראשון: ' + String(b.NextDate).slice(0, 20) : '';
    markPaid(d.id, { ref: r.ref ? 'HK' + String(r.ref).replace(/^HK/, '') : '', meta: { ...r.meta, verified: auth ? 1 : 0, hk: true, auth, ...(HKF ? { hkFirst: 1 } : {}) }, amount: d.amount });
    return db.prepare('UPDATE donations SET verified=?, note=? WHERE id=?').run(auth ? 1 : 0, auth
      ? `הוראת קבע הוקמה בנדרים ואושרה מול חברת האשראי (מזהה ${r.ref})${next}. אם חיוב ייכשל, תופיע כאן אזהרה.`
      : `⏳ הוראת קבע הוקמה בנדרים (מזהה ${r.ref || '?'})${next}, אבל חברת האשראי עוד לא אישרה את הכרטיס. אם החיוב הראשון ייכשל, התרומה תרד מהספירה לבד ותסומן כנכשלה.`, d.id);
  }
  if (fromNed && String(b.Confirmation || '').trim()) {
    markPaid(d.id, { ref: r.ref, meta: { ...r.meta, verified: 1, byAddress: 1, ...(firstNow ? { hkFirst: 1, first: r.ref } : {}) }, amount: d.amount });
    return db.prepare('UPDATE donations SET verified=1, note=? WHERE id=?').run(firstNow ? `החודש הראשון של הוראת הקבע חויבה בהצלחה מיד (עסקה ${String(r.ref).slice(0, 14)}) ✓ ⏳ מקימים את ההוראה לחודשים הבאים` : 'אושר בעדכון ישיר משרת נדרים ✓', d.id);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const v = await providers.nedarim.verify({ cfg, transactionId: r.ref });
      if (v.found) {
        if (Math.abs(v.amount - d.amount) > 1 && Math.abs(v.amount - perPay) > 1) return log(`⚠ סכום בנדרים (${v.amount}) שונה מהבקשה (${d.amount}) – לא נספר.`);
        markPaid(d.id, { ref: r.ref, meta: { ...r.meta, verified: 1, nedarim: v.record, ...(firstNow ? { hkFirst: 1, first: r.ref } : {}) }, amount: d.amount });
        return db.prepare('UPDATE donations SET verified=1, note=? WHERE id=?').run(firstNow ? `החודש הראשון של הוראת הקבע חויבה בהצלחה מיד (עסקה ${String(r.ref).slice(0, 14)}) ✓ ⏳ מקימים את ההוראה לחודשים הבאים` : 'אומת מול שרת נדרים ✓', d.id);
      }
      if (v.temporary) return log('⏳ נדרים רשמו עסקה זמנית (בלי מספר אישור מחברת האשראי) – לא נספרה עד שתחויב בפועל.');
      return log('⏳ נדרים דיווחו OK אבל העסקה עדיין לא מופיעה בהיסטוריה שלהם – לא נספרה. נבדוק שוב אוטומטית כל 5 דקות.');
    } catch (e) { r.meta._verifyError = e.message; if (attempt < 2) await new Promise(x => setTimeout(x, [2000, 6000][attempt])); }
  }
  return log('⏳ ממתין לאימות מול נדרים (שגיאת תקשורת: ' + String(r.meta._verifyError || '').slice(0, 80) + '). נבדוק שוב אוטומטית כל 5 דקות.');
});
// A monthly charge of a standing order, or a refusal of one, as Nedarim sends it to the institution's Webhook address
const plainMsg = v => String(v || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
const RECHARGE = (why, never) => `⚠ צריך לחייב מחדש – ${never ? 'החיוב הראשון של הוראת הקבע נדחה' : 'חיוב של הוראת הקבע נדחה'} בנדרים: ${String(why || 'סירוב').slice(0, 120).replace(/[.\s]+$/, '')}. התרומה נשארת בספירה; יש לפנות לתורם לעדכון אמצעי תשלום.`;
function kevaUpdate(d, b) {
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id); const refresh = () => { try { emit(c.id, 'refresh', { stats: stats(c, d.test), teams: teamStats(c, d.test) }); } catch { } };
  if (/^error$/i.test(String(b.Status || '').trim())) {
    const why = plainMsg(b.Message) || 'סירוב'; learnAmex(c, why);
    // never charged = no successful charge was ever recorded on this donation (whatever road counted it)
    const never = d.status === 'paid' && !/חויבה בהצלחה/.test(d.note || '') && String(b.IsFirstKevaTry ?? '1') !== '0';
    // The organisation's decision: a refused standing order stays on the count, clearly marked that it must be charged again.
    if (d.status === 'paid') db.prepare('UPDATE donations SET verified=0, note=? WHERE id=?').run(RECHARGE(why, never), d.id);
    API.event(d, 'recurring.failed', { reason: why, first_charge: never, at: new Date().toISOString() });
    return;
  }
  if (!String(b.TransactionId || '').trim()) return; // the "order was set up" notice of the institution Webhook: nothing was charged
  API.event(d, 'recurring.charged', { transaction_id: String(b.TransactionId).slice(0, 20), amount: Math.round((+b.Amount || 0) * 100) / 100 || null, charged_at: new Date().toISOString(), nedarim_time: b.TransactionTime ? String(b.TransactionTime).slice(0, 25) : null });
  if (d.status === 'failed' && /^✗ הוראת הקבע/.test(d.note || '')) { markPaid(d.id, { ref: d.ref, meta: { verified: 1, hk: true, restored: 1 }, amount: d.amount }); refresh(); }
  if (d.status === 'paid' || d.status === 'failed') db.prepare('UPDATE donations SET verified=1, note=? WHERE id=?').run(`הוראת הקבע חויבה בהצלחה בנדרים (עסקה ${String(b.TransactionId).slice(0, 12)}${b.TransactionTime ? ', ' + String(b.TransactionTime).slice(0, 16) : ''}) ✓`, d.id);
}
try {
  const back = db.prepare("SELECT id,campaign_id,note,test FROM donations WHERE provider='nedarim' AND monthly=1 AND status='failed' AND note LIKE '✗ הוראת הקבע לא חויבה%'").all();
  for (const d of back) { const why = String(d.note).replace(/^✗ הוראת הקבע לא חויבה:\s*/, '').replace(/\.? התרומה ירדה מהספירה[\s\S]*$/, '').trim(); db.prepare("UPDATE donations SET status='paid', verified=0, note=?, paid_at=COALESCE(paid_at, datetime('now')) WHERE id=?").run(RECHARGE(why, true), d.id); console.log('standing order restored to the count, marked for a new charge', d.id); }
} catch (e) { console.error('restore refused standing orders', e.message); }
// Nedarim's list of standing orders, kept for four minutes: the report is limited to 20 calls an hour
const KEVA_CACHE = new Map(); const KEVA_TTL = Math.max(200, +process.env.KEVA_TTL_MS || 240000);
async function kevaList(c, cfg) { const hit = KEVA_CACHE.get(c.id); if (hit && Date.now() - hit.at < KEVA_TTL) return hit.k; const k = await providers.nedarim.fetchKeva({ cfg }); KEVA_CACHE.set(c.id, { at: Date.now(), k }); return k; }
// the first month charged at once as a regular payment (not part of the order's history at Nedarim)
const hkFirstAmt = (d, mm) => !mm.hkFirst ? 0 : mm.hkFirstAmt !== undefined ? +mm.hkFirstAmt || 0 : Math.round((+d.amount || 0) / Math.max(1, +d.installments || 1));
// what Nedarim has on the order now, for the edit form: monthly sum, charges done and left, the next charge, the sum charged so far
app.get('/api/campaigns/:id/donations/:did/keva', auth, own, async (req, res) => {
  const d = db.prepare('SELECT * FROM donations WHERE id=? AND campaign_id=?').get(req.params.did, req.c.id); if (!d) return bad(res, 'not found', 404);
  const R = REC.of(await recEnsure(d)); if (!R) return bad(res, d.provider === 'nedarim' ? 'זו לא הוראת קבע של נדרים פלוס' : 'לתרומה הזו אין הוראת קבע אצל ספק הסליקה');
  const cfg = cfgFor(req.c, R.key); if (cfg.type !== R.key || !R.ready(cfg)) return bad(res, 'צריך ' + R.need);
  if (!R.caps.read) return bad(res, `${R.he} לא מאפשרת לקרוא את ההוראה דרך הממשק שלה`);
  try { const i = await R.info({ cfg, id: R.id, d, m: R.m }); const mm = R.m, first = hkFirstAmt(d, mm), months1 = Math.max(1, +d.installments || 1), perOld = (mm.kevaEdits || []).length ? +mm.kevaEdits[mm.kevaEdits.length - 1].to.per : Math.round((+d.amount || 0) / months1);
    if (i.left === undefined || (i.charged === undefined && i.success === undefined)) return bad(res, `${R.he} לא מחזירה כמה חיובים נעשו ונשארו, ולכן אי אפשר לשנות מכאן. אפשר לשנות את ההוראה במערכת של ${R.he}`);
    res.json({ ...i, charged: Math.round((i.charged !== undefined ? +i.charged : (+i.success || 0) * perOld) + first), done: (+i.success || 0) + (mm.hkFirst ? 1 : 0) }); } catch (e) { bad(res, `לא הצלחנו לקרוא את ההוראה ב${bw(R.key === 'nedarim' ? 'נדרים' : R.he)}: ` + e.message); }
});
// A standing order cancelled, frozen or switched back on from the donation's card (Nedarim's DeleteKeva / DisableKeva / EnableKevaNew).
// Cancelling counts the donation at what was really charged: what Nedarim charged on the order, plus the first month when it was
// charged at once as a regular payment. Nothing charged at all = the donation is cancelled and leaves the count. Freezing keeps the count.
// one road for every action on a standing order: the admin's buttons, an outside system through the API, and the daily check
// against Nedarim (req.nedInfo = what Nedarim already shows, so nothing is sent to Nedarim and only our side follows it)
const kevaRoute = async (req, res) => {
  const d = db.prepare('SELECT * FROM donations WHERE id=? AND campaign_id=?').get(req.params.did, req.c.id); if (!d) return bad(res, 'not found', 404);
  if (req.body && req.body.action === 'link') { // a standing order set up at Nedarim by hand, joined to the donation that counts it
    if (d.provider !== 'nedarim' || !d.monthly) return bad(res, 'אפשר לחבר הוראה רק לתרומה חודשית של נדרים פלוס');
    if (/^HK\d+$/.test(String(d.ref || ''))) return bad(res, 'לתרומה הזו כבר מחוברת הוראת קבע');
    const kid = String(req.body.kevaId || '').replace(/\D/g, ''); if (!kid) return bad(res, 'צריך את מספר ההוראה בנדרים');
    const cfgL = PV_(req.c.provider); if (cfgL.type !== 'nedarim' || !cfgL.apiPassword) return bad(res, 'צריך מפתח API של נדרים (ApiPassword) בהגדרות הסליקה של הקמפיין');
    const dup = db.prepare("SELECT id FROM donations WHERE provider='nedarim' AND ref=? AND id<>?").get('HK' + kid, d.id); if (dup) return bad(res, `ההוראה הזו כבר מחוברת לתרומה #${dup.id}`);
    let i; try { i = await providers.nedarim.kevaInfo({ cfg: cfgL, kevaId: kid }); } catch (e) { return bad(res, 'לא מצאנו את ההוראה בנדרים: ' + e.message); }
    if (i.status === 3) return bad(res, 'ההוראה הזו נמחקה בנדרים');
    actor(actorOf(req.user));
    const mmL = J(d.meta || '{}'), who = String(req.user.name || 'מנהל').slice(0, 40), day = new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
    mmL.kevaLinked = { at: new Date().toISOString(), by: who, kevaId: kid }; delete mmL.kevaOff;
    const rest = String(d.note || '').replace(KEVA_MISS_RE, '').trim(), cur = CSYM(req.c.currency);
    const note = `🔗 חוברה להוראת קבע #${kid} בנדרים ב-${day} (${who}): ${cur}${(+i.amount || 0).toLocaleString('he-IL')} לחודש${i.next ? ', החיוב הבא ' + i.next : ''}.` + (rest ? ' · ' + rest : '');
    db.prepare('UPDATE donations SET ref=?, meta=?, note=? WHERE id=?').run('HK' + kid, JSON.stringify(mmL), note.slice(0, 600), d.id);
    KEVA_CACHE.delete(req.c.id);
    logEvent('donation.keva', { cid: req.c.id, msg: `חיבור הוראת קבע #${d.id} (${kid}) · ${req.c.title}`, meta: { did: d.id, keva: kid, act: 'link', by: req.user.id } });
    return res.json({ ok: true, ...i });
  }
  const act = ['cancel', 'freeze', 'resume', 'edit'].includes(req.body && req.body.action) ? req.body.action : ''; if (!act) return bad(res, 'פעולה לא מוכרת');
  // the provider behind this standing order, and what its API can do (lib/recurring.js)
  const R = REC.of(req.nedInfo ? d : await recEnsure(d)); if (!R) return bad(res, d.provider === 'nedarim' ? 'זו לא הוראת קבע של נדרים פלוס' : 'לתרומה הזו אין הוראת קבע אצל ספק הסליקה', 422);
  const cfg = cfgFor(req.c, R.key); if (cfg.type !== R.key) return bad(res, 'הקמפיין עבר לספק סליקה אחר, ולכן אי אפשר לנהל מכאן את ההוראה הזו', 422);
  if (!R.ready(cfg)) return bad(res, (R.key === 'nedarim' ? 'כדי לבטל או להקפיא מכאן צריך ' : 'כדי לנהל את הוראת הקבע מכאן צריך ') + R.need, 422);
  const W = R.key === 'nedarim' ? 'נדרים' : R.he, mm = J(d.meta || '{}'), off = mm.kevaOff || null, kid = R.id;
  const no = what => bad(res, `${R.he} לא מאפשרת ${what} דרך הממשק שלה. אפשר לעשות את זה במערכת של ${R.he}${R.caps.cancel && act !== 'cancel' ? ', או לבטל את ההוראה מכאן' : ''}`, 422);
  if (act === 'freeze' && !R.caps.pause) return no('להקפיא הוראת קבע'); if (act === 'resume' && !R.caps.resume) return no('להפעיל מחדש הוראת קבע');
  if (act === 'cancel' && !R.caps.cancel) return no('לבטל הוראת קבע'); if (act === 'edit' && !(R.caps.read && (R.caps.amount || R.caps.left || R.caps.next))) return no('לשנות הוראת קבע');
  if (off && off.act === 'cancel') return bad(res, 'הוראת הקבע הזו כבר בוטלה');
  if (act === 'freeze' && off && off.act === 'freeze') return bad(res, 'הוראת הקבע כבר מוקפאת');
  if (act === 'resume' && !(off && off.act === 'freeze')) return bad(res, 'הוראת הקבע לא מוקפאת');
  let info = req.nedInfo || null;
  if (!info && R.caps.read) try { info = await R.info({ cfg, id: kid, d, m: mm }); } catch (e) { return bad(res, `לא הצלחנו לקרוא את ההוראה ב${bw(W)}: ` + e.message, 502); }
  const pend = e => { logEvent('donation.keva', { cid: req.c.id, msg: `${R.he}: ${act} הוראת קבע #${d.id} ממתין לאישור מנהל אצל ${R.he}`, meta: { did: d.id, act } }); return bad(res, e.message + '. ההוראה לא השתנתה עדיין; כשהפעולה תאושר היא תיקלט כאן בבדיקה הלילית', 202); };
  if (!info) info = { status: off && off.act === 'freeze' ? 2 : 1 }; // a provider that cannot be read: what is known here, and nothing more
  if (info.status === 3 && act !== 'cancel') return bad(res, `ההוראה כבר נמחקה ב${bw(W)}. אפשר לסמן אותה כמבוטלת`);
  const cur0 = CSYM(req.c.currency);
  if (act === 'edit') {
    // the monthly sum, the charges left and the next charge date; the donation is then counted as what was charged + what is left
    // what is not sent stays as Nedarim has it (an outside system may change only one thing)
    const b = req.body || {}, has = k => b[k] !== undefined && b[k] !== null && b[k] !== '', per = has('per') ? Math.round(+b.per || 0) : Math.round(info.amount), left = has('left') ? Math.round(+b.left || 0) : info.left, nx = String(b.next || '').trim();
    const months1 = Math.max(1, +d.installments || 1), perOld = (mm.kevaEdits || []).length ? +mm.kevaEdits[mm.kevaEdits.length - 1].to.per : Math.round((+d.amount || 0) / months1);
    // the donation is counted again from what the provider says was charged and is left: a provider that does not say, is not edited from here
    if (info.left === undefined || (info.charged === undefined && info.success === undefined)) return bad(res, `${R.he} לא מחזירה כמה חיובים נעשו ונשארו, ולכן אי אפשר לחשב מכאן את התרומה מחדש. אפשר לשנות את ההוראה במערכת של ${R.he}`, 422);
    if (info.charged === undefined) info = { ...info, charged: (+info.success || 0) * perOld };
    if (!req.nedInfo) { if (per !== Math.round(info.amount) && !R.caps.amount) return no('לשנות את הסכום החודשי'); if (left !== info.left && !R.caps.left) return no('לשנות את מספר החיובים'); if (nx && !R.caps.next) return no('לשנות את תאריך החיוב'); }
    if (!(per >= 1 && per <= 1e6)) return bad(res, 'נא להזין סכום חודשי');
    if (!(left >= 1 && left <= 120)) return bad(res, 'נא להזין כמה חיובים נשארו (1 עד 120). כדי לעצור לגמרי – ביטול הוראת הקבע');
    let next; if (nx) { const m = nx.match(/^(\d{4})-(\d{2})-(\d{2})$/) || []; const y = +m[1], mo = +m[2], dd = +m[3]; if (!y || dd > 28) return bad(res, 'יום החיוב יכול להיות 1 עד 28 בחודש'); const t = Date.UTC(y, mo - 1, dd); if (t < Date.now() - 864e5) return bad(res, 'תאריך החיוב הבא כבר עבר'); next = `${String(dd).padStart(2, '0')}/${String(mo).padStart(2, '0')}/${y}`; }
    const ch = {}; if (per !== Math.round(info.amount)) ch.amount = per; if (left !== info.left) ch.left = left; if (next) ch.next = next;
    if (req.nedInfo) { ch.amount = per; ch.left = left; } // the daily check: Nedarim already changed, here we follow
    if (!req.nedInfo) { if (!Object.keys(ch).length) return bad(res, 'לא שיניתם כלום');
    try { await R.edit({ cfg, id: kid, d, m: mm, ...ch }); } catch (e) { if (e.pending) return pend(e); return bad(res, `${W} לא עדכנו את ההוראה: ` + e.message.replace(/^[^:]{1,20}:\s*/, ''), 502); } }
    actor(actorOf(req.user));
    const first = hkFirstAmt(d, mm), charged = Math.max(0, Math.round((+info.charged || 0) + first)), done = (+info.success || 0) + (mm.hkFirst ? 1 : 0);
    if (mm.hkFirst) mm.hkFirstAmt = first; // kept: after the edit the donation's sum no longer tells what the first month was
    const amount = charged + per * left, months = done + left, day = new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' }), who = String(req.user.name || 'מנהל').slice(0, 40);
    mm.kevaEdits = [...(mm.kevaEdits || []), { at: new Date().toISOString(), by: who, from: { per: req.nedInfo ? perOld : Math.round(info.amount), left: req.nedInfo ? null : info.left, next: info.next, amount: d.amount }, to: { per, left, next: next || info.next, amount } }].slice(-20);
    const what = [ch.amount !== undefined ? `סכום חודשי ${cur0}${per.toLocaleString('he-IL')}` : '', ch.left !== undefined ? `${left} חיובים נשארו` : '', ch.next ? `חיוב הבא ${next}` : ''].filter(Boolean).join(', ');
    const shown0 = Math.max(+d.shown || 0, +d.amount || 0); // the totals people saw never go down: a lower order keeps what it showed
    db.prepare('UPDATE donations SET amount=?, installments=?, meta=?, shown=?, note=? WHERE id=?').run(amount, Math.max(1, months), JSON.stringify(mm), shown0 > amount ? shown0 : null, `✏️ הוראת הקבע עודכנה ב${bw(W)} ב-${day} (${who}): ${what}. נגבו עד עכשיו ${cur0}${charged.toLocaleString('he-IL')}; התרומה נספרת עכשיו ב-${cur0}${amount.toLocaleString('he-IL')}${shown0 > amount ? `; בדף הקמפיין ובמונים היא ממשיכה להופיע ב-${cur0}${shown0.toLocaleString('he-IL')}` : ''}.`, d.id);
    KEVA_CACHE.delete(req.c.id);
    logEvent('donation.keva', { cid: req.c.id, msg: `עריכת הוראת קבע #${d.id} (${kid}) · ${req.c.title}`, meta: { did: d.id, keva: kid, act, by: req.user.id, ch, amount } });
    console.log('nedarim keva action', d.id, JSON.stringify({ keva: kid, act, before: { amount: d.amount, months: d.installments }, nedarim: info, change: ch, after: { amount, months } }));
    emit(req.c.id, 'refresh', { stats: stats(req.c, d.test), teams: teamStats(req.c, d.test) });
    return res.json({ ok: true, amount, months, charged, per, left, next: next || info.next });
  }
  let r = { ok: true };
  if (!req.nedInfo && !(act === 'cancel' && info.status === 3)) { try { r = await R.act({ cfg, id: kid, d, m: mm, act: act === 'cancel' ? 'delete' : act }); } catch (e) { if (e.pending) return pend(e); return bad(res, `${W} לא ביצעו את הפעולה: ` + e.message.replace(/^[^:]{1,20}:\s*/, ''), 502); } }
  actor(actorOf(req.user));
  const cur = CSYM(req.c.currency), day = new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' }), who = String(req.user.name || 'מנהל').slice(0, 40), at = new Date().toISOString();
  const months0 = Math.max(1, +d.installments || 1), per = Math.round((+d.amount || 0) / months0);
  let out = { ok: true, status: d.status, amount: d.amount };
  if (act === 'freeze') { mm.kevaOff = { act: 'freeze', at, by: who };
    db.prepare('UPDATE donations SET meta=?, note=? WHERE id=?').run(JSON.stringify(mm), `⏸ הוראת הקבע הוקפאה ב${bw(W)} ב-${day} (${who}). לא ייגבו חיובים עד שתופעל שוב. התרומה נשארת בספירה.`, d.id); }
  else if (act === 'resume') { delete mm.kevaOff;
    db.prepare('UPDATE donations SET meta=?, note=? WHERE id=?').run(JSON.stringify(mm), `▶ הוראת הקבע הופעלה שוב ב${bw(W)} ב-${day} (${who})${r.next ? `. החיוב הבא: ${r.next}` : ''}.`, d.id); }
  else {
    const first = hkFirstAmt(d, mm), known = info.charged !== undefined || info.success !== undefined;
    const charged = Math.max(0, Math.round((info.charged !== undefined ? +info.charged : (+info.success || 0) * per) + first)), n = (+info.success || 0) + (mm.hkFirst ? 1 : 0);
    if (!known) { // the provider does not tell what was charged: the donation keeps its sum, and the note says to check the provider's report
      mm.kevaOff = { act: 'cancel', at, by: who, prevAmount: d.amount, prevMonths: months0, charged: null, charges: null, unknown: 1 };
      db.prepare("UPDATE donations SET meta=?, shown=?, note=? WHERE id=?").run(JSON.stringify(mm), Math.max(+d.shown || 0, +d.amount || 0), `🚫 הוראת הקבע בוטלה ב${bw(W)} ב-${day} (${who}). ${R.he} לא מחזירה כמה נגבה בפועל, ולכן התרומה נשארת בסכום ${cur}${(+d.amount).toLocaleString('he-IL')} עד שתעדכנו אותה לפי הדוח של ${R.he}.`, d.id);
      out = { ok: true, status: d.status, amount: d.amount, charged: null, charges: null };
    } else {
    mm.kevaOff = { act: 'cancel', at, by: who, prevAmount: d.amount, prevMonths: months0, charged, charges: n };
    if (charged > 0) {
      db.prepare("UPDATE donations SET amount=?, installments=?, meta=?, shown=?, note=? WHERE id=?").run(charged, Math.max(1, n), JSON.stringify(mm), Math.max(+d.shown || 0, +d.amount || 0) > charged ? Math.max(+d.shown || 0, +d.amount || 0) : null, `🚫 הוראת הקבע בוטלה ב${bw(W)} ב-${day} (${who}). נגבו בפועל ${cur}${charged.toLocaleString('he-IL')} (${n} ${n === 1 ? 'חיוב' : 'חיובים'}) מתוך ${cur}${(+d.amount).toLocaleString('he-IL')}. בדוחות התרומה נספרת ב-${cur}${charged.toLocaleString('he-IL')}; בדף הקמפיין ובמונים היא ממשיכה להופיע ב-${cur}${Math.max(+d.shown || 0, +d.amount || 0).toLocaleString('he-IL')}.`, d.id);
      out = { ok: true, status: d.status, amount: charged, charged, charges: n };
    } else {
      db.prepare("UPDATE donations SET status='cancelled', meta=?, shown=?, note=? WHERE id=?").run(JSON.stringify(mm), Math.max(+d.shown || 0, +d.amount || 0), `🚫 הוראת הקבע בוטלה ב${bw(W)} ב-${day} (${who}) לפני שנגבה בה חיוב. בדוחות היא לא נספרת (נגבו ${cur}0); בדף הקמפיין ובמונים היא ממשיכה להופיע ב-${cur}${Math.max(+d.shown || 0, +d.amount || 0).toLocaleString('he-IL')}.`, d.id);
      out = { ok: true, status: 'cancelled', amount: d.amount, charged: 0, charges: 0 };
    } }
  }
  KEVA_CACHE.delete(req.c.id);
  logEvent('donation.keva', { cid: req.c.id, msg: `${{ cancel: 'ביטול', freeze: 'הקפאה', resume: 'הפעלה' }[act]} הוראת קבע #${d.id} (${kid}) · ${req.c.title}`, meta: { did: d.id, keva: kid, act, by: req.user.id, ...out } });
  console.log('nedarim keva action', d.id, JSON.stringify({ keva: kid, act, before: { amount: d.amount, months: months0, status: d.status }, nedarim: info, after: out }));
  emit(req.c.id, 'refresh', { stats: stats(req.c, d.test), teams: teamStats(req.c, d.test) }); res.json(out);
};
app.post('/api/campaigns/:id/donations/:did/keva', auth, own, kevaRoute);
// the same road from code: { s: status, j: answer }
async function kevaDo(c, did, body, user, nedInfo) { const out = { s: 200, j: null }; const res = { status(x) { out.s = x; return this; }, json(b) { out.j = b; return this; }, set() { return this; } };
  await kevaRoute({ c, params: { did }, body: body || {}, user, nedInfo }, res); return out; }
// ---- the daily check against Nedarim: a standing order cancelled, frozen, switched back on or given a new monthly sum
// directly at Nedarim is followed here (history, reports, totals, and the API's messages). One order every few seconds.
async function kevaSync(c, o = {}) {
  // the main provider, and PayPal beside it when it has monthly gifts there
  const main = await kevaSync1(c, PV_(c.provider).type, o), extra = {};
  for (const t of EXTRA_TYPES) if (REC.A[t] && extraCfg(PV_(c.provider), t) && db.prepare("SELECT 1 FROM donations WHERE campaign_id=? AND provider=? AND monthly=1 AND status='paid' LIMIT 1").get(c.id, t)) extra[t] = await kevaSync1(c, t, o);
  return Object.keys(extra).length ? { ...main, extra } : main;
}
async function kevaSync1(c, type, { pause = 4000 } = {}) {
  const cfg = cfgFor(c, type), A = REC.A[cfg.type]; if (!A || !A.caps.read) return { skipped: 'provider cannot be read' }; if (!A.ready(cfg)) return { skipped: 'no api key' };
  if (A.findId) for (const d of db.prepare("SELECT * FROM donations WHERE campaign_id=? AND provider=? AND monthly=1 AND status='paid' ORDER BY id").all(c.id, cfg.type).filter(d => !REC.of(d)).slice(0, 200)) { await recEnsure(d); await new Promise(z => setTimeout(z, Math.min(pause, 1000))); }
  const W = A.key === 'nedarim' ? 'נדרים' : A.he, rows = db.prepare("SELECT * FROM donations WHERE campaign_id=? AND provider=? AND monthly=1 AND status='paid' ORDER BY id").all(c.id, cfg.type).filter(d => REC.of(d));
  const who = { name: `שינוי ישיר ב${bw(W)} (בדיקה יומית)`, id: null }, out = { checked: 0, changed: [], flagged: [], errors: 0 };
  for (const d of rows) {
    const mm = J(d.meta || '{}'), off = mm.kevaOff; if (off && off.act === 'cancel') continue;
    let i; try { i = await A.info({ cfg, id: REC.of(d).id, d, m: mm }); out.run = 0; } catch (e) { out.errors++; console.log('keva sync: could not read', d.id, e.message);
      if (/לא נמצאה/.test(e.message)) { out.notFound = (out.notFound || 0) + 1; out.run = 0; await new Promise(z => setTimeout(z, pause)); continue; } // Nedarim answered: just not this order
      out.run = (out.run || 0) + 1;
      // Nedarim not answering (or limiting us): stop for today rather than keep knocking; nothing was changed by a failed read
      if (out.run >= 5) { out.stopped = 'Nedarim did not answer 5 times in a row'; break; } await new Promise(z => setTimeout(z, pause)); continue; }
    out.checked++; let act = null, body = {};
    if (!i.status || i.ended) { await new Promise(z => setTimeout(z, pause)); continue; } // unknown, or every charge made: nothing to follow
    const doneAll = (+i.success || 0) + (mm.hkFirst ? 1 : 0) >= Math.max(1, +d.installments || 1);
    if (i.status === 3) act = doneAll ? null : 'cancel'; // every charge was made: the order ended, it was not cancelled
    else if (i.status === 2 && !(off && off.act === 'freeze')) act = 'freeze';
    else if (i.status === 1 && off && off.act === 'freeze') act = 'resume';
    else if (i.status === 1) { const edits = mm.kevaEdits || [], per = edits.length ? +edits[edits.length - 1].to.per : Math.round((+d.amount || 0) / Math.max(1, +d.installments || 1));
      if (i.amount !== undefined && Math.abs(Math.round(i.amount) - per) >= 1 && i.amount > 0 && i.left > 0 && (i.charged !== undefined || i.success !== undefined)) { act = 'edit'; body = { per: Math.round(i.amount), left: Math.max(1, i.left || 1) }; }
      else { const done = (+i.success || 0) + (mm.hkFirst ? 1 : 0), months = done + (+i.left || 0);
        // the number of charges at Nedarim is not the one counted here: said plainly, not changed by itself
        if (i.left > 0 && i.success !== undefined && months !== +d.installments && !/^⚠ מספר החיובים ב/.test(d.note || '')) { db.prepare('UPDATE donations SET note=? WHERE id=?').run(`⚠ מספר החיובים ב${bw(W)} (${months}: ${done} נעשו, ${i.left} נשארו) שונה ממה שנספר כאן (${d.installments}). כדאי לבדוק ב${bw(W)} ולעדכן בכרטיס ("שינוי סכום / חודשים / תאריך").` + (d.note ? ' · ' + d.note : ''), d.id); out.flagged.push(d.id); } } }
    if (act) { const r = await kevaDo(c, d.id, { action: act, ...body }, who, i); if (r.s === 200) out.changed.push({ id: d.id, act }); else console.log('keva sync: not applied', d.id, act, JSON.stringify(r.j)); }
    await new Promise(z => setTimeout(z, pause));
  }
  delete out.run; if (out.stopped) logEvent('donation.keva', { cid: c.id, level: 'warn', msg: `הבדיקה היומית מול ${W} נעצרה · ${c.title}: ${W} לא ענו (${out.checked} נבדקו)`, meta: out });
  if (out.changed.length || out.flagged.length) logEvent('donation.keva', { cid: c.id, msg: `בדיקה יומית מול ${W} · ${c.title}: ${out.changed.length} עודכנו, ${out.flagged.length} סומנו לבדיקה`, meta: out });
  console.log('keva sync', c.id, JSON.stringify(out)); return out;
}
app.post('/api/campaigns/:id/keva-sync', auth, own, async (req, res) => { try { res.json(await kevaSync(req.c, { pause: +req.query.pause >= 0 && req.user.role === 'admin' ? +req.query.pause : 1500 })); } catch (e) { bad(res, e.message); } });
// once a day at 03:30 Israel time, every campaign with standing orders at Nedarim
let kevaSyncDay = '';
setInterval(async () => { const now = new Date(), il = now.toLocaleString('sv-SE', { timeZone: 'Asia/Jerusalem' }), day = il.slice(0, 10), hm = il.slice(11, 16);
  if (hm < '03:30' || hm > '05:00' || kevaSyncDay === day) return; kevaSyncDay = day;
  // once a day even when the server restarts in the window (a deploy): the day it ran is kept in the event log
  if (db.prepare("SELECT 1 FROM events WHERE type='keva.sync' AND msg=? LIMIT 1").get(day)) return; logEvent('keva.sync', { msg: day });
  const kinds = Object.keys(REC.A).filter(k => REC.A[k].caps.read);
  for (const c of db.prepare(`SELECT DISTINCT c.* FROM campaigns c JOIN donations d ON d.campaign_id=c.id WHERE d.monthly=1 AND d.status='paid' AND d.provider IN (${kinds.map(() => '?').join(',')})`).all(...kinds)) { try { await kevaSync(c); } catch (e) { console.error('keva sync', c.id, e.message); } }
}, 5 * 60000).unref();
// Reconcile: pull Nedarim history and match it against our donations (missed callbacks, unverified rows)
async function reconcileNedarim(c) {
  const cfg = PV_(c.provider); if (cfg.type !== 'nedarim' || !cfg.apiPassword) throw new Error('סנכרון דורש נדרים פלוס עם ApiPassword');
  {
    // GetHistoryJson without LastId starts at the institution's very first charge, so the reading starts just below the
    // oldest of this campaign's charges from the last two weeks (ids rise with the charge time).
    const near = db.prepare("SELECT MIN(CAST(ref AS INTEGER)) m FROM donations WHERE campaign_id=? AND provider='nedarim' AND monthly=0 AND status='paid' AND ref GLOB '[0-9]*' AND created > datetime('now','-14 days')").get(c.id).m
      || db.prepare("SELECT MAX(CAST(ref AS INTEGER)) m FROM donations WHERE campaign_id=? AND provider='nedarim' AND monthly=0 AND status='paid' AND ref GLOB '[0-9]*'").get(c.id).m || 0;
    const rows = await providers.nedarim.fetchHistory({ cfg, lastId: near > 1 ? near - 1 : undefined, max: 2000 });
    const isCharge = x => !!String(x.Confirmation || '').trim() && +x.Amount > 0;
    const byRef = new Map(rows.map(x => [String(x.TransactionId), x]));
    let verified = 0, recovered = 0;
    for (const d of db.prepare("SELECT * FROM donations WHERE campaign_id=? AND provider='nedarim' AND test=0 AND monthly=0 AND (status='pending' OR verified=0) AND created > datetime('now','-14 days')").all(c.id)) {
      let rec = d.ref && byRef.get(String(d.ref)); if (rec && !isCharge(rec)) rec = null;
      if (!rec && d.status === 'pending') { // match a missed callback by phone+amount within 2h
        const ph = String(d.phone || '').replace(/\D/g, '').slice(-9); const t0 = new Date(d.created + 'Z').getTime();
        rec = rows.find(x => isCharge(x) && Math.abs(+x.Amount - d.amount) <= 1 && String(x.Phone || '').replace(/\D/g, '').slice(-9) === ph && ph && Math.abs(new Date(x.TransactionTime).getTime() - t0) < 2 * 3600e3 && !db.prepare("SELECT 1 FROM donations WHERE ref=? AND status='paid'").get(String(x.TransactionId)));
        if (rec) recovered++;
      }
      if (!rec) continue;
      if (d.status !== 'paid') markPaid(d.id, { ref: String(rec.TransactionId), meta: { fromHistory: rec, verified: 1 }, amount: Math.round(+rec.Amount) });
      db.prepare("UPDATE donations SET verified=1, note='אומת מול שרת נדרים ✓ (סנכרון)', ref=COALESCE(NULLIF(ref,''),?) WHERE id=?").run(String(rec.TransactionId), d.id); verified++;
    }
    // Standing orders: Nedarim does not always call us back when an order is only registered (the first charge may be days away),
    // so a pending monthly donation is looked up in Nedarim's own list of standing orders. It is counted only on a full match:
    // same phone, same monthly sum, registered within two days of the attempt, and not already used by another donation.
    let hk = 0;
    // a pending donation the donor finished later in another donation is not matched to an order: the order is that one's (#1337 / #1342)
    const pend = db.prepare(`SELECT * FROM donations d WHERE campaign_id=? AND provider='nedarim' AND test=0 AND monthly=1 AND status='pending' AND created > datetime('now','-14 days') AND NOT ${DONE_LATER}`).all(c.id);
    const live = db.prepare("SELECT id,ref,note,amount,installments,status,test,meta FROM donations WHERE campaign_id=? AND provider='nedarim' AND test=0 AND monthly=1 AND ref!='' AND (status='paid' OR (status='failed' AND note LIKE '✗ הוראת הקבע%')) AND created > datetime('now','-70 days')").all(c.id);
    let hkBad = 0;
    if (pend.length || live.length) {
      try {
        const k = await kevaList(c, cfg);
        console.log('nedarim keva list', c.id, JSON.stringify({ action: k.action, rows: k.rows.length, keys: Object.keys(k.rows[0] || {}).slice(0, 40) }));
        const when = v => { const s = String(v || ''); let m = s.match(/(\d{1,2})[\/.](\d{1,2})[\/.](\d{4})(?:\D+(\d{1,2}):(\d{2}))?/); if (m) return Date.UTC(+m[3], +m[2] - 1, +m[1], +(m[4] || 12), +(m[5] || 0)); m = s.match(/(\d{4})-(\d{2})-(\d{2})(?:\D(\d{2}):(\d{2}))?/); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 12), +(m[5] || 0)) : 0; };
        for (const d of pend) {
          const ph = String(d.phone || '').replace(/\D/g, '').slice(-9); if (ph.length < 9) continue;
          const per = Math.round(d.amount / Math.max(1, d.installments || 1)), t0 = new Date(String(d.created).replace(' ', 'T') + 'Z').getTime();
          for (const x of k.rows) {
            const ent = Object.entries(x || {});
            if (!ent.some(([, v]) => String(v ?? '').replace(/\D/g, '').slice(-9) === ph)) continue;
            if (!ent.some(([key, v]) => /amount|sum|sc?h?um/i.test(key) && Math.abs(+v - per) <= 1)) continue;
            const id = String(x.KevaId || x.KevaID || x.ID || x.Id || x.id || ''); if (!id) continue;
            if (db.prepare("SELECT 1 FROM donations WHERE campaign_id=? AND status='paid' AND ref IN (?,?)").get(c.id, id, 'HK' + id)) continue;
            // an order already named on another donation (a first month charged at once, its order number still on its way to the reference)
            if (db.prepare("SELECT 1 FROM donations WHERE campaign_id=? AND id<>? AND status='paid' AND (note LIKE ? OR meta LIKE ?)").get(c.id, d.id, `%מזהה ${id})%`, `%"${id}"%`)) continue;
            const dates = ent.map(([, v]) => when(v)).filter(Boolean), near = dates.some(t => Math.abs(t - t0) < 2 * 86400e3);
            if (!near) { db.prepare("UPDATE donations SET note=? WHERE id=? AND status='pending'").run(`נמצאה בנדרים הוראת קבע עם אותו טלפון וסכום (מזהה ${id}), אבל בלי תאריך תואם. אם זו ההוראה – סמנו את התרומה כשולמה.`, d.id); continue; }
            markPaid(d.id, { ref: 'HK' + id, meta: { verified: 1, hk: true, fromKevaList: 1 }, amount: d.amount });
            db.prepare('UPDATE donations SET verified=1, note=? WHERE id=?').run(`הוראת קבע נמצאה ברשימת הוראות הקבע של נדרים (מזהה ${id}) ✓`, d.id); hk++; console.log('nedarim keva matched', d.id, id); break;
          }
        }
        // a standing order that was counted, and Nedarim now reports a refusal on it (or it was switched off): warn, do not hide
        const byId = new Map(k.rows.map(x => [String(x.KevaId || x.KevaID || x.ID || ''), x]));
        for (const d of live) {
          const x = byId.get(String(d.ref).replace(/^HK/, '')); if (!x) continue;
          if (J(d.meta || '{}').kevaOff) continue; // cancelled or frozen from here on purpose: no warning about an order that is off
          const err = String(x.ErrorText || '').trim(), off = x.Enabled === false || /^(0|false|לא|no)$/i.test(String(x.Enabled ?? '').trim());
          const never = !(+x.Success > 0) && !J(d.meta || '{}').hkFirst; // a first month charged at once is a charge
          if (d.status === 'failed') { if (!err && !off) { markPaid(d.id, { ref: d.ref, meta: { verified: 1, hk: true, restored: 1 }, amount: d.amount }); db.prepare('UPDATE donations SET verified=1, note=? WHERE id=?').run('הוראת הקבע חזרה לפעול בנדרים ✓', d.id); console.log('nedarim keva restored', d.id, d.ref); } continue; }
          if (err) learnAmex(c, err);
          if (err && never) { // set up, never charged, and the card was refused: stays counted, marked for a new charge
            // "the charge day passed" is not a refusal: Nedarim set the first charge on a day already gone and has not tried the card yet
            hkBad++; const w = /יום החיוב עבר/.test(err) ? '⏳ הוראת הקבע עוד לא חויבה: יום החיוב שנדרים קבעו עבר עוד לפני שההוראה הוקמה, והכרטיס עוד לא נוסה. רובוט הגבייה של נדרים (רץ כל כ-3 שעות) יחייב אותה בהרצה הבאה, או מיד בלחיצה על "שדר" בנדרים. התרומה נשארת בספירה.' : RECHARGE(err, true); if (d.note !== w) { db.prepare('UPDATE donations SET verified=0, note=? WHERE id=?').run(w, d.id); console.log('nedarim keva needs a new charge', d.id, JSON.stringify({ keva: d.ref, ErrorText: err.slice(0, 120), Success: x.Success, NextDate: x.NextDate })); } continue;
          }
          if (!err && !off && +x.Success > 0 && /^(⏳ הוראת קבע הוקמה|⏳ הוראת הקבע עוד לא חויבה|⚠ צריך לחייב מחדש)/.test(d.note || '')) { db.prepare('UPDATE donations SET verified=1, note=? WHERE id=?').run(`הוראת הקבע חויבה בהצלחה בנדרים (${x.Success} חיובים עד כה) ✓`, d.id); continue; }
          const warn = err || off ? `⚠ הוראת הקבע בנדרים ${off ? 'אינה פעילה' : 'נתקלה בסירוב'}${err ? ': ' + err.slice(0, 120) : ''}. החיוב לא עבר – בדקו בנדרים פלוס.` : '';
          if (warn) { hkBad++; if (d.note !== warn) { db.prepare('UPDATE donations SET note=?, verified=0 WHERE id=?').run(warn, d.id); console.log('nedarim keva problem', d.id, JSON.stringify({ keva: d.ref, ErrorText: err.slice(0, 120), Enabled: x.Enabled, Success: x.Success, Itra: x.Itra, NextDate: x.NextDate })); } }
          else if (/^⚠ הוראת הקבע בנדרים/.test(d.note || '')) db.prepare('UPDATE donations SET note=?, verified=1 WHERE id=?').run('הוראת הקבע חזרה לפעול בנדרים ✓', d.id);
        }
      } catch (e) { console.error('nedarim keva', c.id, e.message); }
    }
    let cancelled = 0;
    for (const d of db.prepare("SELECT id,ref,amount,test FROM donations WHERE campaign_id=? AND provider='nedarim' AND test=0 AND monthly=0 AND status='paid' AND ref!='' AND created > datetime('now','-14 days')").all(c.id)) {
      const rec = byRef.get(String(d.ref)); if (!rec || !(+rec.Amount === 0) || d.amount <= 0) continue;
      db.prepare("UPDATE donations SET status='failed', verified=0, note=? WHERE id=?").run('✗ העסקה בוטלה בנדרים פלוס – התרומה ירדה מהספירה.', d.id); cancelled++;
      try { emit(c.id, 'refresh', { stats: stats(c, d.test), teams: teamStats(c, d.test) }); } catch { } console.log('nedarim charge cancelled', d.id, d.ref);
    }
    let refunded = 0;
    for (const x of rows.filter(x => +x.Amount < 0)) {
      const m = String(x.Comments || '').match(/זיכוי עסקה:?\s*(\d+)/); if (!m) continue;
      const d = db.prepare("SELECT id,amount,status,note,test FROM donations WHERE campaign_id=? AND provider='nedarim' AND ref=?").get(c.id, m[1]); if (!d || d.status !== 'paid') continue;
      const back = Math.abs(+x.Amount);
      if (back >= d.amount - 1) { db.prepare("UPDATE donations SET status='failed', verified=0, note=? WHERE id=?").run(`✗ התרומה זוכתה בנדרים פלוס (₪${back}) – ירדה מהספירה.`, d.id); refunded++; try { emit(c.id, 'refresh', { stats: stats(c, d.test), teams: teamStats(c, d.test) }); } catch { } console.log('nedarim refund', d.id, m[1]); }
      else if (!/זיכוי חלקי/.test(d.note || '')) db.prepare('UPDATE donations SET note=? WHERE id=?').run(`⚠ זיכוי חלקי בנדרים פלוס: ₪${back} מתוך ₪${d.amount}. עדכנו את הסכום ידנית אם צריך.`, d.id);
    }
    return { ok: true, pulled: rows.length, verified, recovered, hk, hkBad, cancelled, refunded };
  }
}
async function provTest(c, req) {
  const res = { json: o => o };
  const cfg = PV_(c.provider); const t = cfg.type || 'test';
  try {
    if (t === 'test') return res.json({ ok: true, msg: 'מצב בדיקה – אין ספק אמיתי' });
    if (t === 'nedarim') {
      if (!cfg.mosadId || !cfg.apiValid) return res.json({ ok: false, msg: 'חסר מספר מוסד או ApiValid' });
      if (!cfg.apiPassword) return res.json({ ok: true, msg: 'מספר מוסד ו-ApiValid הוזנו. בלי ApiPassword אי אפשר לבדוק את החיבור מראש – מומלץ להוסיף.' });
      const rows = await providers.nedarim.fetchHistory({ cfg, max: 3 });
      return res.json({ ok: true, msg: `החיבור לנדרים עובד (מוסד ${cfg.mosadId}). נמצאו ${rows.length} עסקאות אחרונות בהיסטוריה.` });
    }
    if (t === 'meshulam') {
      if (!cfg.pageCode || !cfg.userId) return res.json({ ok: false, msg: 'חסר Page code או User ID' });
      try { await providers.meshulam.start({ base: base(req), donation: { id: 0, amount: 1, name: 'בדיקה', phone: '', email: '', installments: 1, token: 'test' }, campaign: c, cfg }); return res.json({ ok: true, msg: 'Grow יצר דף תשלום בהצלחה – המזהים נכונים.' }); } catch (e) { return res.json({ ok: false, msg: e.message }); }
    }
    if (t === 'paypal') {
      if (!cfg.clientId || !cfg.secret) return res.json({ ok: false, msg: 'חסר Client ID או Secret' });
      const host = String(cfg.sandbox) === 'true' ? 'api-m.sandbox.paypal.com' : 'api-m.paypal.com';
      const https = require('https'); const auth = Buffer.from(cfg.clientId + ':' + cfg.secret).toString('base64');
      const r = await new Promise((resolve, reject) => { const q = https.request({ hostname: host, path: '/v1/oauth2/token', method: 'POST', headers: { Authorization: 'Basic ' + auth, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': 29 } }, rs => { let d = ''; rs.on('data', c => d += c); rs.on('end', () => resolve({ status: rs.statusCode, body: d })); }); q.on('error', reject); q.write('grant_type=client_credentials'); q.end(); });
      return res.json({ ok: r.status === 200, msg: r.status === 200 ? 'PayPal אישר את המפתחות.' : 'PayPal דחה את המפתחות (' + r.status + ')' });
    }
    if (providers[t]?.gateway) { try { return await providers[t].ping(cfg); } catch (e) { return { ok: false, msg: e.message }; } }
    if (t === 'sumit') {
      if (!cfg.companyId || !cfg.apiKey) return res.json({ ok: false, msg: 'חסר מספר חברה או מפתח API' });
      try { await sumit.ping(cfg); return res.json({ ok: true, msg: `SUMIT אישר את המפתחות (חברה ${cfg.companyId}).` }); } catch (e) { return res.json({ ok: false, msg: e.message }); }
    }
    if (t === 'link') { const ok = /^https:\/\//.test(cfg.url || ''); return res.json({ ok, msg: ok ? 'הקישור תקין. זכרו: אישור התרומות ידני.' : 'הקישור חייב להתחיל ב-https://' }); }
    return { ok: false, msg: 'ספק לא מוכר' };
  } catch (e) { return { ok: false, msg: e.message }; }
}
app.post('/api/campaigns/:id/provider/test', auth, own, limit(10, 60000), async (req, res) => res.json(await provTest(req.c, req)));

// ---------- super-admin: full health check of one campaign ----------
const selfGet = pth => new Promise(resolve => { const t0 = Date.now(); const q = require('http').get({ host: '127.0.0.1', port: process.env.PORT || 3000, path: pth, headers: { 'User-Agent': 'GiveIL-health' } }, r => { let n = 0; r.on('data', d => n += d.length); r.on('end', () => resolve({ status: r.statusCode, ms: Date.now() - t0, bytes: n })); }); q.on('error', e => resolve({ status: 0, ms: Date.now() - t0, err: e.message })); q.setTimeout(8000, () => q.destroy(new Error('timeout'))); });
app.get('/api/admin/campaigns/:id/health', auth, adm, async (req, res) => {
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(req.params.id); if (!c) return bad(res, 'not found', 404);
  const q1 = (sql, ...p) => db.prepare(sql).get(...p); const st = J(c.settings), prov = PV_(c.provider), type = prov.type || 'test';
  const u = q1('SELECT id,email,name,phone,org_name,org,org_verified,email_verified,plan_until,blocked,last_seen FROM users WHERE id=?', c.user_id) || {};
  const ct = q1('SELECT id,status,created FROM contracts WHERE user_id=? ORDER BY id DESC LIMIT 1', c.user_id);
  const test = isTest(c), live = c.status === 'live' && !isEnded(c), ended = isEnded(c);
  const G = []; const add = (group, label, state, detail = '', fix = null) => { let g = G.find(x => x.group === group); if (!g) G.push(g = { group, items: [] }); g.items.push({ label, state, detail, fix }); };
  const fmtD = d => d ? d.replace('T', ' ').slice(0, 16) : '—';
  // page
  const [pg, ap, sc] = await Promise.all([selfGet('/c/' + encodeURIComponent(c.slug)), selfGet('/api/c/' + encodeURIComponent(c.slug)), selfGet('/c/' + encodeURIComponent(c.slug) + '/screen')]);
  const P = 'דף הקמפיין';
  { const so = st.seo || {}, pub = ['live', 'ended'].includes(c.status) && !st.offAir;
    add(P, 'בגוגל', !pub ? 'ok' : so.state === 'indexed' ? 'ok' : so.state === 'error' ? 'bad' : 'warn', !pub ? 'לא מתפרסם (הקמפיין לא באוויר)' : seoLabel(so)); }
  add(P, 'הדף נטען', pg.status === 200 ? (pg.ms > 2000 ? 'warn' : 'ok') : 'bad', pg.status === 200 ? `${pg.ms}ms` : `שגיאה ${pg.status || pg.err}`);
  add(P, 'נתוני הדף (API)', ap.status === 200 ? (ap.ms > 1500 ? 'warn' : 'ok') : 'bad', ap.status === 200 ? `${ap.ms}ms` : `שגיאה ${ap.status || ap.err}`);
  add(P, 'מסך אירוע', sc.status === 200 ? 'ok' : 'bad', sc.status === 200 ? 'תקין' : `שגיאה ${sc.status || sc.err}`);
  add(P, 'סטטוס', st.adminPaused ? 'bad' : ended ? 'off' : live ? 'ok' : 'warn', st.adminPaused ? '⏸ מושהה ע״י מנהל – אי אפשר לתרום' : ended ? 'הסתיים' : live ? 'באוויר' : 'במצב בדיקה', st.adminPaused ? 'unpause' : null);
  const endU = c.end_at ? ilToUtc(c.end_at) : null, startU = c.start_at ? ilToUtc(c.start_at) : null;
  add(P, 'תאריכים', !c.end_at ? 'warn' : (startU && endU && startU >= endU) ? 'bad' : 'ok', `התחלה ${fmtD(c.start_at)} · סיום ${fmtD(c.end_at)}${!c.end_at ? ' – אין תאריך סיום' : ''}${startU && endU && startU >= endU ? ' – הסיום לפני ההתחלה!' : ''}`);
  const lv = db.prepare('SELECT amount,stock FROM levels WHERE campaign_id=?').all(c.id);
  add(P, 'כפתורי תרומה', lv.length ? 'ok' : 'bad', lv.length ? `${lv.length} רמות` : 'אין אף כפתור תרומה');
  add(P, 'יעד, סיפור ותמונה', c.goal > 0 && (c.story || c.cover) ? 'ok' : 'warn', `יעד ${c.goal}${c.story ? ' · יש סיפור' : ' · אין סיפור'}${c.cover ? ' · יש תמונה' : ' · אין תמונה'}`);
  // payments
  const S = 'סליקה'; const pdef = providers[type];
  add(S, 'ספק סליקה', type === 'test' ? (live ? 'bad' : 'warn') : 'ok', pdef ? pdef.label.split('(')[0].trim() : type);
  if (type !== 'test' && pdef) { const miss = (pdef.fields || []).filter(f => !/sandbox|group/i.test(f.k) && !prov[f.k] && !(f.secret && prov._hasSecret)).map(f => f.k); add(S, 'פרטי הספק מלאים', miss.length ? 'bad' : 'ok', miss.length ? 'חסר: ' + miss.join(', ') : 'כל השדות הוזנו'); }
  if (type !== 'test') add(S, 'אישור GiveIL לחשבון', st.providerOk === provFp(prov) ? 'ok' : st.providerReview?.status === 'rejected' ? 'bad' : 'warn', st.providerOk === provFp(prov) ? 'אושר' : st.providerReview?.status === 'rejected' ? 'נדחה' : 'ממתין לאישור', st.providerOk === provFp(prov) ? null : 'approve');
  let pt = { ok: true, msg: 'מצב בדיקה' }; if (type !== 'test') { try { pt = await Promise.race([provTest(c, req), new Promise(r => setTimeout(() => r({ ok: false, msg: 'הספק לא ענה תוך 10 שניות' }), 10000))]); } catch (e) { pt = { ok: false, msg: e.message }; } }
  add(S, 'בדיקת חיבור חיה לספק', type === 'test' ? 'off' : pt.ok ? 'ok' : 'bad', pt.msg);
  const lastPaid = q1("SELECT MAX(paid_at) t, COUNT(*) n FROM donations WHERE campaign_id=? AND status='paid' AND test=?", c.id, test ? 1 : 0);
  add(S, 'תרומה אחרונה ששולמה', lastPaid.n ? 'ok' : live ? 'warn' : 'off', lastPaid.n ? `${fmtD(lastPaid.t)} (${lastPaid.n} תרומות${test ? ' בדיקה' : ''})` : 'עוד אין');
  const d24 = q1("SELECT SUM(status='paid') p, SUM(status='failed') f, SUM(status='pending' AND created<datetime('now','-1 hour')) s FROM donations WHERE campaign_id=? AND test=? AND created>=datetime('now','-1 day')", c.id, test ? 1 : 0);
  const fr = (d24.p || 0) + (d24.f || 0) ? Math.round(100 * (d24.f || 0) / ((d24.p || 0) + (d24.f || 0))) : 0;
  add(S, 'תשלומים שנכשלו (24 שעות)', fr > 30 ? 'bad' : fr > 10 ? 'warn' : 'ok', `${d24.f || 0} נכשלו · ${d24.p || 0} הצליחו${fr ? ` (${fr}% כישלון)` : ''}`);
  add(S, 'תקועות בהמתנה מעל שעה (24 שעות)', (d24.s || 0) > 20 ? 'warn' : 'ok', `${d24.s || 0} – לרוב תורמים שלא סיימו`);
  if (providers[type]?.gateway) { const uv = q1("SELECT COUNT(*) n FROM donations WHERE campaign_id=? AND status='paid' AND test=0 AND provider=? AND verified=0", c.id, type).n; add(S, 'תרומות שלא אומתו מול הספק', uv ? 'warn' : 'ok', uv ? `${uv} תרומות נספרו לפי הודעת הספק בלבד – כדאי להשוות לדוח של הספק` : 'כל התרומות אומתו'); }
  if (type === 'nedarim') { const nv = q1("SELECT COUNT(*) n FROM donations WHERE campaign_id=? AND status='paid' AND test=0 AND provider='nedarim' AND verified=0", c.id).n; add(S, 'אימות מול נדרים', nv ? 'warn' : 'ok', nv ? `${nv} תרומות עוד לא אומתו מול נדרים` : 'כל התרומות אומתו'); }
  if (live) { const lt = q1('SELECT COUNT(*) n FROM donations WHERE campaign_id=? AND test=1', c.id).n; if (lt) add(S, 'תרומות בדיקה שנשארו', 'warn', `${lt} תרומות בדיקה (לא נספרות בדף)`); }
  // messages
  const M = 'הודעות'; const kv = getKV('msg');
  add(M, 'מייל – חיבור בפלטפורמה', mail.enabled() ? 'ok' : 'bad', mail.enabled() ? (process.env.MAIL_FROM || 'מחובר') : 'שליחת מיילים לא מחוברת');
  add(M, 'מייל – פתוח לקמפיין', chAllowed(c, 'email') ? 'ok' : 'off', chAllowed(c, 'email') ? 'כן' : 'סגור', 'ch');
  for (const [k, l] of [['wa', 'וואטסאפ אוטומטי'], ['sms', 'SMS']]) { const al = chAllowed(c, k), rd = chReady(k); add(M, l, al && rd ? 'ok' : al && !rd ? 'bad' : 'off', al ? (rd ? `פתוח · ספק ${kv[k].type}` : 'פתוח לקמפיין אבל אין ספק מחובר בפלטפורמה') : rd ? 'הספק מחובר – סגור לקמפיין הזה' : 'לא מחובר', 'ch'); }
  add(M, 'תודה + הזמנה לשגרירים בוואטסאפ', waOn(c) ? 'ok' : 'off', waOn(c) ? 'פעיל' : st.waFlow === false ? 'כובה בהגדרות הקמפיין' : 'וואטסאפ אוטומטי לא פתוח');
  const lm = db.prepare('SELECT channel,audience,total,sent,failed,created FROM messages WHERE campaign_id=? ORDER BY id DESC LIMIT 5').all(c.id);
  const mf = lm.reduce((a, m) => a + (m.failed || 0), 0);
  add(M, 'שליחות אחרונות', mf ? 'warn' : lm.length ? 'ok' : 'off', lm.length ? lm.map(m => `${fmtD(m.created)} ${m.channel}: ${m.sent}/${m.total}${m.failed ? ` (${m.failed} נכשלו)` : ''}`).join(' · ') : 'עוד לא נשלחו הודעות');
  const mev = q1("SELECT COUNT(*) n FROM events WHERE campaign_id=? AND type LIKE 'mail.%' AND level IN ('warn','error') AND at>=datetime('now','-7 day')", c.id).n;
  if (mev) add(M, 'תקלות שליחה (7 ימים)', 'warn', `${mev} תקלות ביומן`);
  // owner
  const O = 'בעלים והסכם';
  add(O, 'חשבון הבעלים', u.blocked ? 'bad' : 'ok', `${u.org_name || u.org || ''} · ${u.email || ''}${u.blocked ? ' · 🚫 מושעה' : ''}`);
  add(O, 'מייל מאומת', u.email_verified ? 'ok' : 'warn', u.email_verified ? 'כן' : 'לא');
  add(O, 'הסכם', ct?.status === 'approved' ? 'ok' : !ct || ct.status === 'rejected' ? (live ? 'bad' : 'warn') : 'warn', ct ? ({ approved: 'אושר', pending: 'ממתין לאישור', rejected: 'נדחה' }[ct.status] || ct.status) : 'לא נחתם');
  add(O, 'תשלום לפלטפורמה', c.paid || planActive(u) ? 'ok' : live ? 'bad' : 'warn', c.paid ? 'הקמפיין שולם' : planActive(u) ? `מנוי עד ${u.plan_until}` : 'לא שולם', c.paid || planActive(u) ? null : 'paid');
  // ambassadors & data
  const A = 'שגרירים ונתונים';
  const tm = q1("SELECT COUNT(*) n, SUM(phone='' OR phone IS NULL) np FROM teams WHERE campaign_id=?", c.id);
  add(A, 'שגרירים', tm.n ? 'ok' : 'off', tm.n ? `${tm.n} שגרירים${tm.np ? ` · ${tm.np} בלי טלפון` : ''}` : 'אין שגרירים');
  const s1 = stats(c, test);
  const orphan = q1("SELECT COUNT(*) n FROM donations d WHERE d.campaign_id=? AND d.team_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM teams t WHERE t.id=d.team_id)", c.id).n;
  add(A, 'גויס', 'ok', `₪${Math.round(s1.total).toLocaleString('he-IL')} מתוך ₪${(c.goal || 0).toLocaleString('he-IL')} (${s1.pct}%) · ${s1.count} תרומות`);
  if (orphan) add(A, 'תרומות של שגרירים שנמחקו', 'warn', `${orphan} תרומות משויכות לשגריר שכבר לא קיים`);
  const unf = (() => { try { return recipients(c, 'unfinished', false).length; } catch { return 0; } })();
  add(A, 'התחילו ולא סיימו', unf ? 'warn' : 'ok', unf ? `${unf} תורמים – אפשר לשלוח תזכורת` : 'אין');
  // system
  const Y = 'מערכת';
  const er = q1("SELECT COUNT(*) n FROM events WHERE campaign_id=? AND level='error' AND at>=datetime('now','-1 day')", c.id).n;
  add(Y, 'שגיאות בקמפיין (24 שעות)', er ? 'bad' : 'ok', er ? `${er} שגיאות ביומן` : 'אין', er ? 'log' : null);
  let bk = ''; try { bk = fs.readdirSync(BK_DIR).filter(x => x.startsWith('hourly')).sort().pop() || ''; } catch { }
  const bkAge = bk ? (Date.now() - fs.statSync(path.join(BK_DIR, bk)).mtimeMs) / 36e5 : 99;
  add(Y, 'גיבוי אחרון', bkAge < 2 ? 'ok' : 'warn', bk ? `לפני ${bkAge < 1 ? Math.round(bkAge * 60) + ' דק׳' : bkAge.toFixed(1) + ' שעות'}` : 'אין גיבוי');
  add(Y, 'צופים עכשיו', 'ok', String((subs.get(c.id) || new Set()).size));
  const all = G.flatMap(g => g.items); const score = { bad: all.filter(i => i.state === 'bad').length, warn: all.filter(i => i.state === 'warn').length, ok: all.filter(i => i.state === 'ok').length };
  ev(req, 'admin.health', { cid: c.id, msg: `${c.title}: ${score.bad} תקלות, ${score.warn} אזהרות` });
  res.json({ at: new Date().toISOString(), campaign: { id: c.id, title: c.title, slug: c.slug, status: c.status, ended, paused: !!st.adminPaused, user_id: c.user_id, msg: { email: chAllowed(c, 'email'), wa: chAllowed(c, 'wa'), sms: chAllowed(c, 'sms') } }, owner: { id: u.id, name: u.name, email: u.email, phone: u.phone, org: u.org_name || u.org }, stats: s1, score, groups: G,
    events: db.prepare('SELECT id,at,type,level,msg FROM events WHERE campaign_id=? ORDER BY id DESC LIMIT 15').all(c.id) });
});
app.post('/api/campaigns/:id/reconcile', auth, own, async (req, res) => { try { res.json(await reconcileNedarim(req.c)); } catch (e) { bad(res, e.message, 502); } });
// every 10 minutes: reconcile live Nedarim campaigns that have unverified/pending donations in the last 2 days
setInterval(async () => {
  for (const c of db.prepare("SELECT c.* FROM campaigns c WHERE c.provider LIKE '%nedarim%' AND EXISTS(SELECT 1 FROM donations d WHERE d.campaign_id=c.id AND d.provider='nedarim' AND d.test=0 AND (d.status='pending' OR d.verified=0) AND d.created > datetime('now','-2 days'))").all()) {
    try { await reconcileNedarim(c); } catch (e) { console.error('reconcile', c.id, e.message); }
  }
}, 5 * 60000).unref();
// every 15 minutes: campaigns with a standing order from the last 3 days that the card company has not approved or charged yet
// (Nedarim's collection run is every 3 hours, and their list may be read 20 times an hour)
setInterval(async () => {
  for (const c of db.prepare("SELECT c.* FROM campaigns c WHERE c.provider LIKE '%nedarim%' AND EXISTS(SELECT 1 FROM donations d WHERE d.campaign_id=c.id AND d.provider='nedarim' AND d.test=0 AND d.monthly=1 AND d.status='paid' AND d.ref!='' AND (d.verified=0 OR d.note LIKE '⏳%') AND d.created > datetime('now','-3 days'))").all()) {
    try { await reconcileNedarim(c); } catch (e) { console.error('reconcile (15m)', c.id, e.message); }
  }
}, 15 * 60000).unref();
// once an hour: campaigns with counted Nedarim standing orders are checked for refusals
setInterval(async () => {
  for (const c of db.prepare("SELECT c.* FROM campaigns c WHERE c.provider LIKE '%nedarim%' AND EXISTS(SELECT 1 FROM donations d WHERE d.campaign_id=c.id AND d.provider='nedarim' AND d.test=0 AND d.monthly=1 AND d.status='paid' AND d.ref!='' AND d.created > datetime('now','-70 days'))").all()) {
    try { await reconcileNedarim(c); } catch (e) { console.error('reconcile (hourly)', c.id, e.message); }
  }
}, 60 * 60000).unref();
app.all('/pay/meshulam/webhook', (req, res) => {
  const b = { ...req.query, ...req.body }; const r = providers.meshulam.callback(b);
  // must match BOTH our id and the secret token; amount must equal what the donor asked for; a transaction id is required
  const d = r.donationId && r.token ? db.prepare('SELECT * FROM donations WHERE id=? AND token=?').get(r.donationId, String(r.token)) : null;
  if (!d) return res.status(404).send('no donation');
  res.send('OK'); if (d.status === 'paid') return;
  const log = (note) => db.prepare('UPDATE donations SET note=?, meta=? WHERE id=?').run(note, JSON.stringify({ ...r.meta, at: new Date().toISOString() }).slice(0, 4000), d.id);
  if (!r.paid) { db.prepare("UPDATE donations SET status='failed' WHERE id=? AND status='pending'").run(d.id); return log('משולם: העסקה לא אושרה'); }
  if (!r.ref) return log('⚠ אישור ללא מספר עסקה – לא נספר');
  const amt = +(b.sum || b.data?.sum || b.amount || b.data?.amount || 0);
  if (amt && Math.abs(amt - d.amount) > 1 && !(d.installments > 1 && Math.abs(amt * d.installments - d.amount) <= d.installments)) return log(`⚠ סכום לא תואם (משולם: ${amt}, בקשה: ${d.amount}) – לא נספר`);
  markPaid(d.id, { ref: r.ref, meta: { ...r.meta, verified: 1 } });
});
// a monthly PayPal gift: the donor approved the subscription at PayPal and comes back here. It is counted when PayPal
// reports the first payment; until then the thank-you page waits, and the check runs again a few times (then every 10 minutes for 3 days)
const PP_SUB_T = new Map();
function ppSubCheck(d, tries = 0) { const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id); if (!c) return Promise.resolve(false);
  return gwSettle(d, c, {}).catch(e => { console.log('paypal sub check', d.id, e.message); return false; }).then(ok => {
    const nd = db.prepare('SELECT status FROM donations WHERE id=?').get(d.id); if (!ok && nd && nd.status === 'pending' && tries < 4 && !PP_SUB_T.has(d.id)) {
      PP_SUB_T.set(d.id, setTimeout(() => { PP_SUB_T.delete(d.id); ppSubCheck(db.prepare('SELECT * FROM donations WHERE id=?').get(d.id), tries + 1); }, [20e3, 60e3, 180e3, 600e3][tries]).unref()); }
    return ok; }); }
app.get('/pay/paypal/sub/:token', async (req, res) => {
  const d = db.prepare('SELECT d.*, c.slug FROM donations d JOIN campaigns c ON c.id=d.campaign_id WHERE d.token=?').get(req.params.token); if (!d) return res.redirect('/');
  if (d.provider === 'paypal' && d.monthly && d.status === 'pending') {
    const sid = String(req.query.subscription_id || ''); if (!d.ref && /^I-[A-Z0-9]+$/i.test(sid)) db.prepare("UPDATE donations SET ref=? WHERE id=? AND ref=''").run(sid, d.id);
    await ppSubCheck(db.prepare('SELECT * FROM donations WHERE id=?').get(d.id)); }
  res.redirect(`/c/${d.slug}?thanks=${d.token}`); });
setInterval(() => { for (const d of db.prepare("SELECT * FROM donations WHERE provider='paypal' AND monthly=1 AND status='pending' AND ref LIKE 'I-%' AND created > datetime('now','-3 days') ORDER BY id LIMIT 100").all()) if (!PP_SUB_T.has(d.id)) ppSubCheck(d, 9); }, 10 * 60e3).unref();
app.post('/pay/paypal/capture', async (req, res) => {
  const { token, orderId } = req.body || {}; const d = db.prepare('SELECT * FROM donations WHERE token=?').get(token); if (!d) return bad(res, 'not found', 404);
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id);
  if (d.provider !== 'paypal' || (d.monthly && d.installments > 1)) return bad(res, 'not found', 404);
  // the PayPal settings of this campaign: its main provider, or PayPal added beside another one
  try { const r = await providers.paypal.capture({ cfg: cfgFor(c, 'paypal'), orderId }); if (!r.paid) return bad(res, 'התשלום לא הושלם');
    const cu = (((((r.meta || {}).purchase_units || [])[0] || {}).payments || {}).captures || [])[0]?.custom_id; if (cu && String(cu) !== String(d.id)) return bad(res, 'התשלום שייך לתרומה אחרת', 409);
    markPaid(d.id, { ref: r.ref, meta: { orderId, captured: r.ref }, amount: r.amount ? Math.round(r.amount) : undefined }); res.json({ ok: true }); } catch (e) { bad(res, e.message, 502); }
});
app.post('/pay/iframe-done/:token', (req, res) => { // Nedarim Plus iframe reports success via postMessage; server trusts callback, this only acknowledges
  const d = db.prepare('SELECT status FROM donations WHERE token=?').get(req.params.token); res.json({ status: d?.status || 'unknown' });
});

// ---------- messaging (SMS / WhatsApp lists) ----------
const recipients = (c, audience, byEmail = false, opts = {}) => {
  const test = isTest(c) ? 1 : 0; const seen = new Set(); const out = [];
  const push = r => { const ph = String(r.phone || '').replace(/\D/g, ''); const em = String(r.email || '').trim().toLowerCase(); const k = byEmail ? em : ph; if (byEmail ? !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em) : ph.length < 9) return; if (seen.has(k)) return; seen.add(k); out.push({ name: r.name, phone: ph, email: em, amount: r.amount || 0, link: r.link || '', did: r.did || undefined }); };
  if (audience === 'ambassadors') db.prepare('SELECT name,phone,email,slug FROM teams WHERE campaign_id=? ORDER BY pos,id').all(c.id).forEach(t => push({ ...t, link: '/c/' + c.slug + '/' + t.slug }));
  // standing orders that Nedarim refused on the first charge: still counted, and the link lets the donor give the same
  // gift again with another card; once that one is paid, it takes the place of the refused one (it is not counted twice)
  else if (audience === 'recharge') db.prepare(`SELECT id,name,phone,email,amount,monthly,installments,token FROM donations WHERE campaign_id=? AND test=? AND status='paid' AND note LIKE ? AND note NOT LIKE '%יום החיוב עבר%' ORDER BY id DESC`).all(c.id, test, RECHARGE_LIKE)
    .forEach(d => push({ ...d, did: d.id, amount: d.monthly && d.installments > 1 ? Math.round(d.amount / d.installments) : d.amount, link: '/r/' + d.token }));
  else if (audience === 'pending' || audience === 'unfinished' || audience === 'selected') {
    const ids = audience === 'selected' ? String(opts.ids || '').split(',').map(Number).filter(Boolean) : null;
    // someone already reminded leaves the waiting list; picking donations by hand can still reach them again
    db.prepare(`SELECT id,name,phone,email,amount,monthly,installments,token,status FROM donations d WHERE campaign_id=? AND test=? AND status IN ('pending','failed') ${ids ? '' : `AND reminded_at IS NULL AND NOT ${DONE_LATER}`} ${ids ? `AND id IN (${ids.map(() => '?').join(',') || 'NULL'})` : ''} ORDER BY id DESC`).all(c.id, test, ...(ids || []))
      .forEach(d => push({ ...d, did: d.id, amount: d.monthly && d.installments > 1 ? Math.round(d.amount / d.installments) : d.amount, link: '/r/' + d.token }));
  }
  else db.prepare("SELECT name,phone,email,amount FROM donations WHERE campaign_id=? AND status='paid' AND test=? ORDER BY id DESC").all(c.id, test).forEach(push);
  // ambassadors are the campaign's own volunteers, added by the organisation: every one of them can get a message
  // (their personal link, updates), without a marketing consent; only one who asked to be removed is left out.
  // Donors still need a consent
  // the same for a donor whose own standing order was refused: a message about their own payment is a service message
  if (audience === 'ambassadors' || audience === 'recharge') return test || opts.all ? out : out.filter(r => !optedOut(c.user_id, r));
  return test || opts.all ? out : out.filter(r => mktOk(c.user_id, r));
};
// a reminder went out: every unfinished attempt of that person in this campaign is marked, so the list is of people still to reach
function markReminded(c, rows) {
  const up = db.prepare("UPDATE donations SET reminded_at=datetime('now') WHERE campaign_id=? AND status IN ('pending','failed') AND reminded_at IS NULL AND (id=? OR (?!='' AND REPLACE(REPLACE(phone,'-',''),' ','')=?) OR (?!='' AND LOWER(email)=?))");
  for (const r of rows || []) { try { up.run(c.id, r.did || 0, r.phone || '', r.phone || '', r.email || '', r.email || ''); } catch { } }
}
// campaign email templates (settings.emails.{thanks,ambassador,update}) with defaults
function emailTpl(c, kind) {
  const s = J(c.settings); const e = (s.emails || {})[kind] || {}; const url = `${process.env.BASE_URL || ''}/c/${c.slug}`;
  const D = {
    thanks: { subject: 'תודה על התרומה לקמפיין "{campaign}"', title: 'תודה רבה, {name}! 💜', body: (s.thanks || 'התרומה שלך התקבלה.') + '\n\nסכום התרומה: ₪{amount}\nהקבלה תישלח על ידי העמותה דרך מערכת הסליקה.', btnText: 'שתפו את הקמפיין', btnUrl: url },
    ambassador: { subject: 'הקישור האישי שלך לקמפיין "{campaign}"', title: '{name}, הדף שלך מוכן 🚀', body: 'תודה שהצטרפת כשגריר/ה! זה הקישור האישי שלך – כל תרומה דרכו נזקפת לזכותך:\n{link}\n\nשתפו אותו עם חברים ומשפחה.', btnText: 'לדף האישי שלי', btnUrl: '{link}' },
    update: { subject: 'עדכון מהקמפיין "{campaign}"', title: 'עברנו ₪{raised}! תודה 🙏', body: 'תודה לכל מי שתרם ושיתף. אנחנו ממשיכים – עזרו לנו להגיע ליעד.', btnText: 'לדף הקמפיין', btnUrl: url }
  }[kind] || {};
  return { ...D, ...Object.fromEntries(Object.entries(e).filter(([, v]) => v !== '' && v != null)), image: e.image || '', color: e.color || c.color || '#7c5cff' };
}
function renderMail(c, kind, r, baseUrl, footer = '') {
  const t = emailTpl(c, kind); const f = x => fill(x || '', r, c, baseUrl);
  // a standing order: the thank-you says so in plain words (per month, months, the next charge), whatever the template says
  if (kind === 'thanks' && r && r.monthly) { const months = Math.max(1, +r.installments || 1), per = Math.round((+r.amount || 0) / months), cur = CSYM(c.currency), first = !!J(r.meta || '{}').hkFirst;
    const hk = [`🔁 הוראת קבע: ${cur}${per.toLocaleString('he-IL')} לחודש × ${months} חודשים${months > 1 ? ` (סה"כ ${cur}${(per * months).toLocaleString('he-IL')})` : ''}`, ...(first ? ['✓ החודש הראשון חויב היום', ...(months > 1 ? [`📅 החיוב הבא: ${hkNextDate(r.created)}`] : [])] : []), '🧾 על כל חיוב חודשי תישלח קבלה מנדרים פלוס'].join('\n');
    // the default text: the order replaces the one-sum line and the receipt line; a text of the campaign's own: the order is added at the end
    const b0 = String(t.body || ''), b1 = b0.replace(/\n\nסכום התרומה: ₪\{amount\}\nהקבלה תישלח על ידי העמותה דרך מערכת הסליקה\./, '\n\n' + hk);
    t.body = b1 !== b0 ? b1 : b0.replace(/\n?סכום התרומה: ₪\{amount\}/, '') + '\n\n' + hk; }
  const owner = db.prepare('SELECT org_name, org FROM users WHERE id=?').get(c.user_id) || {};
  return { subject: f(t.subject), html: mail.template({ title: f(t.title), body: f(t.body), image: t.image, btnText: f(t.btnText), btnUrl: f(t.btnUrl), color: t.color, logo: c.logo ? (baseUrl + c.logo) : '', org: (J(c.settings).org || {}).name || owner.org_name || owner.org || '', footer }) };
}
const fill = (tpl, r, c, baseUrl) => String(tpl).replace(/₪\{amount\}/g, r.amount ? CSYM(r.currency || c.currency) + '{amount}' : '₪{amount}').replace(/\{name\}/g, (r.name || '').split(' ')[0]).replace(/\{fullname\}/g, r.name || '').replace(/\{amount\}/g, r.amount ? String(r.amount) : '').replace(/\{link\}/g, baseUrl + (r.link || '/c/' + c.slug)).replace(/\{campaign\}/g, c.title).replace(/\{raised\}/g, String(stats(c, isTest(c)).total));
async function sendSms(cfg, phone, text) {
  const to = phone.startsWith('0') ? '+972' + phone.slice(1) : (phone.startsWith('+') ? phone : '+' + phone);
  if (cfg.type === 'twilio') {
    const body = form({ To: to, From: cfg.from, Body: text });
    const r = await new Promise((resolve, reject) => { const q = https.request({ hostname: 'api.twilio.com', path: `/2010-04-01/Accounts/${cfg.sid}/Messages.json`, method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(cfg.sid + ':' + cfg.token).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } }, res => { let d = ''; res.on('data', x => d += x); res.on('end', () => resolve({ s: res.statusCode, d })); }); q.on('error', reject); q.write(body); q.end(); });
    if (r.s >= 300) throw new Error('Twilio ' + r.s); return true;
  }
  if (cfg.type === 'mesergo') {
    // Meser Go (message.co.il): user name + token, approved sender name; StatusId 1 means accepted
    if (!cfg.user || !cfg.token || !cfg.from) throw new Error('מסר גו: חסרים שם משתמש, טוקן או שם שולח');
    const local = phone.startsWith('+972') ? '0' + phone.slice(4) : phone;
    const body = JSON.stringify({ Data: { Message: String(text).slice(0, 1000), Recipients: [{ Phone: local }], Settings: { Sender: cfg.from } } });
    const base = /^https:\/\//.test(process.env.MESERGO_BASE || '') ? new URL(process.env.MESERGO_BASE) : new URL('https://capi.mesergo.co.il');
    const r = await new Promise((resolve, reject) => { const q = https.request({ hostname: base.hostname, port: base.port || 443, path: '/api/v2/SMS/SendSms', method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(cfg.user + ':' + cfg.token).toString('base64'), 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) } }, res => { let d = ''; res.on('data', x => d += x); res.on('end', () => resolve({ s: res.statusCode, d })); }); q.on('error', reject); q.setTimeout(12000, () => q.destroy(new Error('timeout'))); q.write(body); q.end(); });
    let j = null; try { j = JSON.parse(r.d); } catch { }
    if (!j) throw new Error('מסר גו HTTP ' + r.s);
    if (j.StatusId !== 1) throw new Error(`מסר גו: ${j.StatusDescription || 'סירוב'} (${j.StatusId})`);
    return true;
  }
  if (cfg.type === 'http') {
    const url = String(cfg.url || '').replace('{phone}', encodeURIComponent(cfg.intl ? to : phone)).replace('{text}', encodeURIComponent(text));
    const r = await new Promise((resolve, reject) => { const u = new URL(url); const q = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: cfg.method === 'POST' ? 'POST' : 'GET' }, res => { let d = ''; res.on('data', x => d += x); res.on('end', () => resolve({ s: res.statusCode, d })); }); q.on('error', reject); q.end(); });
    if (r.s >= 300) throw new Error('HTTP ' + r.s); return true;
  }
  throw new Error('ספק SMS לא מוגדר');
}
const form = (o) => Object.entries(o).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
const getKV = k => J(db.prepare('SELECT v FROM kv WHERE k=?').get(k)?.v);
const setKV = (k, v) => db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v));
const mask = o => ({ ...o, token: o.token ? '••••' : '', secret: o.secret ? '••••' : '' });
app.get('/api/admin/msg', auth, adm, (_, res) => { const m = getKV('msg'); res.json({ sms: mask(m.sms || {}), wa: mask(m.wa || {}) }); });
app.put('/api/admin/msg', auth, adm, (req, res) => { const cur = getKV('msg'); const b = req.body || {}; const merge = (o = {}, n = {}) => { const x = { ...o, ...n }; if (n.token === '••••') x.token = o.token; if (n.secret === '••••') x.secret = o.secret; return x; }; setKV('msg', { sms: merge(cur.sms, b.sms), wa: merge(cur.wa, b.wa) }); res.json({ ok: true }); });
// platform support contact (shown as a help button everywhere)
app.get('/api/support', (_, res) => { const s = getKV('support'); if (!s.phone) s.phone = process.env.SUPPORT_PHONE || '0556674329'; const adm = s.phone ? null : db.prepare("SELECT phone FROM users WHERE role='admin' AND phone!='' ORDER BY id LIMIT 1").get(); res.json({ phone: s.phone || adm?.phone || '', email: s.email || process.env.ADMIN_EMAIL || '', text: s.text || 'שלום, אני צריך עזרה עם GiveIL' }); });
app.put('/api/admin/support', auth, adm, (req, res) => { const b = req.body || {}; setKV('support', { phone: String(b.phone || '').replace(/[^\d+]/g, '').slice(0, 20), email: String(b.email || '').slice(0, 120), text: String(b.text || '').slice(0, 200) }); res.json({ ok: true }); });
app.get('/api/campaigns/:id/unfinished', auth, own, (req, res) => {
  const test = isTest(req.c) ? 1 : 0; const list = recipients(req.c, 'unfinished', false);
  const all = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) s FROM donations d WHERE campaign_id=? AND test=? AND status IN ('pending','failed') AND NOT ${DONE_LATER}`).get(req.c.id, test);
  const later = db.prepare(`SELECT COUNT(*) n FROM donations d WHERE campaign_id=? AND test=? AND status IN ('pending','failed') AND ${DONE_LATER}`).get(req.c.id, test).n;
  const rec = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) s FROM donations WHERE campaign_id=? AND test=? AND status='paid' AND resumed_from IS NOT NULL").get(req.c.id, test);
  res.json({ n: all.n, sum: all.s, doneLater: later, reachable: list.length, reachableSum: list.reduce((a, r) => a + (r.amount || 0), 0), recovered: rec });
});
// a paid pack opens SMS for the campaign by itself and adds its messages to the allowance (once per payment)
function smsPackAdd(uid, cid, paymentId, price, qty, source = 'paid') {
  const c = cid ? db.prepare('SELECT * FROM campaigns WHERE id=?').get(cid) : null; uid = c ? c.user_id : uid; if (!uid) return false;
  if (paymentId && db.prepare('SELECT 1 FROM sms_packs WHERE payment_id=?').get(paymentId)) return true;
  // an organisation whose campaign we had opened by hand keeps its starting allowance
  const st = orgSms(uid); if (!st.packs && st.quota > 0) db.prepare("INSERT INTO sms_packs(user_id,campaign_id,qty,source,price) VALUES(?,?,?,'start',0)").run(uid, cid || null, st.quota);
  db.prepare('INSERT INTO sms_packs(user_id,campaign_id,qty,source,payment_id,price) VALUES(?,?,?,?,?,?)').run(uid, cid || null, Math.max(1, Math.round(+qty || pricing().smsPackQty)), source, paymentId || null, +price || 0);
  logEvent('sms.pack', { cid: cid || null, uid, msg: `חבילת SMS ${source === 'paid' ? 'נרכשה' : 'נוספה ידנית'}${c ? ' · ' + c.title : ''}` }); return true;
}
// what the organisation sees on every messaging screen: balance, this month's use, and the packs it can buy
const msgUsage = (uid, c) => { const p = pricing(), s = orgSms(uid), m = orgMail(uid); return { sms: { ...s, allowed: c ? chAllowed(c, 'sms') : s.open, ready: chReady('sms') }, mail: { sub: s.sub, cap: m.cap, used: m.used, left: m.left === Infinity ? null : m.left }, email: c ? { used: mailState(c).used, cap: p.mailCap } : null, wa: c ? { used: usedOf(c.id, 'wa').n } : null, packs: p.packs.map(x => ({ ...x, per: Math.round(x.price / x.qty * 1000) / 10 })), vat: p.vat, canBuy: billOn() && chReady('sms') && p.packs.length > 0, pack: { price: p.smsPack, qty: p.smsPackQty, vat: p.vat, canBuy: billOn() && chReady('sms') && p.smsPack > 0 } }; };
app.get('/api/campaigns/:id/usage', auth, own, (req, res) => res.json(msgUsage(req.c.user_id, req.c)));
app.get('/api/me/msg-usage', auth, (req, res) => res.json(msgUsage(req.user.oid || req.user.id, null)));
// platform view: what every campaign sent and what it cost
app.get('/api/admin/usage', auth, adm, (req, res) => {
  const p = pricing(); const days = Math.min(3650, Math.max(1, +req.query.days || 3650)), since = `-${days} day`;
  const sums = "COALESCE(SUM(CASE WHEN m.ch='email' THEN m.n END),0) email, COALESCE(SUM(CASE WHEN m.ch IN ('sms','smsm') THEN m.n END),0) sms, COALESCE(SUM(CASE WHEN m.ch IN ('sms','smsm') THEN m.units END),0) smsUnits, COALESCE(SUM(CASE WHEN m.ch='smsm' THEN m.units END),0) smsSub, COALESCE(SUM(CASE WHEN m.ch='wa' THEN m.n END),0) wa";
  const rows = db.prepare(`SELECT c.id, c.user_id, c.title, c.slug, c.status, c.settings, u.org_name, u.org, u.email AS owner, ${sums} FROM campaigns c JOIN users u ON u.id=c.user_id LEFT JOIN msg_usage m ON m.campaign_id=c.id AND m.day>=date('now', ?) GROUP BY c.id`).all(since);
  // the organisation's own mailing, and packs bought with no campaign, get a line of their own
  const orgRows = db.prepare(`SELECT u.id AS user_id, u.org_name, u.org, u.email AS owner, ${sums} FROM users u LEFT JOIN msg_usage m ON m.campaign_id=-u.id AND m.day>=date('now', ?) GROUP BY u.id`).all(since);
  const paidC = Object.fromEntries(db.prepare("SELECT campaign_id cid, COUNT(*) k, COALESCE(SUM(price),0) s FROM sms_packs WHERE source='paid' AND campaign_id IS NOT NULL AND created>=datetime('now', ?) GROUP BY campaign_id").all(since).map(x => [x.cid, x]));
  const paidU = Object.fromEntries(db.prepare("SELECT user_id uid, COUNT(*) k, COALESCE(SUM(price),0) s FROM sms_packs WHERE source='paid' AND campaign_id IS NULL AND created>=datetime('now', ?) GROUP BY user_id").all(since).map(x => [x.uid, x]));
  const net = v => p.vat === 'plus' ? v : v / 1.18, r2 = v => Math.round(v * 100) / 100; const cache = {}; const stOf = uid => cache[uid] || (cache[uid] = orgSms(uid));
  const line = (r, pk, extra) => { const st = stOf(r.user_id); return { ...extra, org: r.org_name || r.org || r.owner, email: r.email, sms: r.sms, smsUnits: r.smsUnits, smsSub: r.smsSub, wa: r.wa, sub: st.sub, monthLeft: st.monthLeft, monthQuota: st.monthQuota, quota: st.quota, left: st.packLeft, cost: r2(r.smsUnits * p.smsCost + r.email * p.mailCost), packs: pk.k, income: r2(net(pk.s)) }; };
  const list = [...rows.map(r => line(r, paidC[r.id] || { k: 0, s: 0 }, { id: r.id, title: r.title, slug: r.slug, status: r.status, smsOn: chAllowed(r, 'sms') })).filter(r => r.email || r.sms || r.wa || r.smsOn || r.packs),
    ...orgRows.map(r => line(r, paidU[r.user_id] || { k: 0, s: 0 }, { id: 0, uid: r.user_id, title: 'דיוור לכל התורמים', slug: '', status: '', smsOn: stOf(r.user_id).open })).filter(r => r.email || r.sms || r.packs)].sort((a, b) => b.cost - a.cost);
  const sum = k => r2(list.reduce((a, r) => a + r[k], 0));
  res.json({ pricing: { packs: p.packs.map(x => ({ ...x, net: r2(net(x.price)), cost: r2(x.qty * p.smsCost) })), subSmsQty: p.subSmsQty, subMailCap: p.subMailCap, smsCost: p.smsCost, mailCost: p.mailCost, smsPack: p.smsPack, smsPackQty: p.smsPackQty, mailCap: p.mailCap, vat: p.vat }, totals: { email: sum('email'), sms: sum('sms'), smsUnits: sum('smsUnits'), wa: sum('wa'), cost: sum('cost'), income: sum('income'), packs: sum('packs') }, list });
});
app.post('/api/admin/campaigns/:id/sms-pack', auth, admOnly, (req, res) => { const qty = Math.round(+req.body?.qty || 0); if (!(qty > 0 && qty <= 1000000)) return bad(res, 'כמה הודעות להוסיף?'); const c = db.prepare('SELECT id,user_id FROM campaigns WHERE id=?').get(+req.params.id); if (!c) return bad(res, 'not found', 404); smsPackAdd(c.user_id, c.id, null, 0, qty, 'admin'); ev(req, 'admin.sms', { cid: c.id, msg: `נוספו ${qty} הודעות SMS ידנית` }); res.json({ ok: true }); });
app.post('/api/admin/users/:id/sms-pack', auth, admOnly, (req, res) => { const qty = Math.round(+req.body?.qty || 0); if (!(qty > 0 && qty <= 1000000)) return bad(res, 'כמה הודעות להוסיף?'); if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(+req.params.id)) return bad(res, 'not found', 404); smsPackAdd(+req.params.id, null, null, 0, qty, 'admin'); res.json({ ok: true }); });
app.get('/api/campaigns/:id/auto-msg', auth, own, (req, res) => { const s = J(req.c.settings); res.json({ ...autoOf(req.c), smsDefault: AUTO_SMS0, ambDefaults: AMB_SMS0, smsName: smsName(req.c), shortName: String(s.shortName || ''), wa: s.waFlow !== false, channels: { email: { allowed: chAllowed(req.c, 'email'), ready: chReady('email') }, sms: { allowed: chAllowed(req.c, 'sms'), ready: chReady('sms') }, wa: { allowed: chAllowed(req.c, 'wa'), ready: chReady('wa') } } }); });
app.put('/api/campaigns/:id/auto-msg', auth, own, (req, res) => {
  const b = req.body || {}, s = J(req.c.settings), a = { ...(s.auto || {}) };
  if (['sms', 'ambWelcomeMail', 'ambDonMail', 'ambWelcomeSms', 'ambDonSms', 'wa'].some(k => b[k] === true) && needSender(res, req.c.user_id)) return;
  if (b.email !== undefined) a.email = !!b.email;
  if (b.sms !== undefined) { if (b.sms && !chAllowed(req.c, 'sms')) return bad(res, 'SMS לא פתוח לקמפיין הזה – פנו אלינו להפעלה'); a.sms = !!b.sms; }
  if (b.smsText !== undefined) { const t = String(b.smsText).replace(/\r/g, '').trim().slice(0, 400); if (!t || t === AUTO_SMS0) delete a.smsText; else a.smsText = t; }
  if (b.smsMin !== undefined) a.smsMin = Math.min(1000000, Math.max(0, Math.round(+b.smsMin || 0)));
  if (b.smsSkipMail !== undefined) a.smsSkipMail = !!b.smsSkipMail;
  for (const k of ['ambWelcomeMail', 'ambDonMail']) if (b[k] !== undefined) a[k] = !!b[k];
  for (const k of ['ambWelcomeSms', 'ambDonSms']) if (b[k] !== undefined) { if (b[k] && !chAllowed(req.c, 'sms')) return bad(res, 'SMS לא פתוח לקמפיין הזה – אפשר להפעיל חבילת SMS'); a[k] = !!b[k]; }
  for (const k of ['ambWelcomeSmsText', 'ambDonSmsText']) if (b[k] !== undefined) { const t = String(b[k]).replace(/\r/g, '').trim().slice(0, 400); if (!t || t === AMB_SMS0[k]) delete a[k]; else a[k] = t; }
  if (b.shortName !== undefined) { const n = String(b.shortName).replace(/\s+/g, ' ').trim().slice(0, 30); if (n) s.shortName = n; else delete s.shortName; }
  s.auto = a; if (b.wa !== undefined) s.waFlow = !!b.wa;
  db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify(s), req.c.id);
  logEvent('campaign.update', { uid: req.user.id, cid: req.c.id, msg: `הודעות אוטומטיות לתורם עודכנו · ${req.c.title}` });
  res.json({ ok: true, ...autoOf({ settings: JSON.stringify(s) }) });
});
app.get('/api/campaigns/:id/channels', auth, own, (req, res) => res.json(Object.fromEntries(['email', 'wa', 'sms'].map(ch => [ch, { allowed: chAllowed(req.c, ch), ready: chReady(ch) }]))));
// the platform owner checks the saved SMS connection with one real message to a number he types
app.post('/api/admin/msg/test', auth, adm, limit(8, 600000), async (req, res) => { const cfg = getKV('msg').sms || {}; if (!cfg.type) return bad(res, 'קודם בוחרים ספק SMS ושומרים'); const ph = String(req.body?.phone || '').replace(/[^\d+]/g, ''); if (ph.replace(/\D/g, '').length < 9) return bad(res, 'נא להזין מספר טלפון לבדיקה'); try { await sendSms(cfg, ph, 'הודעת בדיקה מ-GiveIL. החיבור עובד.'); res.json({ ok: true }); } catch (e) { res.json({ ok: false, error: String(e.message).slice(0, 160) }); } });
app.get('/api/msg-channels', auth, (_, res) => { const m = getKV('msg'); res.json({ sms: !!(m.sms && m.sms.type), wa: !!(m.wa && m.wa.type) }); });
app.get('/api/me/sms', auth, (req, res) => { const u = db.prepare('SELECT sms FROM users WHERE id=?').get(req.user.id); const c = J(u.sms); res.json({ ...c, token: c.token ? '••••' : '' }); });
app.put('/api/me/sms', auth, (req, res) => { const b = req.body || {}; const cur = J(db.prepare('SELECT sms FROM users WHERE id=?').get(req.user.id).sms); const next = { type: b.type || '', sid: b.sid || '', token: b.token && b.token !== '••••' ? b.token : cur.token || '', from: b.from || '', url: b.url || '', method: b.method || 'GET', intl: !!b.intl }; db.prepare('UPDATE users SET sms=? WHERE id=?').run(JSON.stringify(next), req.user.id); res.json({ ok: true }); });
const MSG_TESTS = new Map(); const msgTestGate = uid => { const now = Date.now(), a = (MSG_TESTS.get(uid) || []).filter(t => now - t < 600000); if (a.length >= 8) return false; a.push(now); MSG_TESTS.set(uid, a); return true; };
app.get('/api/campaigns/:id/recipients', auth, own, (req, res) => { const svc = SVC_AUD.has(String(req.query.audience || '')), sms = req.query.channel === 'sms';
  res.json(recipients(req.c, req.query.audience, req.query.channel === 'email', { ids: req.query.ids }).map(r => { const text = adText(req.c.user_id, r, sms ? fill(req.query.text || '', r, { ...req.c, title: smsName(req.c) }, bareUrl(base(req))) : fill(req.query.text || '', r, req.c, base(req)), svc); return { ...r, text, ...(sms ? { units: smsUnits(text) } : {}) }; })); });
app.get('/api/campaigns/:id/messages', auth, own, (req, res) => res.json(db.prepare('SELECT * FROM messages WHERE campaign_id=? ORDER BY id DESC LIMIT 50').all(req.c.id)));
app.post('/api/campaigns/:id/messages', auth, own, async (req, res) => {
  const b = req.body || {}; const text = String(b.text || '').trim().slice(0, 600); if (!text && b.channel !== 'email') return bad(res, 'טקסט');
  // a test goes to the sender only, written to the first person on the list (or a sample), so he sees exactly what they will get
  const test = !!b.test, SAMPLE = { name: 'ישראל ישראלי', amount: 180, link: '/c/' + req.c.slug };
  if (test && !msgTestGate(req.user.id)) return bad(res, 'נשלחו הרבה בדיקות ברצף, נסו שוב בעוד כמה דקות', 429);
  if (b.channel === 'email') {
    if (!chOn(req.c, 'email')) return bad(res, mail.enabled() ? 'שליחת מיילים לא פתוחה לקמפיין הזה – פנו אלינו' : 'שליחת מייל עדיין לא מופעלת במערכת');
    const list = recipients(req.c, b.audience, true, { ids: b.ids });
    const remind = ['unfinished', 'selected', 'pending', 'recharge'].includes(b.audience) && text;
    const foot = r => adFooter(req.c.user_id, r, b.audience === 'ambassadors' ? 'קיבלתם את ההודעה כי אתם שגרירים בקמפיין.' : 'קיבלתם את ההודעה כי אישרתם לקבל עדכונים.');
    const mkMail0 = r => remind ? { subject: `השלמת התרומה ל${req.c.title}`, html: mail.layout(`${(r.name || '').split(' ')[0] || 'שלום'}, נשאר רק עוד צעד קטן 💙`, `<p style="white-space:pre-line">${mail.esc(fill(text, r, req.c, base(req)).replace(base(req) + r.link, '').trim())}</p><p><a href="${base(req)}${r.link}" style="display:inline-block;background:#1c1917;color:#fff;padding:12px 22px;border-radius:12px;text-decoration:none;font-weight:700">להשלמת התרומה ←</a></p>`, foot(r)) } : renderMail(req.c, b.kind || 'update', r, base(req), foot(r));
    const mkMail = r => { const m = mkMail0(r); return { ...m, subject: adSubject(m.subject) }; };
    if (test) { if (!mail.enabled()) return bad(res, 'שליחת מייל עדיין לא מופעלת במערכת'); const r = { ...(list[0] || SAMPLE) }, { subject, html } = mkMail(r); const o = await mail.send({ to: req.user.email, subject: '[בדיקה] ' + subject, html }); return res.json({ ok: o.ok, test: true, to: req.user.email, as: r.name || '' }); }
    if (!list.length) return bad(res, 'אין נמענים עם אימייל שאישרו קבלת הודעות'); if (list.length > 2000) return bad(res, 'עד 2000 נמענים בשליחה אחת');
    if (needSender(res, req.c.user_id)) return;
    { const ms = mailState(req.c); if (list.length > ms.left) return bad(res, `הקמפיין הגיע לתקרת המיילים (${ms.cap.toLocaleString('he-IL')} לקמפיין, נשארו ${ms.left.toLocaleString('he-IL')}). פנו אלינו להגדלה`); }
    const m = db.prepare('INSERT INTO messages(campaign_id,user_id,channel,audience,text,total) VALUES(?,?,?,?,?,?)').run(req.c.id, req.user.id, 'email', b.audience || 'donors', text, list.length);
    ev(req, 'message.send', { cid: req.c.id, msg: `אימייל ל-${list.length} נמענים · ${req.c.title}` });
    res.json({ ok: true, queued: list.length });
    let sent = 0, failed = 0; const owner = db.prepare('SELECT email FROM users WHERE id=?').get(req.user.id) || {};
    for (const r of list) { try { const { subject, html } = mkMail(r); const o = await mailFor(req.c, { to: r.email, subject, html, replyTo: owner.email }); if (o.ok) { sent++; if (remind) markReminded(req.c, [r]); } else failed++; } catch { failed++; } await new Promise(x => setTimeout(x, 120)); }
    return db.prepare('UPDATE messages SET sent=?,failed=? WHERE id=?').run(sent, failed, m.lastInsertRowid);
  }
  const list = recipients(req.c, b.audience, false, { ids: b.ids }); if (!list.length && !test) return bad(res, b.audience === 'ambassadors' ? 'אין שגרירים עם מספר טלפון' : 'אין נמענים שאישרו קבלת הודעות');
  if (!test && needSender(res, req.c.user_id)) return;
  // SMS: links without https:// and the campaign's short name; to the campaign's own ambassadors (and standing orders to charge again) a service message
  const svc = SVC_AUD.has(String(b.audience || '')), sms = b.channel !== 'wa';
  const ad = r => adText(req.c.user_id, r, sms ? fill(text, r, { ...req.c, title: smsName(req.c) }, bareUrl(base(req))) : fill(text, r, req.c, base(req)), svc);
  const ch = b.channel === 'wa' ? 'wa' : 'sms'; const cfg = (getKV('msg')[ch]) || {}; if (!chAllowed(req.c, ch)) return bad(res, (ch === 'wa' ? 'וואטסאפ אוטומטי' : 'SMS') + ' לא פתוח לקמפיין הזה – פנו אלינו להפעלה'); if (!cfg.type) return bad(res, ch === 'wa' ? 'שליחת וואטסאפ אוטומטית עדיין לא הופעלה במערכת' : 'שליחת SMS עדיין לא הופעלה במערכת');
  if (test) { const ph = String(b.testPhone || '').replace(/\D/g, ''); if (ph.length < 9 || ph.length > 13) return bad(res, 'נא להזין מספר טלפון לבדיקה');
    const r = list[0] || SAMPLE, t = ad(r);
    try { if (ch === 'sms') await smsFor(req.c, ph, t, { svc }); else { await sendSms(cfg, ph, t); countMsg(req.c.id, 'wa', 1, 1); } return res.json({ ok: true, test: true, to: ph, as: r.name || '', units: ch === 'sms' ? smsUnits(t) : 1 }); }
    catch (e) { return res.json({ ok: false, test: true, error: String(e.message || '').slice(0, 160) }); } }
  if (list.length > 5000) return bad(res, 'עד 5000 נמענים בשליחה אחת');
  if (ch === 'sms') { const need = list.reduce((a, r) => a + smsUnits(ad(r)), 0), st = smsState(req.c); if (need > st.left) return bad(res, `השליחה צריכה ${need.toLocaleString('he-IL')} הודעות SMS ובחבילה נשארו ${st.left.toLocaleString('he-IL')}. אפשר לקצר את הנוסח או להוסיף חבילה`, 402); }
  const m = db.prepare('INSERT INTO messages(campaign_id,user_id,channel,audience,text,total) VALUES(?,?,?,?,?,?)').run(req.c.id, req.user.id, ch, b.audience || 'donors', text, list.length);
  let sent = 0, failed = 0, firstErr = '';
  const isRem = ['unfinished', 'selected', 'pending'].includes(b.audience);
  for (const r of list) { try { if (ch === 'sms') await smsFor(req.c, r.phone, ad(r), { svc }); else { await sendSms(cfg, r.phone, ad(r)); countMsg(req.c.id, 'wa', 1, 1); } sent++; if (isRem) markReminded(req.c, [r]); } catch (e) { failed++; if (!firstErr) firstErr = e.message; } }
  db.prepare('UPDATE messages SET sent=?,failed=? WHERE id=?').run(sent, failed, m.lastInsertRowid);
  res.json({ ok: true, sent, failed, error: firstErr });
});
app.get('/api/campaigns/:id/mail-preview', auth, own, (req, res) => { const r = { name: 'ישראל ישראלי', amount: 180, email: req.user.email, link: '/c/' + req.c.slug }; res.type('html').send(renderMail(req.c, String(req.query.kind || 'thanks'), r, base(req)).html); });
app.post('/api/campaigns/:id/mail-test', auth, own, limit(10, 600000), async (req, res) => { if (!mail.enabled()) return bad(res, 'שליחת מייל עדיין לא מופעלת – נפעיל אותה בקרוב'); const r = { name: req.user.name || 'ישראל', amount: 180, email: req.user.email, link: '/c/' + req.c.slug }; const { subject, html } = renderMail(req.c, String(req.body?.kind || 'thanks'), r, base(req)); const o = await mail.send({ to: req.user.email, subject: '[בדיקה] ' + subject, html }); res.json({ ok: o.ok, to: req.user.email, err: o.ok ? '' : o.body }); });
app.post('/api/campaigns/:id/messages/log', auth, own, (req, res) => { const b = req.body || {}; if (b.phone && ['unfinished', 'selected', 'pending'].includes(b.audience)) markReminded(req.c, [{ phone: String(b.phone).replace(/\D/g, '') }]); db.prepare('INSERT INTO messages(campaign_id,user_id,channel,audience,text,total,sent) VALUES(?,?,?,?,?,?,?)').run(req.c.id, req.user.id, 'manual', b.audience || 'donors', String(b.text || '').slice(0, 600), +b.total || 0, +b.sent || 0); res.json({ ok: true }); });

// ---------- guide (built-in knowledge, no AI) ----------
const guide = require('./lib/guide');
function guideCtx(uid, cid, req) {
  const adminU = db.prepare('SELECT role FROM users WHERE id=?').get(uid)?.role === 'admin'; const c = cid ? (adminU ? db.prepare('SELECT * FROM campaigns WHERE id=?').get(cid) : db.prepare('SELECT * FROM campaigns WHERE id=? AND user_id=?').get(cid, uid)) : null; if (!c) return null; uid = c.user_id;
  const st = stats(c, isTest(c)); const u = db.prepare('SELECT org_name,org,email_verified,plan_until,acct,plan_org FROM users WHERE id=?').get(uid) || {};
  const prov = PV_(c.provider), sett = J(c.settings); const ct = db.prepare('SELECT status FROM contracts WHERE user_id=? ORDER BY id DESC LIMIT 1').get(uid);
  const top = db.prepare("SELECT t.name FROM teams t JOIN donations d ON d.team_id=t.id AND d.status='paid' WHERE t.campaign_id=? GROUP BY t.id ORDER BY SUM(d.amount*COALESCE(d.fx,1)) DESC LIMIT 1").get(c.id);
  let unfinished = 0; try { unfinished = recipients(c, 'unfinished', false).length; } catch { }
  const levels = db.prepare('SELECT COUNT(*) n FROM levels WHERE campaign_id=?').get(c.id).n;
  const paidTest = db.prepare("SELECT COUNT(*) n FROM donations WHERE campaign_id=? AND status='paid'").get(c.id).n;
  const checklist = [[!!(c.title && c.goal), 'שם ויעד לקמפיין'], [!!(c.story || c.cover), 'סיפור או תמונה'], [levels > 0, 'לפחות כפתור תרומה אחד'], [(prov.type || 'test') !== 'test', 'חיבור ספק סליקה'], [!!prov.type && prov.type !== 'test' && sett.providerOk === provFp(prov), 'אישור GiveIL לחשבון הסליקה'], [paidTest > 0, 'תרומת בדיקה אחת לפחות'], [!mail.enabled() || !!u.email_verified, 'אימות כתובת האימייל'], [!!ct && ct.status === 'approved', 'הסכם חתום ומאושר'], [!!c.paid || planCovers(u, c), 'תשלום לפלטפורמה (קמפיין או מנוי)']];
  return { c, stats: st, org: (sett.org || {}).name || u.org_name || u.org, link: base(req) + '/c/' + c.slug, teams: db.prepare('SELECT COUNT(*) n FROM teams WHERE campaign_id=?').get(c.id).n, topTeam: top?.name, unfinished, checklist, lastHour: db.prepare("SELECT COUNT(*) n FROM donations WHERE campaign_id=? AND status='paid' AND paid_at>=datetime('now','-1 hour')").get(c.id).n };
}
app.post('/api/assist', auth, limit(60, 60000), (req, res) => {
  let cx = null; try { cx = guideCtx(req.user.oid, +req.body?.campaignId || 0, req); } catch (e) { console.error('guide ctx', e.message); }
  if (req.body?.kind) { const t = guide.write(String(req.body.kind), cx, String(req.body.text || '').slice(0, 8000)); return t ? res.json({ reply: t, ai: true }) : bad(res, 'kind'); }
  const msgs = (req.body?.messages || []).slice(-12); if (!msgs.length) return bad(res, 'messages');
  const q = String(msgs[msgs.length - 1].content || '').slice(0, 3000);
  const out = guide.answer(q, cx); if (out.go && out.go[1].startsWith('c/')) out.go = cx ? [out.go[0], `#/c/${cx.c.id}/${out.go[1].slice(2)}`] : null;
  res.json({ ...out, ai: !!out.filled });
});

// ---------- pages ----------
const pub = f => path.join(__dirname, 'public', f);
// where a visit came from (shown to the super-admin): ads / facebook / google / whatsapp / direct / other site
// a tagged link we handed out (giveil.com/?r=magal) beats every other guess, so a specific post can be measured
const refTag = req => { const q = req.query || {}; const t = String(q.r || q.ref || q.utm_campaign || '').trim().toLowerCase(); return /^[a-z0-9_-]{2,24}$/.test(t) ? t : ''; };
function visitSource(req) {
  const q = req.query || {}; const t = refTag(req); if (t) return 'ref:' + t; if (adSrc(q)) return 'ads'; if (q.fbclid || /facebook|fb\b|instagram/i.test(q.utm_source || '')) return 'facebook'; if (/whatsapp/i.test(q.utm_source || '')) return 'whatsapp';
  let h = ''; try { h = new URL(req.get('referer') || '').hostname.replace(/^www\./, ''); } catch { }
  if (!h) return 'direct'; if (h === req.hostname || h.endsWith('giveil.com')) return 'internal';
  if (/facebook|fb\.|instagram/.test(h)) return 'facebook'; if (/whatsapp|wa\.me/.test(h)) return 'whatsapp'; if (/google\./.test(h)) return 'google'; if (/bing|duckduckgo|yahoo/.test(h)) return 'search';
  if (/linkedin|lnkd/.test(h)) return 'linkedin'; if (/t\.co$|twitter|x\.com/.test(h)) return 'twitter'; if (/t\.me|telegram/.test(h)) return 'telegram'; return 'site:' + h.slice(0, 40);
}
// visits from Google Ads (auto-tagging adds gclid) are remembered for 30 days so signups can be attributed
const adSrc = q => q.gclid || q.gbraid || q.wbraid ? 'ads' : /^google$/i.test(q.utm_source || '') && /cpc|ppc|paid/i.test(q.utm_medium || '') ? 'ads' : '';
// ---------- visitor journeys (super-admin → "מבקרים"): every visitor of the main site, how far they got in signing up, and what they did ----------
// stages: 1 entered · 2 opened signup · 3 started filling · 4 step 2 · 5 step 3 · 6 step 4 · 7 sent the form · 8 registered · 9 opened a campaign · 10 campaign live
const VSTAGE = { 'reg.open': 2, 'reg.start': 3, 'reg.step2': 4, 'reg.step3': 5, 'reg.step4': 6, 'reg.submit': 7, 'reg.done': 8, 'campaign.create': 9, 'campaign.live': 10 };
const deviceOf = ua => /iphone|android.+mobile|mobile/i.test(ua) ? 'נייד' : /ipad|tablet|android/i.test(ua) ? 'טאבלט' : 'מחשב';
const VUP = db.prepare("UPDATE visitors SET last_at=datetime('now'), stage=MAX(stage,?), pages=pages+?, acts=acts+?, uid=COALESCE(?,uid) WHERE vid=?");
const VEV = db.prepare('INSERT INTO vev(vid,type,label,path) VALUES(?,?,?,?)');
function vEvent(vid, type, label = '', path = '', isPage = false, uid = null) { if (!vid) return; try { VUP.run(VSTAGE[type] || 1, isPage ? 1 : 0, isPage ? 0 : 1, uid, vid); VEV.run(vid, type, String(label).slice(0, 160), String(path).slice(0, 160)); } catch { } }
function vLink(req, uid) { const vid = req.cookies?.gv; if (!vid || !uid) return; try { db.prepare('UPDATE visitors SET uid=? WHERE vid=? AND (uid IS NULL OR uid!=?)').run(uid, vid, uid); } catch { } }
const vValid = v => /^[a-f0-9]{24}$/.test(String(v || ''));
// the platform's own admins are never tracked: a device that ever signed in as admin gets a "gvx" cookie and is skipped
const VADM = db.prepare("SELECT 1 FROM visitors v JOIN users u ON u.id=v.uid WHERE v.vid=? AND u.role='admin'");
const markSelf = res => res.cookie('gvx', '1', { maxAge: 5 * 365 * 864e5, httpOnly: true, sameSite: 'lax' });
const vSkip = (req, res) => { if (req.cookies?.gvx) return true; const vid = req.cookies?.gv; if (vValid(vid) && VADM.get(vid)) { markSelf(res); return true; } return false; };
app.use((req, res, next) => {
  if (req.method !== 'GET' || !/^\/(index\.html|app|terms|privacy|accessibility)?$/.test(req.path) || BOT.test(req.get('user-agent') || '')) return next();
  if (vSkip(req, res)) return next();
  // a signed-in customer opening their dashboard is not a site visit
  if (req.path === '/app' && req.cookies?.gv && db.prepare('SELECT 1 FROM visitors WHERE vid=? AND uid IS NOT NULL').get(req.cookies.gv)) return next();
  let vid = req.cookies?.gv; if (!vValid(vid)) { vid = require('crypto').randomBytes(12).toString('hex'); res.cookie('gv', vid, { maxAge: 365 * 864e5, httpOnly: false, sameSite: 'lax', secure: req.secure }); }
  try {
    const ua = String(req.get('user-agent') || '').slice(0, 200); let ref = ''; try { ref = new URL(req.get('referer') || '').hostname; } catch { }
    db.prepare("INSERT OR IGNORE INTO visitors(vid,src,landing,ref,device,ua,ip) VALUES(?,?,?,?,?,?,?)").run(vid, visitSource(req), req.originalUrl.slice(0, 160), ref.slice(0, 80), deviceOf(ua), ua, req.ip);
    // someone who already visited and now arrives through a tagged link is credited to that link (first tag wins)
    const tag = refTag(req); if (tag) db.prepare("UPDATE visitors SET src=? WHERE vid=? AND src NOT LIKE 'ref:%'").run('ref:' + tag, vid);
    vEvent(vid, 'page', '', req.path === '/index.html' ? '/' : req.path, true, null);
  } catch { }
  next();
});
// actions from the browser (no field values are ever sent – only which step/field/button)
const VT = new Set(['reg.open', 'reg.start', 'reg.step2', 'reg.step3', 'reg.step4', 'reg.submit', 'reg.error', 'reg.back', 'login.open', 'login.try', 'login.error', 'forgot', 'click', 'plan.use', 'scroll', 'leave']);
app.post('/api/t', limit(120, 60000), (req, res) => {
  const vid = req.cookies?.gv; const b = typeof req.body === 'object' ? req.body : {}; const t = String(b.t || '');
  if (vValid(vid) && VT.has(t) && !BOT.test(req.get('user-agent') || '') && !vSkip(req, res)) { if (!db.prepare('SELECT 1 FROM visitors WHERE vid=?').get(vid)) db.prepare("INSERT OR IGNORE INTO visitors(vid,src,device,ua,ip) VALUES(?,?,?,?,?)").run(vid, 'direct', deviceOf(req.get('user-agent') || ''), String(req.get('user-agent') || '').slice(0, 200), req.ip); vEvent(vid, t, b.l || '', b.p || ''); }
  res.status(204).end();
});
// ---- sign-up leads: details typed into the registration form, kept so we can call back someone who stopped midway ----
try { db.exec("ALTER TABLE users ADD COLUMN acct TEXT DEFAULT 'org'"); } catch { }
try { db.exec("ALTER TABLE users ADD COLUMN plan_org TEXT DEFAULT ''"); } catch { }
db.exec("CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY AUTOINCREMENT, vid TEXT UNIQUE, at TEXT DEFAULT (datetime('now')), upd TEXT DEFAULT (datetime('now')), name TEXT DEFAULT '', role TEXT DEFAULT '', phone TEXT DEFAULT '', email TEXT DEFAULT '', org TEXT DEFAULT '', step INTEGER DEFAULT 1, done INTEGER DEFAULT 0, handled INTEGER DEFAULT 0, notified INTEGER DEFAULT 0, src TEXT DEFAULT '', ip TEXT DEFAULT '')");
const LSTEP = ['', 'שם ותפקיד', 'טלפון ומייל', 'פרטי הארגון', 'סיסמה ואישור'];
app.post('/api/lead', limit(40, 600000), (req, res) => {
  res.status(204).end();
  try {
    if (BOT.test(req.get('user-agent') || '')) return;
    const b = typeof req.body === 'object' && req.body ? req.body : {}; const S = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
    const phone = S(b.phone, 20), email = S(b.email, 120).toLowerCase(); const okP = phone.replace(/\D/g, '').length >= 9, okE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
    if (!okP && !okE && S(b.name, 60).length < 2) return; // nothing typed yet
    if (okE && db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) return; // already a customer
    const vid = vValid(req.cookies?.gv) ? req.cookies.gv : 'ip:' + req.ip; const step = Math.max(1, Math.min(4, +b.step || 1));
    db.prepare(`INSERT INTO leads(vid,name,role,phone,email,org,step,src,ip) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(vid) DO UPDATE SET upd=datetime('now'), name=excluded.name, role=excluded.role, phone=CASE WHEN excluded.phone!='' THEN excluded.phone ELSE phone END, email=CASE WHEN excluded.email!='' THEN excluded.email ELSE email END, org=CASE WHEN excluded.org!='' THEN excluded.org ELSE org END, step=MAX(step,excluded.step), done=0`)
      .run(vid, S(b.name, 60), S(b.role, 40), okP ? phone : '', okE ? email : '', S(b.org, 80), step, String(req.cookies?.src || '').split(':')[0].slice(0, 20), req.ip);
  } catch (e) { console.error('lead', e.message); }
});
// ten quiet minutes without finishing = stopped midway: tell the owner once
setInterval(() => {
  try {
    for (const l of db.prepare("SELECT * FROM leads WHERE done=0 AND notified=0 AND (phone!='' OR email!='') AND upd < datetime('now','-10 minute') LIMIT 20").all()) {
      db.prepare('UPDATE leads SET notified=1 WHERE id=?').run(l.id);
      if (l.email && db.prepare('SELECT 1 FROM users WHERE email=?').get(l.email)) { db.prepare('UPDATE leads SET done=1 WHERE id=?').run(l.id); continue; }
      logEvent('lead.abandoned', { ip: l.ip, msg: `${l.name || 'ללא שם'}${l.phone ? ' · ' + l.phone : ''}${l.email ? ' · ' + l.email : ''}${l.org ? ' · ' + l.org : ''} · עצר בשלב ${l.step}/4`, subj: l.name || l.phone || l.email,
        rows: [['שם', l.name || '—'], l.role && ['תפקיד', l.role], l.phone && ['טלפון', l.phone], l.email && ['אימייל', l.email], l.org && ['ארגון', l.org], ['עצר בשלב', `${l.step} מתוך 4 – ${LSTEP[l.step] || ''}`], l.src && ['הגיע מ', l.src]].filter(Boolean) });
    }
  } catch (e) { console.error('lead sweep', e.message); }
}, 60000).unref();
app.get('/api/admin/leads', auth, adm, (req, res) => res.json(db.prepare("SELECT id,at,upd,name,role,phone,email,org,step,handled,src, (upd >= datetime('now','-10 minute')) active FROM leads WHERE done=0 AND upd >= datetime('now','-45 day') AND (handled=0 OR ?) ORDER BY handled, upd DESC LIMIT 200").all(req.query.all ? 1 : 0)));
app.post('/api/admin/leads/:id/handled', auth, adm, (req, res) => { db.prepare('UPDATE leads SET handled=? WHERE id=?').run(req.body?.undo ? 0 : 1, +req.params.id); res.json({ ok: true }); });
// admin: where visitors came from, and how far each source got (tagged links like /?r=magal get their own row)
app.get('/api/admin/sources', auth, adm, (req, res) => {
  const days = Math.min(90, Math.max(1, +req.query.days || 7));
  res.json(db.prepare(`SELECT v.src, COUNT(*) n,
      SUM(v.stage>=2) opened, SUM(v.stage>=7) sent, SUM(v.stage>=8) reg, SUM(v.stage>=9) camp, SUM(v.stage>=10) live
    FROM visitors v LEFT JOIN users u ON u.id=v.uid
    WHERE v.first_at >= datetime('now',?) AND v.src!='internal' AND (u.role IS NULL OR u.role!='admin') AND NOT (u.id IS NOT NULL AND u.created < v.first_at)
    GROUP BY v.src ORDER BY n DESC LIMIT 30`).all(`-${days} day`));
});
// admin: list + funnel
app.get('/api/admin/visitors', auth, adm, (req, res) => {
  const days = Math.min(60, Math.max(1, +req.query.days || 1)); const since = `-${days} day`; const st = +req.query.stage || 0;
  // never count the platform's own admins; existing customers (signed up before this visit) are listed but kept out of the funnel
  const NOTADM = "(u.role IS NULL OR u.role!='admin')"; const CUST = "(u.id IS NOT NULL AND u.created < v.first_at)";
  const funnel = db.prepare(`SELECT SUM(stage>=1) s1, SUM(stage>=2) s2, SUM(stage>=3) s3, SUM(stage>=4) s4, SUM(stage>=5) s5, SUM(stage>=6) s6, SUM(stage>=7) s7, SUM(stage>=8) s8, SUM(stage>=9) s9, SUM(stage>=10) s10 FROM visitors v LEFT JOIN users u ON u.id=v.uid WHERE v.last_at >= datetime('now',?) AND ${NOTADM} AND NOT ${CUST}`).get(since);
  const who = req.query.who === 'all' ? '' : req.query.who === 'cust' ? `AND ${CUST}` : `AND NOT ${CUST}`;
  const rows = db.prepare(`SELECT v.vid, v.first_at, v.last_at, v.src, v.landing, v.device, v.stage, v.pages, v.acts, v.uid, u.email, COALESCE(u.org_name,u.org) org, u.name, ${CUST} cust, (SELECT name || '|' || role || '|' || phone || '|' || email || '|' || org FROM leads WHERE vid=v.vid) lead,
     (SELECT label FROM vev WHERE vid=v.vid AND type='reg.error' ORDER BY id DESC LIMIT 1) lastErr,
     (SELECT group_concat(x, '|') FROM (SELECT CASE WHEN type='page' THEN 'p:' || path ELSE type END x FROM vev WHERE vid=v.vid AND type NOT IN ('scroll','click','leave') ORDER BY id LIMIT 40)) trail,
     (SELECT CAST((julianday(MAX(at)) - julianday(MIN(at))) * 86400 AS INTEGER) FROM vev WHERE vid=v.vid) secs
     FROM visitors v LEFT JOIN users u ON u.id=v.uid WHERE v.last_at >= datetime('now',?) AND ${NOTADM} ${who} ${st ? 'AND v.stage = ' + st : ''} ORDER BY v.last_at DESC LIMIT 400`).all(since);
  const live = db.prepare(`SELECT COUNT(*) n FROM visitors v LEFT JOIN users u ON u.id=v.uid WHERE v.last_at >= datetime('now','-5 minutes') AND ${NOTADM} AND NOT ${CUST}`).get().n;
  const custN = db.prepare(`SELECT COUNT(*) n FROM visitors v LEFT JOIN users u ON u.id=v.uid WHERE v.last_at >= datetime('now',?) AND ${NOTADM} AND ${CUST}`).get(since).n;
  res.json({ funnel, rows, live, custN });
});
app.get('/api/admin/visitors/:vid', auth, adm, (req, res) => {
  const v = db.prepare('SELECT v.*, u.email, COALESCE(u.org_name,u.org) org, u.name, u.phone FROM visitors v LEFT JOIN users u ON u.id=v.uid WHERE vid=?').get(req.params.vid); if (!v) return bad(res, 'not found', 404);
  const a = db.prepare('SELECT at, type, label, path FROM vev WHERE vid=? ORDER BY id DESC LIMIT 400').all(v.vid).map(x => ({ ...x, k: 'v' }));
  const b = v.uid ? db.prepare('SELECT at, type, msg label, campaign_id FROM events WHERE user_id=? ORDER BY id DESC LIMIT 300').all(v.uid).map(x => ({ ...x, k: 'e' })) : [];
  res.json({ v, tl: [...a, ...b].sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0)).slice(0, 600) });
});
app.use((req, res, next) => { if (req.method === 'GET' && (req.path === '/' || req.path === '/index.html' || req.path === '/login.html' || req.path.startsWith('/c/'))) { const src = adSrc(req.query); if (src) { if (!req.cookies?.src) pageView(req, 'ads:visit'); res.cookie('src', src + ':' + new Date().toISOString().slice(0, 10), { maxAge: 30 * 864e5, httpOnly: true, sameSite: 'lax', secure: req.secure }); } if (req.path === '/' || req.path === '/index.html') pageView(req, 'home'); pageView(req, 'src:' + visitSource(req)); } next(); });
// share preview image for a campaign: its share/cover image cropped to 1200×630 JPEG (WhatsApp/Facebook need a small raster image)
const ogVer = c => { const sh = J(c.settings).share || c.cover || ''; return require('crypto').createHash('md5').update(sh).digest('hex').slice(0, 8); };
app.get('/og/c/:slug.jpg', async (req, res) => {
  const c = getC(req.params.slug); if (!c) return res.sendFile(pub('og.jpg'));
  const sh = J(c.settings).share || c.cover || ''; const local = /^\/u\/[\w.-]+$/.test(sh) ? path.join(DATA_DIR, 'uploads', path.basename(sh)) : null;
  if (!local && /^https:\/\//.test(sh)) { let u = sh; try { const x = new URL(sh); if (x.hostname === 'images.unsplash.com') { for (const [k, v] of Object.entries({ w: '1200', h: '630', fit: 'crop', q: '80', fm: 'jpg' })) x.searchParams.set(k, v); x.searchParams.delete('crop'); u = x.toString(); } } catch { } return res.redirect(302, u); }
  if (!local || !fs.existsSync(local)) return res.sendFile(pub('og.jpg'), { maxAge: '1h' });
  const dir = path.join(DATA_DIR, 'og'); const out = path.join(dir, `${c.id}-${ogVer(c)}.jpg`);
  try { if (!fs.existsSync(out)) { fs.mkdirSync(dir, { recursive: true }); await require('sharp')(local).rotate().resize(1200, 630, { fit: 'cover', position: 'attention' }).jpeg({ quality: 80, mozjpeg: true }).toFile(out); } res.setHeader('Cache-Control', 'public, max-age=86400'); res.type('jpg').sendFile(out); }
  catch (e) { console.error('og', e.message); res.sendFile(pub('og.jpg')); }
});
{ const ev = require('./lib/events')(app, { db, J, bad, auth, own, stats, isTest, safeUrl, SITE, pub, senderOk, notify: { ready: c => ({ wa: chOn(c, 'wa'), sms: chOn(c, 'sms'), email: chOn(c, 'email') }), wa: (c, ph, text) => optedOut(c.user_id, { phone: ph }) ? false : waSend(c, ph, text + tailOut(c.user_id, { phone: ph }), 'התחייבות באירוע'), sms: async (c, ph, text) => { if (optedOut(c.user_id, { phone: ph })) return false; try { await smsFor(c, String(ph).replace(/[^\d+]/g, ''), text + tailOut(c.user_id, { phone: ph })); return true; } catch { return false; } }, mail: async (c, to, subject, text) => { if (optedOut(c.user_id, { email: to })) return false; try { const o = await mailFor(c, { to, subject, html: mail.layout(subject, `<p style="white-space:pre-line">${mail.esc(text)}</p>`, adFooter(c.user_id, { email: to })) }); return !!(o && o.ok); } catch { return false; } } } }); evHook = ev.forward; }
// the API for outside systems; a connection whose webhooks keep failing is reported to the GiveIL admin and to its contact
API = require('./lib/api')(app, { db, J, bad, auth, admOnly, stats, SITE, logEvent, kevaDo, REC, recEnsure,
  alert: (cl, subject, html) => { if (!mail.enabled()) return; const to = [process.env.ADMIN_EMAIL || contract.OPERATOR.email, cl.contact].filter(x => /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(String(x || '')));
    for (const t of [...new Set(to)]) mail.send({ to: t, subject, html: mail.layout(subject, html) }).catch?.(() => { }); } });
app.get('/developers', (req, res) => res.sendFile(pub('developers.html')));
// Railway sends traffic to a new deployment only once this answers: the server is up and the database reads
app.get('/healthz', (req, res) => { try { db.prepare('SELECT 1').get(); res.set('Cache-Control', 'no-store').json({ ok: true }); } catch { res.status(503).json({ ok: false }); } });

// ---- the bell: what each organisation should know, and what it should do now, in one place ----
try { db.exec("CREATE TABLE IF NOT EXISTS sys_msgs(id INTEGER PRIMARY KEY AUTOINCREMENT, org INTEGER DEFAULT 0, title TEXT NOT NULL, body TEXT DEFAULT '', link TEXT DEFAULT '', level TEXT DEFAULT 'info', by_name TEXT DEFAULT '', mailed INTEGER DEFAULT 0, created TEXT DEFAULT (datetime('now')))"); } catch { }
try { db.exec("ALTER TABLE users ADD COLUMN bell_seen TEXT DEFAULT ''"); } catch { }
const bellAt = s => { s = String(s || ''); if (!s) return ''; return s.includes('T') ? s : s.replace(' ', 'T') + 'Z'; };
const bellCur = c => CSYM(c && c.currency);
const bellN = n => Math.round(+n || 0).toLocaleString('he-IL');
const bellLink = l => { l = String(l || '').trim(); return /^#\/[\w\-/?=&.]*$/.test(l) || /^https:\/\/[^\s"'<>]{4,300}$/.test(l) ? l : ''; };
function bellFor(u) {
  const oid = u.oid || u.id, sub = u.sub, owner = !sub;
  let camps = db.prepare('SELECT id,title,status,settings,currency,end_at FROM campaigns WHERE user_id=?').all(oid);
  if (sub && sub.camps !== 'all') camps = camps.filter(c => sub.camps.includes(c.id));
  const byId = Object.fromEntries(camps.map(c => [c.id, c])), ids = camps.map(c => c.id), Q = ids.map(() => '?').join(',') || 'NULL';
  const items = [], urgent = [];
  if (ids.length && (owner || sub.donations)) {
    for (const d of db.prepare(`SELECT id,campaign_id,amount,name,anonymous,monthly,installments,paid_at FROM donations WHERE campaign_id IN (${Q}) AND status='paid' AND test=0 AND paid_at>=datetime('now','-21 days') ORDER BY paid_at DESC LIMIT 25`).all(...ids)) {
      const c = byId[d.campaign_id], cur = bellCur(c), per = d.monthly && d.installments > 1 ? Math.round(d.amount / d.installments) : 0;
      items.push({ k: 'pay', id: 'd' + d.id, at: bellAt(d.paid_at), title: per ? `הוראת קבע חדשה: ${cur}${bellN(per)} לחודש` : `תרומה חדשה: ${cur}${bellN(d.amount)}`, sub: `${d.anonymous || !d.name ? 'תורם/ת אנונימי/ת' : d.name} · ${c.title}`, link: `#/c/${c.id}/donations` });
    }
    // refused by the card company or the clearing provider (not someone who simply left the page)
    for (const d of db.prepare(`SELECT id,campaign_id,amount,name,meta,note,created FROM donations WHERE campaign_id IN (${Q}) AND status='failed' AND test=0 AND created>=datetime('now','-14 days') AND (IFNULL(note,'')<>'' OR meta LIKE '%error%' OR meta LIKE '%why%') ORDER BY id DESC LIMIT 15`).all(...ids)) {
      const c = byId[d.campaign_id], m = J(d.meta), why = String(m.error || m.why || d.note || '').replace(/^[✗⚠\s]+/, '').slice(0, 110);
      items.push({ k: 'fail', id: 'f' + d.id, at: bellAt(d.created), title: `סירוב: ${bellCur(c)}${bellN(d.amount)} · ${d.name || 'ללא שם'}`, sub: `${why || 'התשלום לא עבר'} · ${c.title}`, link: `#/c/${c.id}/donations` });
    }
    for (const r of db.prepare(`SELECT campaign_id cid, COUNT(*) n FROM donations WHERE campaign_id IN (${Q}) AND status='paid' AND test=0 AND note LIKE '%צריך לחייב מחדש%' GROUP BY campaign_id`).all(...ids))
      urgent.push({ k: 'recharge', title: r.n === 1 ? 'הוראת קבע אחת צריך לחייב מחדש' : `${r.n} הוראות קבע צריך לחייב מחדש`, sub: `הכרטיס סורב בחיוב. ${byId[r.cid].title}`, link: `#/c/${r.cid}/donations`, cta: 'לתרומות' });
  }
  if (ids.length && (owner || sub.teams)) for (const t of db.prepare(`SELECT id,campaign_id,name,created FROM teams WHERE campaign_id IN (${Q}) AND IFNULL(created,'')>=datetime('now','-14 days') ORDER BY id DESC LIMIT 10`).all(...ids))
    items.push({ k: 'amb', id: 't' + t.id, at: bellAt(t.created), title: `שגריר/ה חדש/ה: ${t.name}`, sub: byId[t.campaign_id].title, link: `#/c/${t.campaign_id}/teams` });
  for (const m of db.prepare("SELECT * FROM sys_msgs WHERE (org=0 OR org=?) AND created>=datetime('now','-60 days') ORDER BY id DESC LIMIT 10").all(oid))
    items.push({ k: 'sys', id: 's' + m.id, at: bellAt(m.created), level: m.level, title: m.title, sub: m.body, link: m.link, from: 'צוות GiveIL' });
  const now = Date.now();
  for (const c of camps) {
    if (c.status === 'live' && c.end_at) { const h = (Date.parse(String(c.end_at).replace(' ', 'T')) - now) / 36e5; if (h > 0 && h <= 48) urgent.push({ k: 'ending', level: 'info', title: `${c.title} מסתיים בעוד ${Math.max(1, Math.round(h))} שעות`, sub: 'זה הזמן לתזכורת אחרונה לתורמים ולשגרירים', link: `#/c/${c.id}/overview`, cta: 'לקמפיין' }); }
    if (owner && c.status === 'live' && J(c.settings).noAmex === undefined) urgent.push({ k: 'amex', title: 'לסמן אם מתקבל אמריקן אקספרס', sub: `${c.title}: תורם עם אמריקן אקספרס יידע מראש אם הכרטיס לא יתקבל`, link: `#/c/${c.id}/payment`, cta: 'להגדרות הסליקה' });
  }
  if (owner) {
    const auto = Object.values(dautoCfg(oid)).some(x => x && x.on) || camps.some(c => { const a = J(c.settings).auto || {}; return a.sms || a.ambWelcomeSms || a.ambDonSms; }) || !!db.prepare(`SELECT 1 FROM fr_events WHERE campaign_id IN (${Q}) AND settings LIKE '%"autoMsg":true%'`).get(...ids);
    if (auto && !senderOk(oid)) urgent.push({ k: 'terms', title: 'הודעות אוטומטיות מחכות לאישור שלכם', sub: 'כדי שימשיכו לצאת, צריך לאשר פעם אחת את התחייבות העמותה כשולחת הודעות', link: '#/mail', cta: 'לאישור', act: 'terms' });
    const o = db.prepare('SELECT plan,plan_until FROM users WHERE id=?').get(oid) || {};
    if (o.plan_until) { const d = Math.round((Date.parse(o.plan_until) - Date.parse(new Date().toISOString().slice(0, 10))) / 864e5); if (d >= 0 && d <= 14) urgent.push({ k: 'plan', level: d <= 3 ? '' : 'info', title: d === 0 ? 'המנוי מסתיים היום' : `המנוי מסתיים בעוד ${d} ימים`, sub: 'אחרי שהמנוי מסתיים, הקמפיינים יורדים מהאוויר', link: '#/account', cta: 'לחידוש' }); }
    const ct = db.prepare('SELECT status,review_note FROM contracts WHERE user_id=? ORDER BY id DESC LIMIT 1').get(oid);
    if (ct && ct.status === 'rejected') urgent.push({ k: 'contract', title: 'ההסכם נדחה ויש לחתום מחדש', sub: ct.review_note ? String(ct.review_note).slice(0, 120) : 'אפשר לחתום שוב בחשבון', link: '#/account', cta: 'לחשבון' });
    try { const st = orgSms(oid), left = (+st.monthLeft || 0) + (+st.packLeft || 0); if (st.open && left < 30) urgent.push({ k: 'sms', level: 'info', title: left ? `נשארו ${left} הודעות SMS` : 'נגמרו הודעות ה-SMS', sub: 'הודעות SMS אוטומטיות יעצרו כשהחבילה נגמרת', link: '#/mail', cta: 'להוספת חבילה' }); } catch { }
  }
  // the platform owner (super-admin): what happens across GiveIL — new nonprofits, campaigns, agreements, payments, stalled sign-ups
  if (u.role === 'admin' && !u.imp && !sub) {
    const AT = { 'user.signup': ['a_new', 'נרשמה עמותה חדשה', '#/admin/users'], 'campaign.create': ['a_camp', 'נפתח קמפיין חדש'], 'campaign.status': ['a_live', ''], 'contract.sign': ['a_sign', 'נחתם הסכם', '#/admin/todo'], 'billing.claim': ['a_claim', 'עמותה דיווחה על תשלום', '#/admin/todo'], 'billing.paid': ['a_paid', 'התקבל תשלום בכרטיס', '#/admin/todo'], 'billing.renew': ['a_paid', 'חידוש מנוי', '#/admin/todo'], 'lead.abandoned': ['a_lead', 'התחילו הרשמה ועצרו באמצע', '#/admin/todo'] };
    const T = Object.keys(AT), QT = T.map(() => '?').join(',');
    for (const e of db.prepare(`SELECT e.id,e.at,e.type,e.msg,e.campaign_id cid,u.org_name,u.org,u.email,c.title FROM events e LEFT JOIN users u ON u.id=e.user_id LEFT JOIN campaigns c ON c.id=e.campaign_id WHERE e.type IN (${QT}) AND e.at>=datetime('now','-21 days') ORDER BY e.id DESC LIMIT 60`).all(...T)) {
      const [k, label, link] = AT[e.type]; let title = label;
      if (e.type === 'campaign.status') { if (/→ live/.test(e.msg)) title = 'קמפיין עלה לאוויר'; else if (/→ ended/.test(e.msg)) title = 'קמפיין הסתיים'; else continue; }
      const who = e.org_name || e.org || '', what = e.type.startsWith('campaign.') ? (e.title || '') : who;
      const subTxt = e.type.startsWith('campaign.') ? who : String(e.msg || '').slice(0, 140);
      items.push({ k, id: 'e' + e.id, at: bellAt(e.at), title: what ? `${title}: ${what}` : title, sub: subTxt, link: link || (e.cid ? `#/admin/camp/${e.cid}` : '#/admin/camps'), from: 'ניהול-על' });
    }
    // waiting for the owner: the same counts as the to-do page
    const q1 = s => (db.prepare(s).get() || {}).n || 0;
    const todo = [['contracts', q1("SELECT COUNT(*) n FROM contracts WHERE status='pending'"), n => n === 1 ? 'הסכם אחד מחכה לאישור' : `${n} הסכמים מחכים לאישור`],
      ['payments', q1("SELECT COUNT(*) n FROM payments WHERE status='pending'"), n => n === 1 ? 'דיווח תשלום אחד מחכה לאישור' : `${n} דיווחי תשלום מחכים לאישור`],
      ['providers', db.prepare("SELECT settings FROM campaigns WHERE settings LIKE '%providerReview%'").all().filter(r => J(r.settings).providerReview?.status === 'pending').length, n => n === 1 ? 'חשבון סליקה אחד מחכה לאישור' : `${n} חשבונות סליקה מחכים לאישור`],
      ['orgs', q1("SELECT COUNT(*) n FROM users WHERE org_verified=2"), n => n === 1 ? 'עמותה אחת מחכה לאימות' : `${n} עמותות מחכות לאימות`]];
    for (const [key, n, t] of todo) if (n) urgent.push({ k: 'a_todo', title: t(n), sub: 'בניהול-על ← לטיפול', link: '#/admin/todo', cta: 'לטיפול' });
  }
  items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const seen = (db.prepare('SELECT bell_seen FROM users WHERE id=?').get(u.id) || {}).bell_seen || '';
  const list = items.slice(0, u.role === 'admin' ? 60 : 40).map(x => ({ ...x, unread: !seen || x.at > seen }));
  return { items: list, urgent, unread: list.filter(x => x.unread).length, seen };
}
app.get('/api/me/bell', auth, (req, res) => { res.set('Cache-Control', 'no-store'); res.json(bellFor(req.user)); });
app.post('/api/me/bell/seen', auth, (req, res) => { db.prepare('UPDATE users SET bell_seen=? WHERE id=?').run(new Date().toISOString(), req.user.id); res.json({ ok: true }); });
// the platform owner writes to one organisation or to all of them; it shows in their bell, and by mail if asked
app.get('/api/admin/bell', auth, admOnly, (req, res) => res.json({
  sent: db.prepare('SELECT m.*, u.org_name, u.org FROM sys_msgs m LEFT JOIN users u ON u.id=m.org ORDER BY m.id DESC LIMIT 60').all().map(m => ({ ...m, to: m.org ? (m.org_name || m.org_name || m.org || '#' + m.org) : 'כל העמותות' })),
  orgs: db.prepare("SELECT id, COALESCE(NULLIF(org_name,''),NULLIF(org,''),name) n FROM users WHERE parent_id IS NULL AND role<>'admin' AND blocked=0 ORDER BY n").all() }));
app.post('/api/admin/bell', auth, admOnly, (req, res) => {
  const b = req.body || {}, title = String(b.title || '').trim().slice(0, 120), body = String(b.body || '').trim().slice(0, 1000), link = bellLink(b.link), org = Math.max(0, +b.org || 0), level = b.level === 'urgent' ? 'urgent' : 'info';
  if (title.length < 3) return bad(res, 'נא לכתוב כותרת'); if (b.link && !link) return bad(res, 'הקישור צריך להתחיל ב-https:// או ב-#/');
  if (org && !db.prepare('SELECT 1 FROM users WHERE id=? AND parent_id IS NULL').get(org)) return bad(res, 'העמותה לא נמצאה');
  const me = db.prepare('SELECT name FROM users WHERE id=?').get(req.user.id) || {};
  const r = db.prepare('INSERT INTO sys_msgs(org,title,body,link,level,by_name,mailed) VALUES(?,?,?,?,?,?,?)').run(org, title, body, link, level, me.name || '', b.mail && mail.enabled() ? 1 : 0);
  ev(req, 'admin.bell', { msg: `הודעה ל${org ? 'עמותה #' + org : 'כל העמותות'}: ${title}` });
  res.json({ ok: true, id: r.lastInsertRowid });
  if (b.mail && mail.enabled()) (async () => {
    const to = org ? [{ email: mailOf(org) }] : db.prepare("SELECT email FROM users WHERE parent_id IS NULL AND role<>'admin' AND blocked=0").all();
    const url = link && link.startsWith('#') ? `${CANON}/app${link}` : link;
    const html = mail.layout(title, `${body ? `<p style="white-space:pre-line">${mail.esc(body)}</p>` : ''}${url ? `<p><a href="${mail.esc(url)}" style="display:inline-block;background:#1c1917;color:#fff;padding:12px 22px;border-radius:12px;text-decoration:none;font-weight:700">לפרטים</a></p>` : ''}`, 'הודעה מצוות GiveIL לעמותות שמשתמשות בפלטפורמה.');
    for (const u of to) { if (!u.email) continue; try { await mail.send({ to: u.email, subject: (level === 'urgent' ? 'חשוב: ' : '') + title, html }); } catch { } await new Promise(z => setTimeout(z, 150)); }
  })().catch(() => { });
});
app.delete('/api/admin/bell/:id', auth, admOnly, (req, res) => { db.prepare('DELETE FROM sys_msgs WHERE id=?').run(+req.params.id); res.json({ ok: true }); });
require('./lib/builder')(app, { bad, limit, BOT, logEvent });
// ---- public organisation profile: for organisations on the yearly plan ----
// What the organisation says about itself is shown as its own report. What we know ourselves
// (the registrar check, money raised here) is shown separately and marked as ours.
try { db.exec("CREATE TABLE IF NOT EXISTS org_profiles(org INTEGER PRIMARY KEY, slug TEXT UNIQUE, data TEXT DEFAULT '{}', published INTEGER DEFAULT 0, updated TEXT)"); } catch { }
const OP_TXT = { mission: 160, about: 1500, city: 60, areas: 160, site: 200, phone: 30, cmail: 120, cover: 200, facebook: 200, instagram: 200, youtube: 200 };
const OP_NUM = ['founded', 'people', 'volunteers', 'staff', 'branches', 'budget', 'budgetYear', 'toActivity'];
const OP_SCOPES = ['local', 'region', 'national', 'intl'];
const OP_RESERVED = ['admin', 'api', 'app', 'new', 'list', 'giveil', 'org', 'orgs', 'test'];
function opClean(b) {
  b = b || {}; const o = {}; for (const k in OP_TXT) o[k] = String(b[k] ?? '').trim().slice(0, OP_TXT[k]);
  for (const k of ['site', 'facebook', 'instagram', 'youtube']) if (o[k] && !/^https?:\/\//i.test(o[k])) o[k] = /^[\w.-]+\.[a-z]{2,}/i.test(o[k]) ? 'https://' + o[k] : '';
  if (o.cover && !/^\/u\/[\w.-]+$/.test(o.cover)) o.cover = '';
  if (o.cmail && !ADDR_OK(o.cmail)) o.cmail = '';
  for (const k of OP_NUM) { const n = Math.round(+b[k]); o[k] = Number.isFinite(n) && n > 0 ? Math.min(n, 1e11) : 0; }
  const y = new Date().getFullYear(); if (o.founded < 1800 || o.founded > y) o.founded = 0; if (o.budgetYear < 2000 || o.budgetYear > y) o.budgetYear = 0; if (o.toActivity > 100) o.toActivity = 0;
  o.scope = OP_SCOPES.includes(b.scope) ? b.scope : '';
  o.fields = [...new Set((Array.isArray(b.fields) ? b.fields : []).map(x => String(x).trim().slice(0, 30)).filter(Boolean))].slice(0, 8);
  o.s46 = !!b.s46; o.proper = !!b.proper;
  o.facts = (Array.isArray(b.facts) ? b.facts : []).map(f => ({ v: String((f || {}).v || '').trim().slice(0, 14), l: String((f || {}).l || '').trim().slice(0, 40) })).filter(f => f.v && f.l).slice(0, 4);
  return o;
}
const opSlug = s => String(s || '').trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
function opGet(oid) { const r = db.prepare('SELECT * FROM org_profiles WHERE org=?').get(oid); return r ? { slug: r.slug || '', published: !!r.published, data: J(r.data), updated: r.updated || '' } : { slug: '', published: false, data: {}, updated: '' }; }
// the address of the public profile, or '' when there is nothing to show
function opSlugOf(oid) { try { const r = db.prepare('SELECT p.slug FROM org_profiles p JOIN users u ON u.id=p.org WHERE p.org=? AND p.published=1 AND COALESCE(u.blocked,0)=0 AND u.plan_until>=?').get(oid, new Date().toISOString().slice(0, 10)); return r && r.slug || ''; } catch { return ''; } }
function opStats(oid) {
  const camps = []; let raised = 0, donors = 0;
  for (const c of db.prepare('SELECT * FROM campaigns WHERE user_id=? ORDER BY id DESC').all(oid)) {
    const s = J(c.settings); if (s.demo || s.offAir || s.adminPaused || (c.status !== 'live' && c.status !== 'ended')) continue;
    const st = stats(c, 0); const ils = !c.currency || c.currency === 'ILS'; if (ils) { raised += st.total; } donors += st.count;
    camps.push({ slug: c.slug, title: c.title, subtitle: c.subtitle || '', cover: c.cover || '', live: !isEnded(c), total: st.total, goal: c.goal, pct: st.pct, count: st.count, currency: c.currency || 'ILS' });
  }
  camps.sort((a, b) => (b.live - a.live)); return { raised: Math.round(raised), donors, count: camps.length, camps: camps.slice(0, 12) };
}
function opView(u, p) { return { slug: p.slug, name: heMark(String(u.org_name || u.org || '').trim()), number: String(u.org_number || '').trim().slice(0, 20), verified: u.org_verified === 1, logo: u.logo || '', profile: p.data, updated: p.updated }; }
app.get('/api/me/profile', auth, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.oid), p = opGet(req.user.oid);
  res.json({ slug: p.slug, published: p.published, profile: p.data, active: planActive(u) || req.user.role === 'admin', verified: u.org_verified === 1, name: u.org_name || u.org || '', logo: u.logo || '', live: !!opSlugOf(req.user.oid) });
});
app.put('/api/me/profile', auth, (req, res) => {
  if (req.user.sub) return bad(res, 'רק מנהל החשבון יכול לערוך את פרופיל העמותה', 403);
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.oid); if (!planActive(u) && req.user.role !== 'admin') return bad(res, 'פרופיל העמותה כלול במנוי השנתי', 402);
  const b = req.body || {}, data = opClean(b.profile), slug = opSlug(b.slug), publish = !!b.published;
  if (slug && (slug.length < 3 || OP_RESERVED.includes(slug))) return bad(res, 'כתובת הפרופיל צריכה להיות לפחות 3 תווים באנגלית, ספרות או מקף');
  if (slug && db.prepare('SELECT org FROM org_profiles WHERE slug=? AND org<>?').get(slug, req.user.oid)) return bad(res, 'הכתובת הזו כבר תפוסה. נסו כתובת אחרת.');
  if (publish) {
    if (u.org_verified !== 1) return bad(res, 'כדי לפרסם את הפרופיל צריך קודם לאמת את העמותה (החשבון שלי ← העמותה)');
    if (!slug) return bad(res, 'כדי לפרסם צריך לבחור כתובת לפרופיל');
    if (data.about.length < 40) return bad(res, 'כדי לפרסם צריך לכתוב כמה משפטים על העמותה');
  }
  db.prepare("INSERT INTO org_profiles(org,slug,data,published,updated) VALUES(?,?,?,?,datetime('now')) ON CONFLICT(org) DO UPDATE SET slug=excluded.slug,data=excluded.data,published=excluded.published,updated=excluded.updated").run(req.user.oid, slug || null, JSON.stringify(data), publish ? 1 : 0);
  pubCache.clear();
  ev(req, 'org.profile', { msg: publish ? 'פרופיל העמותה פורסם: /org/' + slug : 'פרופיל העמותה נשמר (לא מפורסם)' });
  res.json({ ok: true, slug, published: publish, profile: data });
});
app.get('/api/org/:slug', limit(120, 60000), (req, res) => {
  const slug = opSlug(req.params.slug); const r = slug && db.prepare('SELECT org FROM org_profiles WHERE slug=?').get(slug); if (!r) return bad(res, 'not found', 404);
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(r.org); const me = user(req); const mine = !!(me && (me.role === 'admin' || me.oid === r.org));
  if (!u || (!opSlugOf(r.org) && !mine)) return bad(res, 'not found', 404);
  res.setHeader('Cache-Control', 'no-store'); res.json({ ...opView(u, opGet(r.org)), stats: opStats(r.org), draft: !opSlugOf(r.org) });
});
app.get('/api/orgs', limit(60, 60000), (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const rows = db.prepare('SELECT p.org,p.slug,p.data,u.org_name,u.org,u.logo,u.org_verified FROM org_profiles p JOIN users u ON u.id=p.org WHERE p.published=1 AND p.slug IS NOT NULL AND COALESCE(u.blocked,0)=0 AND u.plan_until>=? ORDER BY p.updated DESC LIMIT 200').all(today);
  res.json(rows.map(r => { const d = J(r.data), s = opStats(r.org); return { slug: r.slug, name: String(r.org_name || r.org || '').trim(), logo: r.logo || '', cover: d.cover || '', mission: d.mission || '', city: d.city || '', fields: (d.fields || []).slice(0, 3), verified: r.org_verified === 1, raised: s.raised, live: s.camps.filter(c => c.live).length }; }));
});
app.get(['/orgs', '/org/:slug'], (_, res) => res.sendFile(pub('org.html')));
app.get('/build', (req, res) => res.sendFile(pub('build.html')));
// the homepage carries real links to every live campaign, so a crawler reaches them by following links
// and not only through the sitemap. The page's own script replaces these with the full cards on load.
// the page itself is rebuilt at most twice a minute - the homepage is the busiest address on the site
let homeC = { k: '', html: '', t: 0 };
app.get('/', (req, res) => {
  const now = Date.now();
  if (homeC.html && now - homeC.t < 30000) { res.setHeader('Cache-Control', 'no-cache'); return res.type('html').send(homeC.html); }
  // the same set the visitor sees: on the air first, then the ones that finished
  let rows = []; try { rows = db.prepare("SELECT slug,title,cover,settings FROM campaigns WHERE status IN ('live','ended') ORDER BY status='live' DESC, id DESC").all(); } catch { }
  rows = rows.filter(c => !J(c.settings).demo).concat(rows.filter(c => J(c.settings).demo));
  const k = fs.statSync(pub('index.html')).mtimeMs + '|' + rows.map(c => c.slug + ':' + c.title).join('|');
  homeC.t = now;
  if (homeC.k !== k) {
    const src = fs.readFileSync(pub('index.html'), 'utf8');
    const at = s => String(s || '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    const links = rows.slice(0, 60).map(c => `<a class="cgc" href="/c/${at(c.slug)}"><div class="im"${c.cover ? ` style="background-image:url('${at(String(c.cover).replace(/['"()\\]/g, ''))}')"` : ''}></div><div class="bd"><h3>${at(c.title)}</h3></div></a>`).join('');
    homeC = { k, t: now, html: src.replace('<div class="cg" id="cg"></div>', `<div class="cg" id="cg">${links}</div>`) };
  }
  res.setHeader('Cache-Control', 'no-cache'); res.type('html').send(homeC.html);
});
app.get('/index.html', (_, res) => res.redirect(301, '/'));
app.use(express.static(pub(''), { index: false, maxAge: '1h', setHeaders: (res, p) => { if (p.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); else if (/[\\/]ev[\\/]/.test(p)) res.setHeader('Cache-Control', 'public, max-age=604800'); } }));
app.get('/c/:slug/screen', (_, res) => res.sendFile(pub('screen.html')));
app.get('/c/:slug/widget', (_, res) => res.sendFile(pub('widget.html')));
// The finished campaign page, built and compressed once and kept for 15 seconds (per campaign, language and address):
// a spike of visitors costs one build, not thousands. Edits to the campaign show at once, since they change its key.
const zlib = require('zlib'), PAGE_MS = 15000, pageCache = new Map();
const sendPage = (req, res, pg) => {
  const ae = String(req.headers['accept-encoding'] || ''); res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.setHeader('Cache-Control', 'no-cache'); res.setHeader('Vary', 'Accept-Encoding');
  if (/\bbr\b/.test(ae)) { res.setHeader('Content-Encoding', 'br'); return res.end(pg.br); }
  if (/\bgzip\b/.test(ae)) { res.setHeader('Content-Encoding', 'gzip'); return res.end(pg.gz); }
  res.end(pg.html);
};
let cHtmlC = { m: 0, v: '' }; const cHtml = () => { const m = fs.statSync(pub('c.html')).mtimeMs; if (m !== cHtmlC.m) cHtmlC = { m, v: fs.readFileSync(pub('c.html'), 'utf8') }; return cHtmlC.v; };
app.get(['/c/:slug', '/c/:slug/:team'], (req, res) => {
  const c = getC(req.params.slug); if (!c) return res.status(404).sendFile(pub('404.html'));
  if (offAir(req, c)) return res.status(404).type('html').send(`<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>הקמפיין אינו פעיל · GiveIL</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#faf9f7;color:#1c1917;font:400 16px/1.6 system-ui,'Segoe UI',Arial,sans-serif;padding:24px}.b{max-width:420px;text-align:center;background:#fff;border:1px solid #e7e4e0;border-radius:20px;padding:34px 28px;box-shadow:0 20px 40px -30px rgba(0,0,0,.4)}img{width:38px;margin-bottom:14px}h1{font-size:21px;margin:0 0 8px}p{margin:0 0 18px;color:#6b6762;font-size:15px}a{display:inline-block;background:#1c1917;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px;font-size:15px}</style><div class="b"><img src="/logo.svg" alt="GiveIL"><h1>הקמפיין אינו פעיל כרגע</h1><p>הקמפיין הזה אינו פתוח לתרומות ברגע זה. אם הגעתם מקישור שקיבלתם, נסו שוב מאוחר יותר או פנו למי ששיתף אתכם.</p><a href="/">לאתר GiveIL</a></div></html>`);
  pageView(req, 'c:' + c.id);
  if (req.params.team && !BOT.test(req.get('user-agent') || '')) try { // ambassador link: count each visitor once (per browser)
    const t = db.prepare('SELECT id FROM teams WHERE campaign_id=? AND slug=?').get(c.id, String(req.params.team));
    const seen = String(req.cookies?.tv || '').split('.').filter(Boolean);
    if (t && !seen.includes(String(t.id))) { db.prepare('UPDATE teams SET visits=COALESCE(visits,0)+1 WHERE id=?').run(t.id); res.cookie('tv', [...seen.slice(-40), t.id].join('.'), { maxAge: 365 * 864e5, httpOnly: true, sameSite: 'lax', secure: req.secure }); }
  } catch { }
  const st0 = J(c.settings), langs0 = st0.langs && st0.langs.length ? st0.langs : [c.lang || 'he'];
  let auto0 = c.lang || 'he'; if (st0.autoLang !== false) { const al = String(req.headers['accept-language'] || '').toLowerCase().split(',').map(x => x.split(';')[0].trim().slice(0, 2)); const hit = al.find(l => langs0.includes(l)); if (hit) auto0 = hit; }
  const ck = [c.id, auto0, req.query.embed ? 1 : 0, base(req), cHtml().length].join('|'), hitP = pageCache.get(ck);
  if (hitP && Date.now() - hitP.t < PAGE_MS && hitP.u === (c.settings + c.title + c.subtitle + c.story + c.status + c.lang + c.color)) return sendPage(req, res, hitP);
  let html = cHtml();
  const esc = s => String(s || '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const img = `${base(req)}/og/c/${encodeURIComponent(c.slug)}.jpg?v=${ogVer(c)}`;
  const st = J(c.settings); const langs = st.langs && st.langs.length ? st.langs : [c.lang || 'he'];
  let auto = c.lang || 'he'; if (st.autoLang !== false) { const al = String(req.headers['accept-language'] || '').toLowerCase().split(',').map(x => x.split(';')[0].trim().slice(0, 2)); const hit = al.find(l => langs.includes(l)); if (hit) auto = hit; } if (!/^[a-z]{2}$/.test(auto)) auto = 'he';
  html = html.replace('<html lang="he" dir="rtl">', `<html lang="${/^[a-z]{2}$/.test(c.lang || '') ? c.lang : 'he'}" dir="${['en', 'fr', 'es'].includes(c.lang) ? 'ltr' : 'rtl'}" data-auto-lang="${auto}">`);
  // what the campaign is, in the language search engines read: who is raising, for what, how much and in which currency
  const owner = db.prepare('SELECT org,org_name,org_number,website FROM users WHERE id=?').get(c.user_id) || {};
  const org = String(st.contact?.org || owner.org_name || owner.org || '').trim(), url = base(req) + '/c/' + c.slug;
  const raised = db.prepare("SELECT COALESCE(SUM(ROUND(amount*COALESCE(fx,1))),0) s FROM donations WHERE campaign_id=? AND status='paid' AND test=0").get(c.id).s;
  const ld = !['live', 'ended'].includes(c.status) || req.query.embed ? '' : `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org', '@type': 'WebPage', name: c.title, description: c.subtitle || '', url, inLanguage: c.lang || 'he',
    primaryImageOfPage: { '@type': 'ImageObject', url: img },
    isPartOf: { '@type': 'WebSite', name: 'GiveIL', url: base(req) },
    ...(org ? { about: { '@type': 'NGO', name: org, ...(owner.org_number ? { identifier: String(owner.org_number) } : {}), ...(owner.website && safeUrl(owner.website) ? { sameAs: [safeUrl(owner.website)] } : {}) } } : {}),
    potentialAction: { '@type': 'DonateAction', name: st.ctaText || 'תרומה', target: { '@type': 'EntryPoint', urlTemplate: url, inLanguage: c.lang || 'he', actionPlatform: ['https://schema.org/DesktopWebPlatform', 'https://schema.org/MobileWebPlatform'] }, ...(org ? { recipient: { '@type': 'NGO', name: org } } : {}) },
    ...(c.goal ? { mainEntity: { '@type': 'MonetaryGrant', name: c.title, amount: { '@type': 'MonetaryAmount', currency: c.currency || 'ILS', value: raised }, ...(org ? { funder: { '@type': 'NGO', name: org } } : {}) } } : {}),
  }).replace(/</g, '\\u003c')}</script>`;
  // one address per campaign in search: the embedded/translated variants and unpublished campaigns stay out of the index
  html = html.replace('<!--META-->', `<link rel="canonical" href="${esc(base(req) + '/c/' + c.slug)}">${req.query.embed || !['live', 'ended'].includes(c.status) ? '<meta name="robots" content="noindex">' : ''}<title>${esc(c.title)}</title><meta name="description" content="${esc(c.subtitle || 'הצטרפו לקמפיין – כל תרומה מקרבת אותנו ליעד')}"><meta property="og:title" content="${esc(c.title)}"><meta property="og:description" content="${esc(c.subtitle || 'הצטרפו לקמפיין – כל תרומה מקרבת אותנו ליעד')}"><meta property="og:image" content="${esc(img)}"><meta property="og:image:secure_url" content="${esc(img)}"><meta property="og:image:type" content="image/jpeg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:url" content="${esc(base(req) + '/c/' + c.slug)}"><meta property="og:site_name" content="GiveIL"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${esc(img)}"><meta property="og:type" content="website"><meta name="theme-color" content="${esc(c.color)}">${ld}`);
  // the words of the campaign, in the page itself: a crawler reads them without running any javascript,
  // and the browser replaces them with the very same text as soon as the page's own script runs.
  const story = String(c.story || '').split(/\n{2,}/).map(p => p.trim()).filter(Boolean).slice(0, 60)
    .map(p => `<p>${esc(p).replace(/\*\*([^*]+?)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>')}</p>`).join('');
  html = html.replace('<h1 id="title"></h1>', `<h1 id="title">${esc(c.title)}</h1>`)
    .replace('<p id="subtitle"></p>', `<p id="subtitle">${esc(c.subtitle || '')}</p>`)
    .replace('<div class="story clamp" id="story"></div>', `<div class="story clamp" id="story">${story}</div>`);
  const o = orgOf(c), byOrg = { he: ['הקמפיין מנוהל על ידי', 'ע״ר'], en: ['This campaign is run by', 'Reg. no.'], ar: ['هذه الحملة تديرها', 'رقم الجمعية'], fr: ['Campagne menée par', 'No d’enregistrement'], es: ['Campaña gestionada por', 'N.º de registro'] }[c.lang] || ['הקמפיין מנוהל על ידי', 'ע״ר'];
  if (o && (o.name || o.number)) html = html.replace('<div class="orgl" id="orgLine" hidden></div>',
    `<div class="orgl" id="orgLine">${byOrg[0]} ${o.name ? `<b>${esc(o.name)}</b>` : ''}${o.name && o.number ? ' · ' : ''}${o.number ? `<span>${byOrg[1]} ${esc(o.number)}</span>` : ''}</div>`);
  const pg = { t: Date.now(), u: c.settings + c.title + c.subtitle + c.story + c.status + c.lang + c.color, html: Buffer.from(html) };
  pg.gz = zlib.gzipSync(pg.html, { level: 6 }); pg.br = zlib.brotliCompressSync(pg.html, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } });
  if (pageCache.size > 300) pageCache.clear(); pageCache.set(ck, pg);
  sendPage(req, res, pg);
});
app.get(['/app', '/app/*'], (_, res) => res.sendFile(pub('app.html')));
// ---- the homepage in English, French and Spanish ----
// One HTML file: the head is translated here (that is what search engines read), the body by /i18n-site.js
const SITE_META = require('./lib/site-meta');
const siteCache = new Map();
function sitePage(lang) {
  const src = fs.readFileSync(pub('index.html'), 'utf8');
  const stamp = src.length + ':' + lang, hit = siteCache.get(lang);
  if (hit && hit.stamp === stamp) return hit.html;
  const m = SITE_META[lang], at = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  let h = src
    .replace('<html lang="he" dir="rtl">', `<html lang="${lang}" dir="ltr">`)
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${at(m.title)}</title>`)
    .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${at(m.desc)}">`)
    .replace(/<meta property="og:title" content="[^"]*">/, `<meta property="og:title" content="${at(m.ogTitle)}">`)
    .replace(/<meta property="og:description" content="[^"]*">/, `<meta property="og:description" content="${at(m.ogDesc)}">`)
    .replace(/<meta property="og:image:alt" content="[^"]*">/, `<meta property="og:image:alt" content="${at(m.imgAlt)}">`)
    .replace(/<meta name="keywords" content="[^"]*">/, `<meta name="keywords" content="${at(m.keywords)}">`)
    .replace('<link rel="canonical" href="https://giveil.com/">', `<link rel="canonical" href="https://giveil.com/${lang}">`)
    .replace('<meta property="og:url" content="https://giveil.com/">', `<meta property="og:url" content="https://giveil.com/${lang}">`)
    .replace('<meta property="og:locale" content="he_IL">', `<meta property="og:locale" content="${m.locale}"><meta property="og:locale:alternate" content="he_IL">`)
    .replace('</head>', `<script>window.__LANG=${JSON.stringify(lang)}</script></head>`)
    .replace('</body>', `<script src="/i18n-site.js?v=${src.length}"></script></body>`);
  siteCache.set(lang, { stamp, html: h });
  return h;
}
app.get(['/en', '/fr', '/es'], (req, res) => {
  const lang = req.path.slice(1, 3);
  if (!SITE_META[lang]) return res.redirect(302, '/');
  res.set('Cache-Control', 'no-cache').type('html').send(sitePage(lang));
});
app.get(['/terms', '/privacy', '/accessibility'], (_, res) => res.sendFile(pub('legal.html')));
// ---- public guides hub (/madrich): helpful answers for nonprofits – also what search & AI answers cite ----
const ARTICLES = require('./lib/articles');
const LISTED = ARTICLES.filter(x => !x.hidden); // "hidden" guides are public and indexable, just not listed in the hub or in "more guides"
const hx = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function guidePage(req, a) {
  const b = base(req), url = b + (a ? (a.path || '/madrich/' + a.slug) : '/madrich');
  const title = a ? a.title : 'מדריכים לגיוס תרומות וקמפיינים לעמותות';
  const desc = a ? a.desc : 'מדריכים מעשיים לעמותות: קמפיין גיוס המונים, בחירת פלטפורמה לגיוס תרומות, שגרירים, ערב רתימה, תרומות חודשיות וגיוס בלי עמלה.';
  const ld = a ? [
    { '@context': 'https://schema.org', '@type': 'Article', headline: a.title, description: a.desc, inLanguage: 'he', datePublished: a.updated, dateModified: a.updated, mainEntityOfPage: url, image: b + '/og.jpg', author: { '@type': 'Organization', name: 'GiveIL', url: b }, publisher: { '@type': 'Organization', name: 'GiveIL', logo: { '@type': 'ImageObject', url: b + '/apple-touch-icon.png' } } },
    { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: a.faq.map(([q, ans]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: ans } })) },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'GiveIL', item: b + '/' }, { '@type': 'ListItem', position: 2, name: 'מדריכים', item: b + '/madrich' }, { '@type': 'ListItem', position: 3, name: a.short, item: url }] }
  ] : [{ '@context': 'https://schema.org', '@type': 'CollectionPage', name: title, description: desc, inLanguage: 'he', url, hasPart: LISTED.map(x => ({ '@type': 'Article', headline: x.title, url: b + '/madrich/' + x.slug })) }];
  const more = LISTED.filter(x => !a || x.slug !== a.slug);
  const main = a ? `<nav class="bc"><a href="/">GiveIL</a> › <a href="/madrich">מדריכים</a></nav><article><h1>${hx(a.title)}</h1><div class="meta">עודכן ${a.updated.split('-').reverse().join('.')} · צוות GiveIL</div>${a.body}
    <section class="faq"><h2>שאלות נפוצות</h2>${a.faq.map(([q, ans]) => `<details><summary>${hx(q)}</summary><p>${hx(ans)}</p></details>`).join('')}</section></article>`
    : `<nav class="bc"><a href="/">GiveIL</a> › מדריכים</nav><h1>${hx(title)}</h1><p class="lead">${hx(desc)}</p>`;
  return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${hx(title)} | GiveIL</title><meta name="description" content="${hx(desc)}"><link rel="canonical" href="${url}">
<meta property="og:type" content="${a ? 'article' : 'website'}"><meta property="og:title" content="${hx(title)}"><meta property="og:description" content="${hx(desc)}"><meta property="og:url" content="${url}"><meta property="og:image" content="${b}/og.jpg"><meta property="og:locale" content="he_IL"><meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/icon.svg"><link href="/fonts/css2?family=Heebo:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
${ld.map(x => `<script type="application/ld+json">${JSON.stringify(x).replace(/</g, '\\u003c')}</script>`).join('')}
<style>:root{--ink:#1c1917;--mut:#6b6762;--line:#e7e5e4;--p:#5b3df5}*{box-sizing:border-box}body{margin:0;font-family:Heebo,system-ui,sans-serif;color:var(--ink);background:#fafaf9;line-height:1.75;font-size:17px}a{color:var(--p)}
header{background:#fff;border-bottom:1px solid var(--line)}header .w{display:flex;align-items:center;justify-content:space-between;height:64px}.logo{display:flex;align-items:center;gap:8px;text-decoration:none;color:var(--ink);font-weight:800;font-size:20px}.logo img{width:30px}.logo b{color:#0038b8}
.w{max-width:820px;margin:0 auto;padding:0 20px}.btn{display:inline-flex;align-items:center;min-height:42px;padding:0 18px;border-radius:999px;background:var(--ink);color:#fff;text-decoration:none;font-weight:600;font-size:15px}.btn.wa{background:#25d366}
main{padding:28px 0 60px}.bc{font-size:13px;color:var(--mut)}.bc a{color:var(--mut)}h1{font-size:clamp(28px,4.5vw,40px);line-height:1.2;margin:14px 0 8px;letter-spacing:-.01em}.meta{font-size:13px;color:var(--mut);margin-bottom:22px}
.tw{overflow-x:auto;margin:14px 0;border:1px solid var(--line);border-radius:14px;background:#fff}table{border-collapse:collapse;width:100%;font-size:15px;min-width:520px}th,td{text-align:start;padding:10px 14px;border-bottom:1px solid var(--line);vertical-align:top}th{background:#f5f5f4;font-size:13px;color:var(--mut)}tr:last-child td{border-bottom:0}small{color:var(--mut)}
.xtra{margin:26px 0 0;font-size:13px;color:var(--mut);line-height:1.9}.xtra a{color:var(--mut)}
.lead{font-size:19px;color:#44403c}h2{font-size:23px;margin:34px 0 8px;line-height:1.3}ul{padding-inline-start:22px}li{margin:4px 0}
.faq{margin-top:40px;border-top:1px solid var(--line);padding-top:8px}details{background:#fff;border:1px solid var(--line);border-radius:14px;padding:14px 18px;margin:10px 0}summary{font-weight:600;cursor:pointer}details p{margin:8px 0 0;color:#44403c}
.cta{margin:44px 0 0;padding:26px;border-radius:22px;background:linear-gradient(135deg,#14161f,#1f2340);color:#fff}.cta h2{margin:0 0 6px;color:#fff}.cta p{color:#c7cbe0;margin:0 0 16px}.cta .row{display:flex;gap:10px;flex-wrap:wrap}.cta .btn{background:#fff;color:#14161f}.cta .btn.wa{background:#25d366;color:#fff}
.list{display:grid;gap:12px;margin-top:22px}.list a{display:block;background:#fff;border:1px solid var(--line);border-radius:16px;padding:18px 20px;text-decoration:none;color:var(--ink)}.list a:hover{border-color:#c7bfff}.list b{display:block;font-size:18px;margin-bottom:4px}.list span{font-size:15px;color:var(--mut)}
.more{margin-top:40px}.more h2{font-size:19px}footer{border-top:1px solid var(--line);padding:22px 0;font-size:13px;color:var(--mut)}footer .w{display:flex;gap:16px;flex-wrap:wrap}footer a{color:var(--mut)}</style></head><body>
<header><div class="w"><a class="logo" href="/"><img src="/logo.svg" alt=""><span dir="ltr">Give<b>IL</b></span></a><a class="btn" href="/app#reg">פתיחת קמפיין</a></div></header>
<main><div class="w">${main}
${a ? '' : `<div class="list">${LISTED.map(x => `<a href="/madrich/${x.slug}"><b>${hx(x.title)}</b><span>${hx(x.desc)}</span></a>`).join('')}</div>`}
<div class="cta"><h2>רוצים לפתוח קמפיין?</h2><p>בונים ובודקים חינם, משלמים רק כשעולים לאוויר – בלי עמלה מהתרומות. אפשר גם ניהול קמפיין מלא בליווי צוות וחמ״ל.</p><div class="row"><a class="btn" href="/app#reg">פתיחת קמפיין</a><a class="btn wa" href="/#managed">ליווי מלא – דברו איתנו</a></div></div>
${a ? '' : `<p class="xtra"><b>כתבות נוספות:</b> ${ARTICLES.filter(x => x.hidden && !x.unlinked).map(x => `<a href="/madrich/${x.slug}">${hx(x.short)}</a>`).join(' · ')}</p>`}
${a ? `<div class="more"><h2>עוד מדריכים</h2><div class="list">${more.slice(0, 4).map(x => `<a href="/madrich/${x.slug}"><b>${hx(x.title)}</b></a>`).join('')}</div></div>` : ''}
</div></main><footer><div class="w"><a href="/">GiveIL – פלטפורמה לגיוס תרומות לעמותות</a><a href="/about">אודות</a><a href="/madrich">מדריכים</a><a href="/terms">תקנון</a><a href="/privacy">פרטיות</a><a href="/accessibility">נגישות</a></div></footer>
<script>(()=>{try{navigator.sendBeacon('/api/t',new Blob([JSON.stringify({t:'view',l:document.title.slice(0,120),p:location.pathname})],{type:'application/json'}))}catch{}})()</script></body></html>`;
}
app.get('/madrich', (req, res) => { pageView(req, 'madrich'); res.set('Cache-Control', 'public, max-age=600').type('html').send(guidePage(req, null)); });
app.get('/madrich/:slug', (req, res) => { const a = ARTICLES.find(x => x.slug === req.params.slug); if (!a) return res.redirect(301, '/madrich'); pageView(req, 'madrich:' + a.slug); res.set('Cache-Control', 'public, max-age=600').type('html').send(guidePage(req, a)); });
// /about – who operates the service (search engines look for a real, reachable operator behind a site)
const ABOUT = { path: '/about', slug: 'about', short: 'אודות', updated: '2026-11-30', title: 'אודות GiveIL – פלטפורמה ישראלית לגיוס תרומות לעמותות',
  desc: 'מי אנחנו, מה GiveIL עושה ואיך יוצרים איתנו קשר: פלטפורמה ישראלית לקמפיינים של גיוס תרומות לעמותות, במחיר קבוע ובלי עמלה מהתרומות.',
  body: `<p class="lead">GiveIL היא פלטפורמה ישראלית לקמפיינים של גיוס תרומות וגיוס המונים לעמותות, לקהילות ולמוסדות. העמותה בונה דף קמפיין, התורמים תורמים בו, והכסף נכנס ישירות לחשבון הסליקה של העמותה.</p>
<h2>מה אנחנו עושים</h2>
<ul><li>דף קמפיין חי, עם מד התקדמות, רשימת תורמים והתרעה על כל תרומה חדשה.</li><li>שגרירים עם קישור אישי ויעד אישי, ללא הגבלה.</li><li>מסך תרומות חי לערבי רתימה ואירועי התרמה.</li><li>תשלום אחד, פיצול לתשלומים והוראת קבע באשראי.</li><li>דף קמפיין בעברית, אנגלית, צרפתית וספרדית.</li><li>ניהול תרומות, ייצוא לאקסל, והודעות ומיילים לתורמים.</li></ul>
<h2>המודל שלנו</h2>
<p>מחיר קבוע ו-0% מהתרומות: תשלום חד-פעמי לקמפיין של עד חודשיים (צרו קשר לקבלת המחיר), או ₪490 לחודש במנוי שנתי. בונים ובודקים את הקמפיין בחינם, ומשלמים רק כשעולים לאוויר. התרומות אינן עוברות דרכנו: הן נסלקות בחשבון הסליקה של העמותה עצמה.</p>
<h2>ליווי מלא</h2>
<p>למי שרוצה יותר מפלטפורמה, אנחנו מציעים ניהול קמפיין מלא: תכנון, בניית הדף והתוכן, גיוס והפעלת שגרירים, חמ״ל בזמן הקמפיין והפקת ערבי רתימה.</p>
<h2>מי מפעיל את GiveIL</h2>
<p>GiveIL מופעלת על ידי DA פרויקטים, מוטה גור 2, רעננה.</p>
<h2>יצירת קשר</h2>
<ul><li>אימייל: <a href="mailto:hello@giveil.com">hello@giveil.com</a></li><li>וואטסאפ וטלפון: <a href="https://wa.me/972556674329" rel="noopener">055-667-4329</a></li><li>שירות ותמיכה: בשעות הפעילות 11:00–17:00</li></ul>
<p>מדריכים מעשיים לעמותות: <a href="/madrich">כל המדריכים</a>.</p>`,
  faq: [['מה זה GiveIL?', 'GiveIL היא פלטפורמה ישראלית לקמפיינים של גיוס תרומות וגיוס המונים לעמותות, במחיר קבוע ובלי עמלה מהתרומות. הכסף נכנס ישירות לחשבון הסליקה של העמותה.'], ['מי מפעיל את GiveIL?', 'GiveIL מופעלת על ידי DA פרויקטים, מוטה גור 2, רעננה.'], ['איך יוצרים קשר עם GiveIL?', 'באימייל hello@giveil.com או בוואטסאפ ובטלפון 055-667-4329, בשעות הפעילות 11:00–17:00.']] };
app.get('/about', (req, res) => { pageView(req, 'about'); res.set('Cache-Control', 'public, max-age=600').type('html').send(guidePage(req, ABOUT).replace('<nav class="bc"><a href="/">GiveIL</a> › <a href="/madrich">מדריכים</a></nav>', '<nav class="bc"><a href="/">GiveIL</a> › אודות</nav>')); });
// llms.txt – a plain summary for AI assistants and answer engines
app.get('/llms.txt', (req, res) => { const b = base(req); res.type('text/plain; charset=utf-8').send(`# GiveIL\n\n> GiveIL (giveil.com) היא פלטפורמה ישראלית לגיוס תרומות וגיוס המונים לעמותות וארגונים: דף קמפיין חי בכמה שפות, שגרירים עם קישור אישי, מסך אירוע לערבי רתימה, תרומות חודשיות והוראות קבע, והכסף נכנס ישירות לחשבון העמותה דרך חברת הסליקה שלה – בלי עמלה מהתרומות. אפשר גם ניהול קמפיין מלא בליווי צוות וחמ״ל מקצועי.\n\n## עיקרי השירות\n- מחיר קבוע, 0% מהתרומות; בונים ובודקים חינם ומשלמים רק כשעולים לאוויר\n- חיבור לחברת הסליקה של העמותה: קארדקום, PayPlus, Hyp, פלאקארד, iCredit, PayMe, Z-Credit, טרנזילה, SUMIT, Morning, משולם, PayPal ועוד\n- שגרירים ללא הגבלה, דף אישי לכל שגריר, טבלת שגרירים\n- 4 שפות (עברית, אנגלית, צרפתית, ספרדית), מסך אירוע חי, תרומה חודשית, הקדשות, תרומה אנונימית\n- דף בית לעמותה עם כל התרומות מכל הקמפיינים, הרשאות לאנשי צוות, פיקסל פייסבוק\n- ליווי מלא: תכנון, בניית הדף, שגרירים, חמ״ל בזמן הקמפיין והפקת ערבי רתימה\n\n## מדריכים\n${ARTICLES.map(x => `- [${x.title}](${b}/madrich/${x.slug}): ${x.desc}`).join('\n')}\n\n## קישורים\n- [דף הבית](${b}/)\n- [פתיחת קמפיין](${b}/app)\n- [תקנון](${b}/terms)\n`); });
// the buyer's certificate, at an address only their own donation link holds
app.get('/cert/:token', (req, res) => {
  const d = db.prepare("SELECT * FROM donations WHERE token=?").get(String(req.params.token || ''));
  if (!d) return res.status(404).type('html').send('<meta charset=utf-8><p dir=rtl style="font-family:sans-serif;padding:30px">התעודה לא נמצאה.</p>');
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(d.campaign_id);
  const t = c ? TORAH(c) : { on: false };
  if (!t.on || !t.cert) return res.status(404).type('html').send('<meta charset=utf-8><p dir=rtl style="font-family:sans-serif;padding:30px">אין תעודה לתרומה הזו.</p>');
  if (d.status !== 'paid') return res.status(402).type('html').send('<meta charset=utf-8><p dir=rtl style="font-family:sans-serif;padding:30px">התעודה תונפק לאחר אישור התשלום.</p>');
  res.setHeader('Cache-Control', 'no-store');
  // the share button needs a full address: friends who open it land on the campaign page
  res.type('html').send(CERT.certificate({ ...certData(c, d), campaign: `${base(req)}/c/${c.slug}`, home: base(req), page: true }));
});
// the tiers of a Torah-scroll campaign, ready to edit: real counts, suggested prices
app.post('/api/campaigns/:id/torah/levels', auth, own, (req, res) => {
  const t = TORAH(req.c), keep = !!req.body?.keep;
  const rows = [
    ['letter', 'אות בספר התורה', 54, t.totals.letter, 'שם אחד בספר התורה — המתנה הקטנה שנשארת לדורות'],
    ['word', 'תיבה שלמה', 180, t.totals.word, 'תיבה שלמה בספר התורה, על שם מי שתבחרו'],
    ['verse', 'פסוק', 360, t.totals.verse, 'פסוק שלם בספר התורה'],
    ['portion', 'פרשה', 5200, t.totals.portion, 'פרשה שלמה — אחת מחמישים וארבע'],
    ['column', 'עמוד', 1800, t.totals.column, 'עמוד שלם בספר התורה'],
    ['sheet', 'יריעה', 3600, t.totals.sheet, 'יריעה שלמה, כמה עמודים יחד'],
  ];
  const ins = db.prepare('INSERT INTO levels(campaign_id,name,amount,descr,stock,kind,pos) VALUES(?,?,?,?,?,?,?)');
  // keep: the campaign's own donation buttons stay; the Torah units are added after them, and a unit that already
  // exists is not added twice (pressing the button again only fills in what is missing)
  db.transaction(() => {
    if (!keep) db.prepare('DELETE FROM levels WHERE campaign_id=?').run(req.c.id);
    const have = new Set(db.prepare("SELECT kind FROM levels WHERE campaign_id=? AND kind IS NOT NULL AND kind!=''").all(req.c.id).map(r => r.kind));
    let pos = (db.prepare('SELECT COALESCE(MAX(pos),-1) m FROM levels WHERE campaign_id=?').get(req.c.id).m ?? -1) + 1;
    rows.forEach(([kind, name, amount, stock, descr]) => { if (!have.has(kind)) ins.run(req.c.id, name, amount, descr, stock, kind, pos++); });
  })();
  logEvent('torah.levels', { cid: req.c.id, msg: 'נוצרו רמות מכירת אותיות' });
  res.json({ ok: true, levels: db.prepare('SELECT * FROM levels WHERE campaign_id=? ORDER BY pos,id').all(req.c.id) });
});
// what the certificate will look like, with the campaign's own wording
app.get('/api/campaigns/:id/cert-preview', auth, own, (req, res) => {
  const t = TORAH(req.c), owner = db.prepare('SELECT org_name,org FROM users WHERE id=?').get(req.c.user_id) || {};
  res.type('html').send(CERT.certificate({
    page: true, org: t.org || owner.org_name || owner.org || '', scroll: t.scroll, donor: 'משפחת ישראלי', kind: 'letter', qty: 3,
    dedication: 'לעילוי נשמת\nר׳ יעקב בן שרה ז״ל', no: '0001', signer: t.signer, signerRole: t.signerRole, blessing: t.blessing,
    logo: t.logo || req.c.logo || '', color: t.color, campaign: base(req) + '/c/' + req.c.slug,
  }));
});
// sending a certificate again, by hand, from the donations screen
app.post('/api/campaigns/:id/donations/:did/cert', auth, own, async (req, res) => {
  const d = db.prepare('SELECT * FROM donations WHERE id=? AND campaign_id=?').get(req.params.did, req.c.id);
  if (!d) return bad(res, 'not found', 404);
  if (d.status !== 'paid') return bad(res, 'התעודה תונפק לאחר אישור התשלום');
  if (!d.email) return bad(res, 'אין כתובת מייל לתרומה הזו');
  try { await certMail(req.c, d); } catch (e) { return bad(res, 'שליחת התעודה נכשלה: ' + String(e.message || e).slice(0, 80)); }
  res.json({ ok: true, url: (process.env.BASE_URL || '') + '/cert/' + d.token });
});
// QR codes are drawn here, not by an outside service: the code a hall full of donors is scanning
// must not depend on somebody else's server being up that evening.
const QR = require('qrcode'); const qrCache = new Map();
app.get('/qr.svg', limit(240, 60e3), async (req, res) => {
  const d = String(req.query.d || '').slice(0, 600);
  if (!/^https?:\/\//i.test(d)) return res.status(400).end();
  try {
    let svg = qrCache.get(d);
    if (!svg) { svg = await QR.toString(d, { type: 'svg', margin: +req.query.m === 0 ? 0 : 1, errorCorrectionLevel: 'M' }); if (qrCache.size > 500) qrCache.clear(); qrCache.set(d, svg); }
    res.setHeader('Cache-Control', 'public, max-age=86400'); res.type('image/svg+xml').send(svg);
  } catch { res.status(500).end(); }
});
// ---- every campaign on its own in search (lib/seo.js): announced when it goes on the air, then Google is asked each day
// whether it is in the index yet; the answer is kept on the campaign (settings.seo) and shown to the admin and the owner
const SEO = require('./lib/seo');
const seoPub = c => ['live', 'ended'].includes(c.status) && !J(c.settings).offAir;
const seoLabel = so => so.state === 'indexed' ? `מופיע בגוגל ✓${so.crawled ? ' · נסרק ' + String(so.crawled).slice(0, 10) : ''}` : so.state === 'error' ? `גוגל לא הצליח לקרוא את הדף${so.coverage ? ': ' + so.coverage : ''}` : so.state === 'not_indexed' ? `נשלח לגוגל, עוד לא באינדקס${so.coverage ? ' (' + so.coverage + ')' : ''}` : so.sent ? (SEO.googleOn() ? 'נשלח לגוגל, ממתין לבדיקה' : 'בקובץ האתר לגוגל (sitemap); מעקב מול Search Console עוד לא מחובר') : 'יישלח בדקות הקרובות';
const seoSave = (id, patch) => { const c = db.prepare('SELECT settings FROM campaigns WHERE id=?').get(id); if (!c) return; const st = J(c.settings); st.seo = { ...(st.seo || {}), ...patch }; db.prepare('UPDATE campaigns SET settings=? WHERE id=?').run(JSON.stringify(st), id); };
async function seoCheck(c, base) { const so = J(c.settings).seo || {}, url = base + '/c/' + c.slug;
  const r = await SEO.inspect(url); seoSave(c.id, { ...r, checked: new Date().toISOString() });
  if (r.state === 'indexed' && so.state !== 'indexed') logEvent('seo.indexed', { cid: c.id, uid: c.user_id, msg: `${c.title} מופיע עכשיו בגוגל` }); return r; }
let seoBusy = false;
async function seoTick() { if (seoBusy) return; seoBusy = true; const B = CANON;
  try {
    // 1. on the air and not announced yet: IndexNow at once, and the sitemap sent to Google again
    const fresh = db.prepare("SELECT id,slug,title,settings,status,user_id FROM campaigns WHERE status IN ('live','ended')").all().filter(c => seoPub(c) && !(J(c.settings).seo || {}).sent);
    if (fresh.length) { let ok = false; try { ok = await SEO.indexnow(B, fresh.map(c => B + '/c/' + c.slug), SECRET); } catch (e) { console.log('indexnow', e.message); }
      try { await SEO.sitemap(B); } catch (e) { logEvent('seo.error', { level: 'warn', msg: 'sitemap ל-Google: ' + e.message }); }
      for (const c of fresh) { seoSave(c.id, { sent: new Date().toISOString(), indexnow: ok, nowTries: 1 }); logEvent('seo.sent', { cid: c.id, uid: c.user_id, msg: `${c.title} נשלח למנועי החיפוש` }); } }
    if (!fresh.length && SEO.sitemapWaiting()) { try { await SEO.sitemap(B); } catch (e) { console.log('sitemap', e.message); } }
    // IndexNow that did not answer: tried again, a few times
    const again = db.prepare("SELECT id,slug,settings,status FROM campaigns WHERE status IN ('live','ended')").all().filter(c => { const so = J(c.settings).seo || {}; return seoPub(c) && so.sent && so.indexnow === false && (so.nowTries || 0) < 6; });
    if (again.length) { let ok = false; try { ok = await SEO.indexnow(B, again.map(c => B + '/c/' + c.slug), SECRET); } catch { } for (const c of again) seoSave(c.id, { indexnow: ok, nowTries: ((J(c.settings).seo || {}).nowTries || 0) + 1 }); }
    // 2. Google asked, once a day per campaign until it is in, then once a week
    if (SEO.googleOn()) { const now = Date.now();
      const due = db.prepare("SELECT id,slug,title,settings,status,user_id FROM campaigns WHERE status IN ('live','ended')").all().filter(c => { if (!seoPub(c)) return false; const so = J(c.settings).seo || {}; if (!so.sent) return false;
        const last = Date.parse(so.checked || 0) || 0; return now - last > (so.state === 'indexed' ? 7 : 1) * 864e5 - 3600e3 && now - Date.parse(so.sent) > (+process.env.SEO_DELAY_MS || 30 * 60e3); }).slice(0, 40);
      for (const c of due) { try { await seoCheck(c, B); } catch (e) { logEvent('seo.error', { level: 'warn', cid: c.id, msg: 'בדיקה בגוגל: ' + e.message }); if (e.status === 401 || e.status === 403) break; } await new Promise(z => setTimeout(z, 1500)); } }
  } catch (e) { console.log('seo', e.message); } finally { seoBusy = false; } }
// the service account becomes an owner of the site in Search Console by itself (a verification file the site serves)
const seoFiles = () => getKV('seo:vfiles') || {};
app.get(/^\/google[\w-]+\.html$/, (req, res, next) => { const f = seoFiles()[req.path.slice(1)]; if (!f) return next(); res.type('text/html').send(f); });
async function seoClaim(force) { if (!SEO.googleOn()) return null; const c = getKV('seo:claimed') || {}; if (c.at && c.listed && !force) return c;
  const r = await SEO.claim(CANON, (name, body) => setKV('seo:vfiles', { ...seoFiles(), [name]: body }));
  const out = { at: new Date().toISOString(), owners: r.owners, listed: true }; setKV('seo:claimed', out); logEvent('seo.claim', { msg: 'חשבון השירות אומת כבעלים של האתר ב-Search Console' }); return out; }
setTimeout(() => seoClaim().catch(e => logEvent('seo.error', { level: 'warn', msg: 'אימות האתר מול Google: ' + e.message })).finally(() => seoTick()), +process.env.SEO_FIRST_MS || 20e3).unref();
setInterval(seoTick, +process.env.SEO_TICK_MS || 10 * 60e3).unref();
app.post('/api/admin/seo/claim', auth, admOnly, async (req, res) => { try { res.json({ ok: true, ...(await seoClaim(true)) }); } catch (e) { bad(res, e.message, 502); } });
app.get('/' + SEO.nowKey(SECRET) + '.txt', (_, res) => res.type('text/plain').send(SEO.nowKey(SECRET)));
// the admin: ask Google now, or announce again
app.post('/api/admin/campaigns/:id/seo', auth, admOnly, async (req, res) => { const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(req.params.id); if (!c) return bad(res, 'not found', 404);
  if (!seoPub(c)) return bad(res, 'הקמפיין לא באוויר, ולכן הוא לא מתפרסם בגוגל');
  if (req.body?.resend) { seoSave(c.id, { sent: null }); seoTick().catch(() => { }); return res.json({ ok: true, resent: true }); }
  if (!SEO.googleOn()) return bad(res, 'Search Console עוד לא מחובר (חסרים GSC_SA_JSON ו-GSC_SITE)');
  try { const r = await seoCheck(c, CANON); res.json({ ok: true, seo: r, label: seoLabel(r) }); } catch (e) { bad(res, e.message, 502); } });
app.get('/api/admin/seo', auth, admOnly, (req, res) => res.json({ google: SEO.googleOn(), site: process.env.GSC_SITE || '', campaigns: db.prepare("SELECT id,slug,title,status,settings FROM campaigns WHERE status IN ('live','ended') ORDER BY id DESC").all().filter(seoPub).map(c => { const so = J(c.settings).seo || {}; return { id: c.id, title: c.title, slug: c.slug, status: c.status, seo: so, label: seoLabel(so) }; }) }));
app.get('/sitemap.xml', (req, res) => {
  const b = base(req), today = new Date().toISOString().slice(0, 10), day = s => String(s || '').slice(0, 10) || today;
  // a campaign's lastmod is the day it actually changed - the last gift or update on it - so a crawler
  // comes back to the pages that are moving instead of re-reading everything every day
  const camps = db.prepare(`SELECT c.slug, MAX(COALESCE((SELECT MAX(d.paid_at) FROM donations d WHERE d.campaign_id=c.id AND d.status='paid'),''), COALESCE((SELECT MAX(u.created) FROM updates u WHERE u.campaign_id=c.id),''), COALESCE(c.created,'')) mod FROM campaigns c WHERE c.status IN ('live','ended') AND c.settings NOT LIKE '%"offAir":true%' GROUP BY c.id`).all();
  const pages = [['', '1.0', 'daily'], ['/en', '0.5', 'weekly'], ['/fr', '0.5', 'weekly'], ['/es', '0.5', 'weekly'], ['/about', '0.5', 'monthly'], ['/madrich', '0.6', 'weekly'],
  ...ARTICLES.map(a => ['/madrich/' + a.slug, '0.7', 'monthly']), ['/terms', '0.2', 'yearly'], ['/privacy', '0.2', 'yearly'], ['/accessibility', '0.2', 'yearly']];
  const url = (u, p, f, m) => `<url><loc>${b}${u || '/'}</loc><lastmod>${m || today}</lastmod><changefreq>${f}</changefreq><priority>${p}</priority></url>`;
  res.type('application/xml').send('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
    + pages.map(([u, p, f]) => url(u, p, f)).join('')
    + camps.map(c => url('/c/' + c.slug, '0.9', 'daily', day(c.mod))).join('') + '</urlset>');
});
app.get('/googlea5465d57b3c11b70.html', (_, res) => res.type('text/html').send('google-site-verification: googlea5465d57b3c11b70.html'));
app.get('/googlee6bc6aded989c64d.html', (_, res) => res.type('text/html').send('google-site-verification: googlee6bc6aded989c64d.html'));
app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nAllow: /\nSitemap: ' + base(req) + '/sitemap.xml\nDisallow: /app\nDisallow: /pay/\nDisallow: /api/\n'));
app.use((err, req, res, next) => { // anything that throws inside a route lands here instead of crashing
  if (err && (err.code === 'LIMIT_FILE_SIZE' || err.name === 'MulterError')) return bad(res, err.code === 'LIMIT_FILE_SIZE' ? 'הקובץ גדול מדי' : 'שגיאה בהעלאת הקובץ');
  if (err?.type === 'entity.too.large') return bad(res, 'הבקשה גדולה מדי', 413);
  if (err?.type === 'entity.parse.failed') return bad(res, 'בקשה לא תקינה');
  logEvent('server.error', { level: 'error', ip: req.ip, uid: (() => { try { return verify(req.cookies?.sid)?.uid; } catch { return null; } })(), msg: `${req.method} ${req.path}: ${err?.message || err}`.slice(0, 300), meta: { stack: String(err?.stack || '').split('\n').slice(0, 5).join(' | ') } });
  console.error(err); if (res.headersSent) return; res.status(500).json({ error: 'שגיאה זמנית בשרת. נסו שוב, ואם זה חוזר – פנו אלינו.' });
});
app.get(['/favicon.ico', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png'], (_, res) => { res.setHeader('Cache-Control', 'public, max-age=604800'); res.type('image/svg+xml').sendFile(pub('icon.svg')); });
const SCAN = /(\.env|\.git|\.ssh|\.svn|wp-|phpinfo|\.php$|\.sql$|backup|dump|secrets|actuator|\.npmrc|docker-compose|\.bash_history|server\.key|config\.(xml|php|json))/i; const scanSeen = new Map();
app.use((req, res) => { if (SCAN.test(req.path)) { const t = scanSeen.get(req.ip) || 0; if (Date.now() - t > 10 * 60e3) { if (scanSeen.size > 5000) scanSeen.clear(); scanSeen.set(req.ip, Date.now()); logEvent('security.scan', { level: 'warn', ip: req.ip, msg: 'סריקת פרצות אוטומטית (נחסמה): ' + req.path.slice(0, 80) }); } } res.status(404).sendFile(pub('404.html')); });
process.on('unhandledRejection', e => { logEvent('server.error', { level: 'error', msg: 'unhandled: ' + String(e?.message || e).slice(0, 280) }); console.error(e); });
process.on('uncaughtException', e => { logEvent('server.crash', { level: 'error', msg: String(e?.message || e).slice(0, 280), meta: { stack: String(e?.stack || '').split('\n').slice(0, 5).join(' | ') } }); console.error(e); process.exit(1); });

// ---- demo campaign shown in the landing-page phone (test data, clearly labelled "קמפיין לדוגמה") ----
(function ensureDemo() {
  try {
    const COVER = 'https://images.unsplash.com/photo-1593113616828-6f22bca04804?auto=format&fit=crop&w=1400&q=80';
    let c = db.prepare("SELECT * FROM campaigns WHERE slug='demo'").get();
    const end = new Date(Date.now() + 9 * 864e5 + 5 * 36e5).toISOString().slice(0, 16);
    const story = 'לקראת החג, 500 משפחות בפריפריה מחכות לחבילת מזון מלאה – עוף, ירקות, מוצרי יסוד ומתוק לילדים.\n\nכל חבילה נארזת בידי מתנדבים ומגיעה עד הבית, בצנעה ובכבוד. ₪180 = חבילה אחת למשפחה אחת.\n\nהמטרה: 500 חבילות עד ערב החג. כל שקל נכנס ישירות לחשבון העמותה.\n\n(צילום: Joel Muniz, Unsplash)';
    if (!c) {
      const adm = db.prepare("SELECT id FROM users WHERE role='admin' ORDER BY id LIMIT 1").get();
      const r = db.prepare("INSERT INTO campaigns(user_id,slug,title,subtitle,story,goal,currency,status,cover,color,lang,settings,end_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(adm ? adm.id : null, 'demo', 'חבילות מזון לחג – 500 משפחות', 'כל ₪180 = חבילה מלאה למשפחה אחת', story, 90000, 'ILS', 'test', COVER, '#0f766e', 'he', JSON.stringify({ demo: true }), end);
      c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(r.lastInsertRowid);
    } else {
      const s = J(c.settings); s.demo = true;
      // the demo always runs in test mode: its sample donations are test donations, and nobody can be charged on it
      db.prepare('UPDATE campaigns SET cover=CASE WHEN cover=\'\' THEN ? ELSE cover END, story=CASE WHEN story=\'\' THEN ? ELSE story END, settings=?, end_at=?, status=\'test\' WHERE id=?').run(COVER, story, JSON.stringify(s), end, c.id);
    }
    if (!db.prepare('SELECT 1 FROM levels WHERE campaign_id=?').get(c.id)) [['חבילה למשפחה', 180], ['שתי משפחות', 360], ['סל חג לחודש', 1000], ['שותף/ה מרכזי/ת', 5000]].forEach(([n, a], i) => db.prepare('INSERT INTO levels(campaign_id,name,amount,pos) VALUES(?,?,?,?)').run(c.id, n, a, i));
    if (!db.prepare('SELECT 1 FROM teams WHERE campaign_id=?').get(c.id)) [['הרב יוסי', 'yossi', 20000], ['משפחת לוי', 'levi', 12000], ['נועה – שגרירה', 'noa', 8000], ['ישיבת אור', 'or', 15000]].forEach(([n, sl, g], i) => db.prepare('INSERT INTO teams(campaign_id,slug,name,goal,pos) VALUES(?,?,?,?,?)').run(c.id, sl, n, g, i));
    if (db.prepare("SELECT COUNT(*) n FROM donations WHERE campaign_id=? AND test=1 AND status='paid'").get(c.id).n < 10) {
      const teams = db.prepare('SELECT id FROM teams WHERE campaign_id=? ORDER BY pos').all(c.id).map(t => t.id);
      const D = [['משפחת כהן', 1800, 'לעילוי נשמת סבא משה'], ['דוד ושרה', 360, ''], ['', 180, ''], ['אבי מזרחי', 540, 'לרפואת רחל בת לאה'], ['יעל ב.', 180, 'שיהיה חג שמח לכולם ❤️'], ['משפחת פרץ', 5000, ''], ['רונית', 250, ''], ['', 1000, ''], ['איתי ונועם', 360, 'מהכיתה של ד׳2'], ['שמעון', 180, ''], ['משפחת אזולאי', 2600, 'להצלחת הילדים'], ['תמר', 100, ''], ['חברת אור-טק', 10000, 'בשם כל העובדים'], ['מיכל ויוני', 720, ''], ['', 180, ''], ['הדס', 180, 'בזכות הסבתא שלי'], ['משפחת ביטון', 1800, ''], ['אריאל', 360, ''], ['', 500, 'לזכות עם ישראל'], ['שירה', 180, ''], ['משה ורבקה', 3600, 'לעילוי נשמת אמא'], ['נתנאל', 180, ''], ['משפחת שלום', 1000, ''], ['אורית', 360, 'לרפואת יעקב בן שושנה'], ['ליאור', 250, ''], ['', 18000, ''], ['בני ומאיה', 540, ''], ['גלית', 180, ''], ['משפחת דהן', 1800, 'לזיווג הגון לבת'], ['עמית', 180, ''], ['קהילת נווה', 7200, ''], ['יוסי ש.', 360, ''], ['', 180, ''], ['רחל', 720, 'שנה טובה ומתוקה'], ['משפחת גבאי', 1000, ''], ['אלון', 180, ''], ['חן ודניאל', 360, ''], ['משפחת וקנין', 5400, ''], ['נעמה', 180, ''], ['שלמה', 1800, 'להצלחה בעסקים']];
      const now = Date.now(); const ins = db.prepare("INSERT INTO donations(campaign_id,team_id,amount,currency,name,dedication,anonymous,status,test,provider,created,paid_at) VALUES(?,?,?,?,?,?,?,'paid',1,'test',?,?)");
      D.forEach(([n, a, ded], i) => { const t = new Date(now - (D.length - i) * (2.6 * 36e5) - (i % 5) * 7e5).toISOString().replace('T', ' ').slice(0, 19); ins.run(c.id, i % 3 === 0 ? teams[i % teams.length] || null : null, a, 'ILS', n || 'אנונימי', ded, n ? 0 : 1, t, t); });
    }
  } catch (e) { console.error('demo seed', e.message); }
})();
const server = app.listen(process.env.PORT || 3000, () => { console.log('ttm up'); logEvent('server.start', { msg: (process.env.RAILWAY_GIT_COMMIT_SHA || 'local').slice(0, 7) }); });
server.keepAliveTimeout = 65000; server.headersTimeout = 66000;
// an update replaces the server: new requests stop, the ones in progress (a donation on its way to the processor) finish,
// the live streams close so the pages reconnect to the new server, and the database is closed cleanly - at most 8 seconds
let closing = false;
process.on('SIGTERM', () => { if (closing) return; closing = true; console.log('stopping: finishing the requests in progress');
  server.close(() => { try { db.close(); } catch { } process.exit(0); }); for (const r of STREAMS) { try { r.end(); } catch { } } try { server.closeIdleConnections(); } catch { }
  setTimeout(() => { try { server.closeIdleConnections(); } catch { } }, 300).unref();
  setTimeout(() => { try { server.closeAllConnections(); } catch { } try { db.close(); } catch { } process.exit(0); }, 8000).unref(); });
