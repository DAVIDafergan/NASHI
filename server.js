// רבינו שלי – קופת שקל ליום. Express + SQLite.
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const https = require('https');
const cookieParser = require('cookie-parser');
const Database = require('better-sqlite3');
const CITY = require('./public/cities');
const QR = require('qrcode');
const { HebrewCalendar, flags: HF } = require('@hebcal/core');
// ---- mornings calendar: Shabbat & Yom Tov (Israel) are not counted ----
const isoD = d => d.toISOString().slice(0, 10);
const OFF = new Map(); // 'YYYY-MM-DD' -> name
(() => { const loc = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  for (const e of HebrewCalendar.calendar({ start: new Date(2024, 0, 1), end: new Date(2033, 11, 31), il: true })) if (e.getFlags() & HF.CHAG) OFF.set(loc(e.getDate().greg()), e.render('he').replace(/[\u0591-\u05C7]/g, '').replace(/ \d{4}$/, '')); })();
const offName = ds => OFF.get(ds) || (new Date(ds + 'T12:00:00Z').getUTCDay() === 6 ? 'שבת' : null);
const CUM = new Map(); (() => { let n = 0; for (let d = new Date('2024-01-01T12:00:00Z'); d < new Date('2034-01-01T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) { const k = isoD(d); if (!offName(k)) n++; CUM.set(k, n); } })();
const cum = ds => CUM.get(ds) ?? (ds < '2024-01-01' ? 0 : CUM.get('2033-12-31'));
const addDay = (ds, n) => { const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return isoD(d); };
const mornings = (a, b) => (a > b ? 0 : cum(b) - cum(addDay(a, -1))); // inclusive count of counted mornings

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'rabeinu.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS members(id INTEGER PRIMARY KEY AUTOINCREMENT, box_no INTEGER UNIQUE, first TEXT, last TEXT, phone TEXT UNIQUE, email TEXT DEFAULT '', street TEXT DEFAULT '', house TEXT DEFAULT '', apt TEXT DEFAULT '', city TEXT DEFAULT '', region TEXT DEFAULT '', lat REAL, lng REAL, notes TEXT DEFAULT '', pin TEXT, amount INTEGER DEFAULT 1, prayer TEXT DEFAULT 'ויברך דוד', start_date TEXT, last_empty TEXT DEFAULT '', box_status TEXT DEFAULT 'new', courier TEXT DEFAULT '', delivered_at TEXT DEFAULT '', remind_channel TEXT DEFAULT 'none', remind_time TEXT DEFAULT '07:30', remind_days TEXT DEFAULT '012345', ref_code TEXT UNIQUE, referred_by INTEGER, public INTEGER DEFAULT 1, source TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS checkins(member_id INTEGER, day TEXT, PRIMARY KEY(member_id, day));
CREATE TABLE IF NOT EXISTS collections(id INTEGER PRIMARY KEY AUTOINCREMENT, member_id INTEGER, kind TEXT, amount_est INTEGER DEFAULT 0, amount_actual INTEGER DEFAULT 0, kavana TEXT DEFAULT '', status TEXT DEFAULT 'requested', preferred TEXT DEFAULT '', note TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')), done_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS reminders(id INTEGER PRIMARY KEY AUTOINCREMENT, member_id INTEGER, channel TEXT, day TEXT, status TEXT, info TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')), UNIQUE(member_id, day));
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
CREATE INDEX IF NOT EXISTS m_city ON members(city); CREATE INDEX IF NOT EXISTS m_status ON members(box_status);
`);
for (const c of ['welcome_at', 'optout_at', 'consent_at']) { try { db.exec(`ALTER TABLE members ADD COLUMN ${c} TEXT DEFAULT ''`); } catch {} }

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin'); res.setHeader('X-Frame-Options', 'SAMEORIGIN'); if (process.env.RAILWAY_ENVIRONMENT) res.setHeader('Strict-Transport-Security', 'max-age=31536000'); next(); });
app.use(express.json({ limit: '200kb' }));
app.use(cookieParser());

// ---------- helpers ----------
const SECRET = process.env.SECRET || (() => { const f = path.join(DATA_DIR, 'secret.txt'); try { return fs.readFileSync(f, 'utf8'); } catch { const s = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(f, s); return s; } })();
const hmac = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
const xTok = id => Number(id).toString(36) + '.' + hmac('x' + id).slice(0, 10);
const xId = t => { const [a, h] = String(t || '').split('.'); const id = parseInt(a, 36); return id > 0 && h && h === hmac('x' + id).slice(0, 10) ? id : 0; };
const sign = o => { const p = Buffer.from(JSON.stringify(o)).toString('base64url'); return p + '.' + hmac(p); };
const unsign = t => { if (!t) return null; const [p, s] = String(t).split('.'); if (!p || !s || hmac(p) !== s) return null; try { const o = JSON.parse(Buffer.from(p, 'base64url')); return o.exp > Date.now() ? o : null; } catch { return null; } };
const hashPw = pw => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(String(pw), salt, 32).toString('hex'); };
const checkPw = (pw, h) => { const [salt, k] = String(h || '').split(':'); if (!salt || !k) return false; const a = Buffer.from(k, 'hex'), b = crypto.scryptSync(String(pw), salt, 32); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const bad = (res, m, c = 400) => res.status(c).json({ error: m });
const J = s => { try { return JSON.parse(s || '{}'); } catch { return {}; } };
const getKV = k => { const r = db.prepare('SELECT v FROM kv WHERE k=?').get(k); return r ? J(r.v) : {}; };
const setKV = (k, v) => db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v));
const DEF = { ticketPrice: 3800, targetDate: '2027-09-30', goal: 1000, donateUrl: '', whatsapp: '', orgName: 'רבינו שלי', showRecent: true };
const S = () => ({ ...DEF, ...getKV('settings') });
const cookieOpts = { httpOnly: true, sameSite: 'lax', maxAge: 365 * 864e5, secure: !!process.env.RAILWAY_ENVIRONMENT };
const phoneNorm = p => { let d = String(p || '').replace(/\D/g, ''); if (d.startsWith('972')) d = '0' + d.slice(3); return d; };
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jerusalem' }); // YYYY-MM-DD
const dayDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const hits = new Map();
const limit = (n, ms) => (req, res, next) => { const k = req.ip + req.path; const now = Date.now(); const a = (hits.get(k) || []).filter(t => now - t < ms); a.push(now); hits.set(k, a); if (a.length > n) return bad(res, 'יותר מדי ניסיונות, נסו שוב בעוד כמה דקות', 429); next(); };

const member = req => { const s = unsign(req.cookies.rm); return s?.m ? db.prepare('SELECT * FROM members WHERE id=?').get(s.m) : null; };
const mAuth = (req, res, next) => { req.m = member(req); if (!req.m) return bad(res, 'auth', 401); next(); };
const isAdmin = req => !!unsign(req.cookies.ra)?.a;
const aAuth = (req, res, next) => isAdmin(req) ? next() : bad(res, 'auth', 401);

function boxState(m) {
  const t = today(); const emptied = m.last_empty && m.last_empty >= m.start_date;
  const days = emptied ? mornings(addDay(m.last_empty, 1), t) : mornings(m.start_date, t);
  const total = mornings(m.start_date, t);
  const checks = db.prepare('SELECT day FROM checkins WHERE member_id=? ORDER BY day DESC LIMIT 400').all(m.id).map(r => r.day);
  const set = new Set(checks); let streak = 0; let d = set.has(t) || offName(t) ? t : addDay(t, -1);
  for (let i = 0; i < 800; i++) { if (offName(d)) { d = addDay(d, -1); continue; } if (!set.has(d)) break; streak++; d = addDay(d, -1); }
  const s = S(); const left = mornings(addDay(t, 1), s.targetDate);
  const off = []; for (let i = 0; i < 28; i++) { const k = addDay(t, -i); const n = offName(k); if (n) off.push({ day: k, name: n }); }
  return { balance: days * m.amount, days, totalDays: total, checkedToday: set.has(t), todayOff: offName(t), tomorrowOff: offName(addDay(t, 1)), streak, checkins: checks.length, untilTarget: left, projected: (days + left) * m.amount, recent: checks.slice(0, 60), off };
}
const pubMember = m => ({ id: m.id, box_no: m.box_no, first: m.first, last: m.last, phone: m.phone, email: m.email, street: m.street, house: m.house, apt: m.apt, city: m.city, amount: m.amount, prayer: m.prayer, start_date: m.start_date, box_status: m.box_status, remind_channel: m.remind_channel, remind_time: m.remind_time, remind_days: m.remind_days, ref_code: m.ref_code, public: m.public, refs: db.prepare('SELECT COUNT(*) n FROM members WHERE referred_by=?').get(m.id).n });

// ---------- public ----------
let statsCache = { t: 0, v: null };
function stats() {
  if (Date.now() - statsCache.t < 20000 && statsCache.v) return statsCache.v;
  const s = S(); const t = today();
  const all = db.prepare("SELECT city,lat,lng,amount,start_date FROM members WHERE box_status!='cancelled'").all();
  let daily = 0, projected = 0; const byCity = {};
  for (const m of all) { daily += m.amount; projected += mornings(m.start_date, s.targetDate) * m.amount; if (m.lat) { const k = m.city; (byCity[k] ||= { c: k, lat: m.lat, lng: m.lng, n: 0 }).n++; } }
  const recent = s.showRecent ? db.prepare("SELECT first, city, created FROM members WHERE public=1 AND box_status!='cancelled' ORDER BY id DESC LIMIT 40").all() : [];
  const v = { boxes: all.length, cities: Object.keys(byCity).length, daily, projected, tickets: Math.floor(projected / s.ticketPrice), ticketPrice: s.ticketPrice, targetDate: s.targetDate, daysLeft: mornings(addDay(t, 1), s.targetDate), calDaysLeft: Math.max(0, dayDiff(t, s.targetDate)), yearMornings: mornings(t, addDay(t, 364)), todayOff: offName(t), goal: s.goal, points: Object.values(byCity), recent, whatsapp: s.whatsapp };
  statsCache = { t: Date.now(), v }; return v;
}
app.get('/api/stats', (_, res) => res.json(stats()));

app.post('/api/join', limit(6, 600000), (req, res) => {
  const b = req.body || {}; const str = (v, n) => String(v ?? '').trim().slice(0, n);
  const first = str(b.first, 40), last = str(b.last, 40), phone = phoneNorm(b.phone), email = str(b.email, 120).toLowerCase();
  if (first.length < 2) return bad(res, 'נא להזין שם פרטי'); if (last.length < 2) return bad(res, 'נא להזין שם משפחה');
  if (!/^05\d{8}$/.test(phone)) return bad(res, 'נא להזין מספר נייד ישראלי תקין');
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad(res, 'כתובת המייל לא תקינה');
  const city = str(b.city, 60), street = str(b.street, 80), house = str(b.house, 10);
  if (city.length < 2 || street.length < 2 || !house) return bad(res, 'נא להשלים כתובת מלאה – לשם נביא את הקופה');
  const pin = String(b.pin || ''); if (!/^\d{4,6}$/.test(pin)) return bad(res, 'קוד אישי: 4–6 ספרות');
  if (!b.consent) return bad(res, 'נא לאשר את התנאים');
  if (db.prepare('SELECT 1 FROM members WHERE phone=?').get(phone)) return bad(res, 'המספר הזה כבר רשום – היכנסו לאזור האישי', 409);
  if (!otpJoinOk(phone)) return bad(res, 'נא לאמת את מספר הטלפון בקוד שנשלח אליו', 428);
  const amount = Math.min(100, Math.max(1, Math.round(+b.amount || 1)));
  const c = CITY.find(city); const ref = b.ref ? db.prepare('SELECT id FROM members WHERE ref_code=?').get(str(b.ref, 20)) : null;
  const ch = ['sms', 'whatsapp', 'email', 'call', 'none'].includes(b.remind_channel) ? b.remind_channel : 'none';
  const time = /^\d{2}:\d{2}$/.test(b.remind_time || '') ? b.remind_time : '07:30';
  const boxNo = (db.prepare('SELECT MAX(box_no) m FROM members').get().m || 0) + 1;
  let code; do code = crypto.randomBytes(4).toString('base64url').replace(/[-_]/g, 'x').slice(0, 6); while (db.prepare('SELECT 1 FROM members WHERE ref_code=?').get(code));
  const r = db.prepare('INSERT INTO members(box_no,first,last,phone,email,street,house,apt,city,region,lat,lng,pin,amount,prayer,start_date,remind_channel,remind_time,ref_code,referred_by,public,source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(boxNo, first, last, phone, email, street, house, str(b.apt, 10), c ? c.name : city, c ? c.region : 'אחר', c?.lat ?? null, c?.lng ?? null, hashPw(pin), amount, str(b.prayer, 40) || 'ויברך דוד', today(), ch, time, code, ref?.id || null, b.public === false ? 0 : 1, str(b.source, 40));
  statsCache.t = 0;
  res.cookie('rm', sign({ m: r.lastInsertRowid, exp: Date.now() + 365 * 864e5 }), cookieOpts);
  res.json({ ok: true, box_no: boxNo, ref_code: code });
  notifyAdmin(`קופה חדשה #${boxNo}`, `${first} ${last} · ${c ? c.name : city} · ₪${amount} ליום`);
});
app.post('/api/login', limit(10, 600000), (req, res) => {
  const m = db.prepare('SELECT * FROM members WHERE phone=?').get(phoneNorm(req.body?.phone));
  if (!m || !checkPw(req.body?.pin, m.pin)) return bad(res, 'מספר הטלפון או הקוד לא נכונים');
  res.cookie('rm', sign({ m: m.id, exp: Date.now() + 365 * 864e5 }), cookieOpts); res.json({ ok: true });
});
app.post('/api/logout', (_, res) => { res.clearCookie('rm'); res.clearCookie('ra'); res.json({ ok: true }); });

// ---------- member ----------
app.get('/api/me', mAuth, (req, res) => res.json({ member: pubMember(req.m), box: boxState(req.m), settings: { ticketPrice: S().ticketPrice, targetDate: S().targetDate, donate: !!S().donateUrl, whatsapp: S().whatsapp }, collections: db.prepare('SELECT id,kind,amount_est,amount_actual,kavana,status,preferred,created,done_at FROM collections WHERE member_id=? ORDER BY id DESC LIMIT 20').all(req.m.id) }));
app.post('/api/me/checkin', mAuth, (req, res) => { const off = offName(today()); if (off) return bad(res, off === 'שבת' ? 'שבת שלום! בשבת לא שמים – נתראה במוצאי שבת' : `${off} – חג שמח! היום לא שמים`); db.prepare('INSERT OR IGNORE INTO checkins(member_id,day) VALUES(?,?)').run(req.m.id, today()); res.json({ ok: true, box: boxState(req.m) }); });
app.put('/api/me', mAuth, (req, res) => {
  const b = req.body || {}; const m = req.m; const str = (v, n) => String(v ?? '').trim().slice(0, n);
  const ch = ['sms', 'whatsapp', 'email', 'call', 'none'].includes(b.remind_channel) ? b.remind_channel : m.remind_channel;
  const time = /^\d{2}:\d{2}$/.test(b.remind_time || '') ? b.remind_time : m.remind_time;
  const days = typeof b.remind_days === 'string' ? b.remind_days.replace(/[^0-6]/g, '').slice(0, 7) : m.remind_days;
  const email = b.email !== undefined ? str(b.email, 120).toLowerCase() : m.email; if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad(res, 'כתובת המייל לא תקינה');
  if (ch === 'email' && !email) return bad(res, 'לתזכורת במייל צריך להזין כתובת מייל');
  const city = b.city !== undefined ? str(b.city, 60) : m.city; const c = CITY.find(city);
  db.prepare('UPDATE members SET remind_channel=?, remind_time=?, remind_days=?, email=?, amount=?, prayer=?, street=?, house=?, apt=?, city=?, region=?, lat=?, lng=?, public=? WHERE id=?').run(ch, time, days, email, b.amount ? Math.min(100, Math.max(1, Math.round(+b.amount))) : m.amount, b.prayer ? str(b.prayer, 40) : m.prayer, b.street !== undefined ? str(b.street, 80) : m.street, b.house !== undefined ? str(b.house, 10) : m.house, b.apt !== undefined ? str(b.apt, 10) : m.apt, c ? c.name : city, c ? c.region : m.region, c?.lat ?? m.lat, c?.lng ?? m.lng, b.public === undefined ? m.public : (b.public ? 1 : 0), m.id);
  statsCache.t = 0; res.json({ ok: true });
});
const MIN_EMPTY = 60;
app.post('/api/me/pickup', mAuth, (req, res) => {
  if (db.prepare("SELECT 1 FROM collections WHERE member_id=? AND kind='pickup' AND status IN ('requested','scheduled')").get(req.m.id)) return bad(res, 'כבר יש בקשת איסוף פתוחה – השליח בדרך');
  const st = boxState(req.m); if (st.balance < MIN_EMPTY) return bad(res, `איסוף אפשרי מ-₪${MIN_EMPTY} בקופה`); db.prepare("INSERT INTO collections(member_id,kind,amount_est,preferred,note) VALUES(?,?,?,?,?)").run(req.m.id, 'pickup', st.balance, String(req.body?.preferred || '').slice(0, 80), String(req.body?.note || '').slice(0, 200));
  res.json({ ok: true }); notifyAdmin(`בקשת איסוף – קופה #${req.m.box_no}`, `${req.m.first} ${req.m.last}, ${req.m.street} ${req.m.house} ${req.m.city} · כ-₪${st.balance}`);
});
app.post('/api/me/donate', mAuth, (req, res) => {
  const st = boxState(req.m); const amount = Math.max(1, Math.round(+req.body?.amount || st.balance || 1)); const kavana = String(req.body?.kavana || '').slice(0, 120);
  if (amount < MIN_EMPTY) return bad(res, `ריקון אפשרי מ-₪${MIN_EMPTY}`);
  const r = db.prepare("INSERT INTO collections(member_id,kind,amount_est,kavana,status) VALUES(?,?,?,?,'pending')").run(req.m.id, 'donation', amount, kavana);
  const url = String(S().donateUrl || '').replace(/\{(amount|box|name|phone|id)\}/g, (_, k) => encodeURIComponent(k === 'amount' ? amount : k === 'box' ? req.m.box_no : k === 'name' ? req.m.first + ' ' + req.m.last : k === 'phone' ? req.m.phone : r.lastInsertRowid));
  res.json({ ok: true, id: r.lastInsertRowid, url });
});
app.post('/api/me/donate/:id/done', mAuth, (req, res) => {
  const c = db.prepare("SELECT * FROM collections WHERE id=? AND member_id=? AND kind='donation'").get(req.params.id, req.m.id); if (!c) return bad(res, 'not found', 404);
  db.prepare("UPDATE collections SET status='reported' WHERE id=?").run(c.id); db.prepare('UPDATE members SET last_empty=? WHERE id=?').run(today(), req.m.id);
  res.json({ ok: true }); notifyAdmin(`תרומה מכוונת – קופה #${req.m.box_no}`, `₪${c.amount_est}${c.kavana ? ' · ' + c.kavana : ''} – לבדיקה מול הסליקה`);
});

// ---------- admin ----------
app.post('/api/admin/login', limit(8, 600000), (req, res) => {
  const pw = process.env.ADMIN_PASSWORD; if (!pw) return bad(res, 'ADMIN_PASSWORD לא הוגדר בשרת');
  const a = Buffer.from(String(req.body?.password || '')), b = Buffer.from(pw);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return bad(res, 'סיסמה שגויה');
  res.cookie('ra', sign({ a: 1, exp: Date.now() + 30 * 864e5 }), { ...cookieOpts, maxAge: 30 * 864e5 }); res.json({ ok: true });
});
app.get('/api/admin/me', (req, res) => res.json({ admin: isAdmin(req) }));
app.get('/api/admin/overview', aAuth, (req, res) => {
  const s = S(); const st = stats(); const t = today();
  const q = (sql, ...a) => db.prepare(sql).all(...a);
  const g = (sql, ...a) => db.prepare(sql).get(...a);
  const collected = g("SELECT COALESCE(SUM(amount_actual),0) s, COUNT(*) n FROM collections WHERE (kind='pickup' AND status='collected') OR (kind='donation' AND status='paid')");
  const reported = g("SELECT COALESCE(SUM(amount_est),0) s, COUNT(*) n FROM collections WHERE kind='donation' AND status='reported'");
  const active = q("SELECT * FROM members WHERE box_status!='cancelled'"), open = new Set(q("SELECT member_id FROM collections WHERE kind='pickup' AND status IN ('requested','scheduled')").map(r => r.member_id));
  let owed = 0; const ripe = []; for (const m of active) { const b = balOf(m, t); owed += b; if (b >= MIN_EMPTY && m.box_status === 'delivered' && !open.has(m.id)) ripe.push({ id: m.id, box_no: m.box_no, name: m.first + ' ' + m.last, city: m.city, phone: m.phone, balance: b }); }
  ripe.sort((a, b) => b.balance - a.balance);
  const feed = q("SELECT 'join' k, id mid, box_no, first||' '||last name, city, amount n, source info, created at FROM members ORDER BY id DESC LIMIT 12")
    .concat(q("SELECT c.kind||':'||c.status k, m.id mid, m.box_no, m.first||' '||m.last name, m.city, COALESCE(NULLIF(c.amount_actual,0),c.amount_est) n, c.kavana info, COALESCE(NULLIF(c.done_at,''),c.created) at FROM collections c JOIN members m ON m.id=c.member_id ORDER BY c.id DESC LIMIT 12"))
    .sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 9);
  res.json({
    attention: { waiting: q("SELECT id, box_no, first||' '||last name, city, created FROM members WHERE box_status='new' AND created<datetime('now','-3 day') ORDER BY id LIMIT 6"), waitingN: g("SELECT COUNT(*) n FROM members WHERE box_status='new' AND created<datetime('now','-3 day')").n, ripe: ripe.slice(0, 6), ripeN: ripe.length, ripeSum: ripe.reduce((a, r) => a + r.balance, 0), noAddress: g("SELECT COUNT(*) n FROM members WHERE box_status IN ('new','assigned') AND (street='' OR city='')").n },
    feed, prevWeekSignups: g("SELECT COUNT(*) n FROM members WHERE created>=datetime('now','-14 day') AND created<datetime('now','-7 day')").n,
    stats: st, settings: s, today: t,
    totals: { members: g('SELECT COUNT(*) n FROM members').n, cancelled: g("SELECT COUNT(*) n FROM members WHERE box_status='cancelled'").n, todaySignups: g("SELECT COUNT(*) n FROM members WHERE date(created,'+3 hours')=?", t).n, weekSignups: g("SELECT COUNT(*) n FROM members WHERE created>=datetime('now','-7 day')").n, avgAmount: g("SELECT COALESCE(AVG(amount),0) a FROM members WHERE box_status!='cancelled'").a, checkinsToday: g('SELECT COUNT(*) n FROM checkins WHERE day=?', t).n, inBoxes: owed, collected: collected.s, collectedN: collected.n, reported: reported.s, reportedN: reported.n, referred: g('SELECT COUNT(*) n FROM members WHERE referred_by IS NOT NULL').n },
    status: q("SELECT box_status k, COUNT(*) n FROM members GROUP BY box_status"),
    regions: q("SELECT region k, COUNT(*) n, SUM(amount) d, SUM(box_status='delivered') del FROM members WHERE box_status!='cancelled' GROUP BY region ORDER BY n DESC"),
    cities: q("SELECT city k, region, COUNT(*) n, SUM(amount) d, SUM(box_status='delivered') del, SUM(box_status IN ('new','assigned','out')) pend FROM members WHERE box_status!='cancelled' GROUP BY city ORDER BY n DESC"),
    channels: q("SELECT remind_channel k, COUNT(*) n FROM members GROUP BY remind_channel"),
    prayers: q("SELECT prayer k, COUNT(*) n FROM members GROUP BY prayer ORDER BY n DESC"),
    amounts: q("SELECT amount k, COUNT(*) n FROM members GROUP BY amount ORDER BY amount"),
    daily: q("SELECT date(created,'+3 hours') d, COUNT(*) n FROM members WHERE created>=datetime('now','-30 day') GROUP BY d ORDER BY d"),
    topRefs: q("SELECT m.box_no, m.first, m.last, m.city, COUNT(r.id) n FROM members m JOIN members r ON r.referred_by=m.id GROUP BY m.id ORDER BY n DESC LIMIT 10"),
    openPickups: g("SELECT COUNT(*) n FROM collections WHERE kind='pickup' AND status IN ('requested','scheduled')").n,
    reminders: { email: !!process.env.RESEND_API_KEY, sms: !!(getKV('sms').url || getKV('mesergo').token), call: !!getKV('call').url || !!(unseal(getKV('yemot').key) && getKV('yemot').switchId && getKV('yemot').templateId), queued: g("SELECT COUNT(*) n FROM reminders WHERE status='queued' AND day=?", t).n, sent: g("SELECT COUNT(*) n FROM reminders WHERE status='sent' AND day=?", t).n }
  });
});
const mFilter = (qs) => { const w = [], a = []; if (qs.q) { w.push("(first||' '||last LIKE ? OR phone LIKE ? OR street LIKE ? OR CAST(box_no AS TEXT)=?)"); const l = '%' + qs.q + '%'; a.push(l, l, l, qs.q); } if (qs.city) { w.push('city=?'); a.push(qs.city); } if (qs.region) { w.push('region=?'); a.push(qs.region); } if (qs.status) { w.push('box_status=?'); a.push(qs.status); } if (qs.courier) { w.push('courier=?'); a.push(qs.courier); } return { where: w.length ? 'WHERE ' + w.join(' AND ') : '', args: a }; };
app.get('/api/admin/members', aAuth, (req, res) => { const { where, args } = mFilter(req.query); const t = today(); res.json(db.prepare(`SELECT id,box_no,first,last,phone,email,street,house,apt,city,region,amount,prayer,start_date,last_empty,box_status,courier,delivered_at,remind_channel,remind_time,remind_days,notes,source,created,welcome_at,optout_at,consent_at,(SELECT COUNT(*) FROM members r WHERE r.referred_by=members.id) refs FROM members ${where} ORDER BY id DESC LIMIT 2000`).all(...args).map(m => ({ ...m, balance: m.box_status === 'cancelled' ? 0 : balOf(m, t) }))); });
const STATUSES = ['new', 'assigned', 'out', 'delivered', 'cancelled'];
const CHANNELS = ['sms', 'whatsapp', 'email', 'call', 'none'];
const MAIL_OK = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(Date.parse(s));
const rdays = (v, d) => typeof v === 'string' && /^[0-6]{1,7}$/.test(v) ? [...new Set(v)].sort().join('') : d;
const newPin = () => String(crypto.randomInt(0, 10000)).padStart(4, '0');
// what should be in the box now, without reading the check-ins
const balOf = (m, t = today()) => (m.last_empty && m.last_empty >= m.start_date ? mornings(addDay(m.last_empty, 1), t) : mornings(m.start_date, t)) * m.amount;
// A member added by the office. Only a name and a mobile number are required; the personal code is made here and shown once.
function adminAdd(b) {
  b = b || {}; const str = (v, n) => String(v ?? '').trim().slice(0, n);
  let first = str(b.first, 40), last = str(b.last, 40); if (!last && /\s/.test(first)) { const p = first.split(/\s+/); first = p.shift(); last = p.join(' ').slice(0, 40); }
  const phone = phoneNorm(b.phone), email = str(b.email, 120).toLowerCase(), name = (first + ' ' + last).trim();
  if (first.length < 2) return { error: 'חסר שם', name };
  if (!/^05\d{8}$/.test(phone)) return { error: 'מספר הנייד לא תקין', name };
  if (email && !MAIL_OK.test(email)) return { error: 'כתובת המייל לא תקינה', name };
  const dup = db.prepare('SELECT box_no FROM members WHERE phone=?').get(phone); if (dup) return { error: `המספר כבר רשום, קופה #${dup.box_no}`, name, dup: dup.box_no };
  const city = str(b.city, 60), c = city ? CITY.find(city) : null, amount = Math.min(100, Math.max(1, Math.round(+b.amount || 1)));
  const st = STATUSES.includes(b.box_status) ? b.box_status : 'new', ch = CHANNELS.includes(b.remind_channel) ? b.remind_channel : 'none';
  if (ch === 'email' && !email) return { error: 'לתזכורת במייל חסרה כתובת מייל', name };
  const start = isDay(b.start_date) && b.start_date <= today() ? b.start_date : today(), pin = newPin();
  const boxNo = (db.prepare('SELECT MAX(box_no) m FROM members').get().m || 0) + 1;
  let code; do code = crypto.randomBytes(4).toString('base64url').replace(/[-_]/g, 'x').slice(0, 6); while (db.prepare('SELECT 1 FROM members WHERE ref_code=?').get(code));
  const r = db.prepare('INSERT INTO members(box_no,first,last,phone,email,street,house,apt,city,region,lat,lng,notes,pin,amount,prayer,start_date,box_status,delivered_at,remind_channel,remind_time,remind_days,ref_code,public,source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(boxNo, first, last, phone, email, str(b.street, 80), str(b.house, 10), str(b.apt, 10), c ? c.name : city, c ? c.region : 'אחר', c?.lat ?? null, c?.lng ?? null, str(b.notes, 500), hashPw(pin), amount, str(b.prayer, 40) || 'ויברך דוד', start, st, st === 'delivered' ? new Date().toISOString() : '', ch, /^\d{2}:\d{2}$/.test(b.remind_time || '') ? b.remind_time : '07:30', rdays(b.remind_days, '012345'), code, b.public ? 1 : 0, 'ניהול');
  statsCache.t = 0; return { ok: true, id: r.lastInsertRowid, box_no: boxNo, pin, name, phone };
}
app.post('/api/admin/members', aAuth, (req, res) => { const r = adminAdd(req.body); if (r.error) return bad(res, r.error, r.dup ? 409 : 400); res.json(r); });
app.post('/api/admin/members/import', aAuth, (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 300) : []; if (!rows.length) return bad(res, 'אין שורות להוספה');
  const out = db.transaction(() => rows.map(adminAdd))(); res.json({ ok: true, added: out.filter(r => r.ok).length, results: out });
});
app.get('/api/admin/members/:id', aAuth, (req, res) => {
  const m = db.prepare('SELECT * FROM members WHERE id=?').get(req.params.id); if (!m) return bad(res, 'not found', 404);
  const { pin, ...pub } = m; const by = m.referred_by ? db.prepare('SELECT box_no, first, last FROM members WHERE id=?').get(m.referred_by) : null;
  res.json({ member: pub, box: boxState(m), referredBy: by, refs: db.prepare('SELECT box_no, first, last, city FROM members WHERE referred_by=? ORDER BY id DESC LIMIT 30').all(m.id),
    collections: db.prepare('SELECT * FROM collections WHERE member_id=? ORDER BY id DESC LIMIT 30').all(m.id), reminders: db.prepare('SELECT day, channel, status, info FROM reminders WHERE member_id=? ORDER BY id DESC LIMIT 10').all(m.id) });
});
app.patch('/api/admin/members/:id', aAuth, (req, res) => {
  const m = db.prepare('SELECT * FROM members WHERE id=?').get(req.params.id); if (!m) return bad(res, 'not found', 404); const b = req.body || {};
  const str = (k, n) => b[k] !== undefined ? String(b[k] ?? '').trim().slice(0, n) : m[k];
  const st = STATUSES.includes(b.box_status) ? b.box_status : m.box_status;
  const first = str('first', 40), phone = b.phone !== undefined ? phoneNorm(b.phone) : m.phone, email = str('email', 120).toLowerCase();
  if (first.length < 2) return bad(res, 'חסר שם פרטי'); if (!/^05\d{8}$/.test(phone)) return bad(res, 'מספר הנייד לא תקין'); if (email && !MAIL_OK.test(email)) return bad(res, 'כתובת המייל לא תקינה');
  if (phone !== m.phone && db.prepare('SELECT 1 FROM members WHERE phone=? AND id<>?').get(phone, m.id)) return bad(res, 'המספר הזה כבר רשום אצל חבר אחר', 409);
  const city = str('city', 60), c = b.city !== undefined ? CITY.find(city) : null;
  db.prepare('UPDATE members SET first=?, last=?, phone=?, email=?, street=?, house=?, apt=?, city=?, region=?, lat=?, lng=?, amount=?, prayer=?, start_date=?, remind_channel=?, remind_time=?, remind_days=?, box_status=?, courier=?, notes=?, delivered_at=? WHERE id=?')
    .run(first, str('last', 40), phone, email, str('street', 80), str('house', 10), str('apt', 10), b.city !== undefined ? (c ? c.name : city) : m.city, b.city !== undefined ? (c ? c.region : 'אחר') : m.region, b.city !== undefined ? (c?.lat ?? null) : m.lat, b.city !== undefined ? (c?.lng ?? null) : m.lng,
      b.amount !== undefined ? Math.min(100, Math.max(1, Math.round(+b.amount || 1))) : m.amount, str('prayer', 40) || m.prayer, isDay(b.start_date) && b.start_date <= today() ? b.start_date : m.start_date, CHANNELS.includes(b.remind_channel) ? b.remind_channel : m.remind_channel, /^\d{2}:\d{2}$/.test(b.remind_time || '') ? b.remind_time : m.remind_time, rdays(b.remind_days, m.remind_days),
      st, str('courier', 60), str('notes', 500), st === 'delivered' && m.box_status !== 'delivered' ? new Date().toISOString() : m.delivered_at, m.id);
  statsCache.t = 0; res.json({ ok: true });
});
// a new personal code, shown once to the office so they can pass it on
app.post('/api/admin/members/:id/pin', aAuth, (req, res) => { const m = db.prepare('SELECT id FROM members WHERE id=?').get(req.params.id); if (!m) return bad(res, 'not found', 404); const pin = newPin(); db.prepare('UPDATE members SET pin=? WHERE id=?').run(hashPw(pin), m.id); res.json({ ok: true, pin }); });
// money that was collected from the box by hand
app.post('/api/admin/members/:id/collect', aAuth, (req, res) => {
  const m = db.prepare('SELECT * FROM members WHERE id=?').get(req.params.id); if (!m) return bad(res, 'not found', 404);
  const amt = Math.round(+req.body?.amount || 0); if (amt < 1 || amt > 100000) return bad(res, 'נא להזין סכום');
  db.transaction(() => { db.prepare("INSERT INTO collections(member_id,kind,amount_est,amount_actual,status,note,done_at) VALUES(?,?,?,?,'collected',?,datetime('now'))").run(m.id, 'pickup', balOf(m), amt, String(req.body?.note || '').slice(0, 200));
    db.prepare("UPDATE collections SET status='cancelled' WHERE member_id=? AND kind='pickup' AND status IN ('requested','scheduled')").run(m.id); db.prepare('UPDATE members SET last_empty=? WHERE id=?').run(today(), m.id); })();
  res.json({ ok: true });
});
app.post('/api/admin/members/bulk', aAuth, (req, res) => {
  const ids = (req.body?.ids || []).map(Number).filter(Boolean).slice(0, 2000); const b = req.body || {};
  const tx = db.transaction(() => { for (const id of ids) { if (STATUSES.includes(b.box_status)) db.prepare("UPDATE members SET box_status=?, delivered_at=CASE WHEN ?='delivered' AND box_status!='delivered' THEN datetime('now') ELSE delivered_at END WHERE id=?").run(b.box_status, b.box_status, id); if (b.courier !== undefined) db.prepare('UPDATE members SET courier=? WHERE id=?').run(String(b.courier).slice(0, 60), id); } });
  tx(); statsCache.t = 0; res.json({ ok: true, n: ids.length });
});
const SL = { new: 'חדש – ממתין לקופה', assigned: 'שובץ לשליח', out: 'בדרך', delivered: 'נמסרה', cancelled: 'בוטל' };
app.get('/api/admin/export.csv', aAuth, (req, res) => {
  const { where, args } = mFilter(req.query); const rows = db.prepare(`SELECT * FROM members ${where} ORDER BY region, city, street, CAST(house AS INTEGER)`).all(...args);
  const esc = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const out = ['מס קופה,שם פרטי,שם משפחה,טלפון,רחוב,מספר,דירה,עיר,אזור,שקלים ליום,סטטוס,שליח,הערות,מייל,נרשם'].concat(rows.map(m => [m.box_no, m.first, m.last, m.phone, m.street, m.house, m.apt, m.city, m.region, m.amount, SL[m.box_status], m.courier, m.notes, m.email, m.created].map(esc).join(',')));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="rabeinu-${today()}.csv"`); res.send('﻿' + out.join('\r\n'));
});
app.get('/admin/dispatch', (req, res) => {
  if (!isAdmin(req)) return res.redirect('/admin');
  const { where, args } = mFilter(req.query); const rows = db.prepare(`SELECT * FROM members ${where} ORDER BY city, street, CAST(house AS INTEGER)`).all(...args);
  const e = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const groups = {}; rows.forEach(m => (groups[m.city] ||= []).push(m));
  res.send(`<!doctype html><html dir="rtl" lang="he"><head><meta charset="utf-8"><title>דף שליח – רבינו שלי</title><style>body{font-family:Arial,sans-serif;padding:24px;color:#111}h1{font-size:22px;margin:0}h2{font-size:17px;margin:22px 0 6px;border-bottom:2px solid #111;padding-bottom:4px}table{width:100%;border-collapse:collapse;font-size:13px}td,th{border:1px solid #bbb;padding:6px 8px;text-align:right}th{background:#f2f2f2}.ck{width:28px}.top{display:flex;justify-content:space-between;align-items:center}@media print{button{display:none}}</style></head><body><div class="top"><div><h1>רבינו שלי · דף חלוקה לשליח</h1><div>${e(req.query.courier ? 'שליח: ' + req.query.courier + ' · ' : '')}${rows.length} כתובות · ${today()}</div></div><button onclick="print()">🖨 הדפסה</button></div>${Object.entries(groups).map(([c, l]) => `<h2>${e(c)} (${l.length})</h2><table><tr><th class="ck">✓</th><th>קופה</th><th>שם</th><th>כתובת</th><th>טלפון</th><th>הערות</th></tr>${l.map(m => `<tr><td></td><td>#${m.box_no}</td><td>${e(m.first + ' ' + m.last)}</td><td>${e(m.street + ' ' + m.house + (m.apt ? ' דירה ' + m.apt : ''))}</td><td dir="ltr">${e(m.phone)}</td><td>${e(m.notes)}</td></tr>`).join('')}</table>`).join('')}</body></html>`);
});
app.get('/api/admin/collections', aAuth, (req, res) => res.json(db.prepare("SELECT c.*, m.box_no, m.first, m.last, m.phone, m.street, m.house, m.apt, m.city FROM collections c JOIN members m ON m.id=c.member_id ORDER BY (c.status IN ('requested','scheduled','reported','pending')) DESC, c.id DESC LIMIT 500").all()));
app.patch('/api/admin/collections/:id', aAuth, (req, res) => {
  const c = db.prepare('SELECT * FROM collections WHERE id=?').get(req.params.id); if (!c) return bad(res, 'not found', 404);
  const ok = { pickup: ['requested', 'scheduled', 'collected', 'cancelled'], donation: ['pending', 'reported', 'paid', 'cancelled'] }[c.kind]; const st = ok.includes(req.body?.status) ? req.body.status : c.status;
  const amt = req.body?.amount_actual !== undefined ? Math.max(0, Math.round(+req.body.amount_actual || 0)) : c.amount_actual;
  db.prepare("UPDATE collections SET status=?, amount_actual=?, done_at=CASE WHEN ? IN ('collected','paid') THEN datetime('now') ELSE done_at END WHERE id=?").run(st, st === 'paid' && !amt ? c.amount_est : amt, st, c.id);
  if (c.kind === 'pickup' && st === 'collected') db.prepare('UPDATE members SET last_empty=? WHERE id=?').run(today(), c.member_id);
  res.json({ ok: true });
});
app.get('/api/admin/settings', aAuth, (_, res) => res.json({ ...S(), sms: { url: getKV('sms').url || '' }, call: { url: getKV('call').url || '' } }));
app.put('/api/admin/settings', aAuth, (req, res) => {
  const b = req.body || {}; const cur = S();
  setKV('settings', { ticketPrice: Math.max(100, Math.round(+b.ticketPrice || cur.ticketPrice)), targetDate: /^\d{4}-\d{2}-\d{2}$/.test(b.targetDate || '') ? b.targetDate : cur.targetDate, goal: Math.max(1, Math.round(+b.goal || cur.goal)), donateUrl: String(b.donateUrl ?? cur.donateUrl).slice(0, 500), whatsapp: String(b.whatsapp ?? cur.whatsapp).replace(/[^\d+]/g, '').slice(0, 20), orgName: cur.orgName, showRecent: b.showRecent !== undefined ? !!b.showRecent : cur.showRecent });
  if (b.smsUrl !== undefined) setKV('sms', { url: String(b.smsUrl).slice(0, 500) });
  if (b.callUrl !== undefined) setKV('call', { url: String(b.callUrl).slice(0, 500) });
  statsCache.t = 0; res.json({ ok: true });
});
app.get('/api/admin/reminders', aAuth, (_, res) => res.json(db.prepare("SELECT r.*, m.box_no, m.first, m.last, m.phone FROM reminders r JOIN members m ON m.id=r.member_id ORDER BY r.id DESC LIMIT 300").all()));

// ---------- reminders (runs every minute, Israel time) ----------
function post(url, body, headers = {}) { return new Promise((resolve, reject) => { const u = new URL(url); const data = typeof body === 'string' ? body : JSON.stringify(body); const r = https.request({ hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: 'POST', headers: { 'Content-Type': typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } }, x => { let d = ''; x.on('data', c => d += c); x.on('end', () => resolve({ status: x.statusCode, body: d })); }); r.on('error', reject); r.setTimeout(10000, () => r.destroy(new Error('timeout'))); r.write(data); r.end(); }); }
async function sendMail(to, subject, html) { if (!process.env.RESEND_API_KEY || !to) return false; const r = await post('https://api.resend.com/emails', { from: process.env.MAIL_FROM || 'רבינו שלי <onboarding@resend.dev>', to: [to], subject, html }, { Authorization: 'Bearer ' + process.env.RESEND_API_KEY }); return r.status < 300; }
function notifyAdmin(subject, text) { if (process.env.ADMIN_EMAIL) sendMail(process.env.ADMIN_EMAIL, subject, `<div dir="rtl" style="font-family:Arial">${text}</div>`).catch(() => { }); }
// ---- Yemot HaMashiach: phone-call reminders through their REST API ----
// The office pastes an API key in the settings. It is kept encrypted and never sent back to the browser.
const kvKey = crypto.createHash('sha256').update('kv:' + SECRET).digest();
const seal = v => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', kvKey, iv); const ct = Buffer.concat([c.update(String(v), 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64'); };
const unseal = v => { try { const b = Buffer.from(String(v || ''), 'base64'), d = crypto.createDecipheriv('aes-256-gcm', kvKey, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); } catch { return ''; } };
const YM_BASE = 'https://rest.yemot.co.il/api/v1';
const ymCfg = () => { const k = getKV('yemot'); return { key: unseal(k.key), switchId: k.switchId || '', templateId: k.templateId || '', tts: k.tts !== false }; };
function ymGet(pathq, cfg, withSwitch) {
  return new Promise((resolve, reject) => { const u = new URL(YM_BASE + pathq); const h = { Authorization: 'Bearer ' + cfg.key, Accept: 'application/json' }; if (withSwitch) h['switch-id'] = cfg.switchId;
    const r = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'GET', headers: h }, x => { let d = ''; x.on('data', c => { if (d.length < 200000) d += c; }); x.on('end', () => { let j = null; try { j = JSON.parse(d); } catch { } resolve({ status: x.statusCode, json: j, text: d }); }); });
    r.on('error', reject); r.setTimeout(12000, () => r.destroy(new Error('timeout'))); r.end(); });
}
// their answers are HTTP 200 even on refusal, so read responseStatus and the error text
const ymErr = r => { const j = r.json || {}; if (r.status >= 300) return (j.error && (j.error.message || j.error.code)) || j.message || ('HTTP ' + r.status); if (j.responseStatus && j.responseStatus !== 'OK') return j.message || j.responseStatus; return ''; };
const ymFind = (j, key) => { const out = []; (function w(v) { if (!v || typeof v !== 'object') return; if (Array.isArray(v)) return v.forEach(w); if (v[key] !== undefined && typeof v[key] !== 'object') out.push(v); Object.values(v).forEach(w); })(j); return out; };
async function ymCall(phone, text) {
  const c = ymCfg(); if (!c.key || !c.switchId || !c.templateId) return { status: 'queued', info: 'חיבור ימות המשיח לא הושלם: חסרים מפתח, מערכת או תבנית' };
  const q = new URLSearchParams({ templateId: c.templateId, phones: phone }); if (c.tts) { q.set('ttsMode', '1'); q.set('ttsMessage', text); }
  const r = await ymGet('/switch/RunCampaign?' + q, c, true), e = ymErr(r), j = r.json || {};
  return e ? { status: 'failed', info: ('ימות המשיח: ' + e).slice(0, 140) } : { status: 'sent', info: ('ימות המשיח: קמפיין ' + (j.campaignId || '') + (j.customerUnits !== undefined ? ' · נשארו ' + j.customerUnits + ' יחידות' : '')).slice(0, 140) };
}
app.get('/api/admin/yemot', aAuth, (_, res) => { const k = getKV('yemot'); res.json({ hasKey: !!unseal(k.key), switchId: k.switchId || '', templateId: k.templateId || '', tts: k.tts !== false }); });
app.put('/api/admin/yemot', aAuth, (req, res) => {
  const b = req.body || {}, k = getKV('yemot'); const key = String(b.key || '').trim();
  if (key) { if (key.length < 16 || key.length > 400 || /\s/.test(key)) return bad(res, 'המפתח לא נראה תקין'); k.key = seal(key); }
  if (b.clear) delete k.key;
  if (b.switchId !== undefined) k.switchId = String(b.switchId).replace(/[^\w-]/g, '').slice(0, 80);
  if (b.templateId !== undefined) k.templateId = String(b.templateId).replace(/\D/g, '').slice(0, 12);
  if (b.tts !== undefined) k.tts = !!b.tts;
  setKV('yemot', k); res.json({ ok: true });
});
// looks at the account with the saved key: which systems and which campaign templates it has
app.post('/api/admin/yemot/check', aAuth, limit(20, 600000), async (req, res) => {
  const c = ymCfg(); if (!c.key) return bad(res, 'קודם שומרים מפתח API');
  try {
    const sw = await ymGet('/switches/search', c, false), e1 = ymErr(sw); if (e1) return res.json({ ok: false, step: 'systems', error: e1 });
    const systems = ymFind(sw.json, 'uuid').map(x => ({ id: String(x.uuid), name: String(x.name || x.number || x.did || x.title || x.uuid).slice(0, 60) })).slice(0, 30);
    const sid = c.switchId && systems.some(x => x.id === c.switchId) ? c.switchId : (systems.length === 1 ? systems[0].id : '');
    let templates = [], tErr = '';
    if (sid) { const t = await ymGet('/switch/GetTemplates', { ...c, switchId: sid }, true); tErr = ymErr(t); if (!tErr) templates = ymFind(t.json, 'templateId').map(x => ({ id: String(x.templateId), name: String(x.description || '').slice(0, 60) })).slice(0, 60); }
    res.json({ ok: true, systems, switchId: sid, templates, templatesError: tErr });
  } catch (e) { res.json({ ok: false, step: 'network', error: String(e.message).slice(0, 140) }); }
});
// ---- Meser Go (message.co.il): SMS reminders through their API ----
// user name + token (kept encrypted) + an approved sender name. Their answers carry StatusId: 1 is accepted, negatives are refusals.
const MG_BASE = /^https:\/\//.test(process.env.MESERGO_BASE || '') ? process.env.MESERGO_BASE.replace(/\/+$/, '') : 'https://capi.mesergo.co.il';
const mgCfg = () => { const k = getKV('mesergo'); return { user: k.user || '', token: unseal(k.token), sender: k.sender || '' }; };
const mgPost = async (p, c, body) => { const r = await post(MG_BASE + p, body, { Authorization: 'Basic ' + Buffer.from(c.user + ':' + c.token).toString('base64'), 'Content-Type': 'application/json; charset=utf-8' }); let j = null; try { j = JSON.parse(r.body); } catch { } return { status: r.status, json: j, text: String(r.body || '') }; };
const mgErr = r => { const j = r.json; if (!j) return 'HTTP ' + r.status + ' ' + r.text.replace(/\s+/g, ' ').slice(0, 80); if (j.StatusId !== 1) return `${j.StatusDescription || 'סירוב'} (${j.StatusId})`; const er = j.Data && j.Data.Errors; if (Array.isArray(er) && er.length && !(j.Data.Recipients > 0)) return JSON.stringify(er).slice(0, 100); return ''; };
async function mgSms(phone, text) {
  const c = mgCfg(); if (!c.user || !c.token || !c.sender) return { status: 'queued', info: 'חיבור מסר גו לא הושלם: חסרים שם משתמש, טוקן או שם שולח' };
  const r = await mgPost('/api/v2/SMS/SendSms', c, { Data: { Message: String(text).slice(0, 1000), Recipients: [{ Phone: phone }], Settings: { Sender: c.sender } } }), e = mgErr(r);
  return e ? { status: 'failed', info: ('מסר גו: ' + e).slice(0, 140) } : { status: 'sent', info: 'מסר גו קיבל את ההודעה' };
}
app.get('/api/admin/mesergo', aAuth, (_, res) => { const k = getKV('mesergo'); res.json({ user: k.user || '', hasToken: !!unseal(k.token), sender: k.sender || '' }); });
app.put('/api/admin/mesergo', aAuth, (req, res) => {
  const b = req.body || {}, k = getKV('mesergo'); const token = String(b.token || '').trim();
  if (token) { if (token.length < 6 || token.length > 400 || /\s/.test(token)) return bad(res, 'הטוקן לא נראה תקין'); k.token = seal(token); }
  if (b.clear) { delete k.token; }
  if (b.user !== undefined) k.user = String(b.user).trim().slice(0, 120);
  if (b.sender !== undefined) { const s = String(b.sender).trim(); if (s && !/^\*?[A-Za-z0-9]{1,11}$/.test(s) && !/^\+?\d{3,14}$/.test(s)) return bad(res, 'שם שולח: עד 11 אותיות באנגלית או ספרות בלי רווחים, או מספר טלפון'); k.sender = s; }
  setKV('mesergo', k); res.json({ ok: true });
});
// asks them for the remaining quota: proves the user name and token without sending anything
app.post('/api/admin/mesergo/check', aAuth, limit(20, 600000), async (req, res) => {
  const c = mgCfg(); if (!c.user || !c.token) return bad(res, 'קודם שומרים שם משתמש וטוקן');
  try { const r = await mgPost('/api/v2/Admin/GetQuota', c, {}), e = mgErr(r); if (e) return res.json({ ok: false, error: e }); const d = r.json.Data; res.json({ ok: true, quota: d === null || d === undefined ? '' : (typeof d === 'object' ? JSON.stringify(d) : String(d)).slice(0, 120) }); }
  catch (e) { res.json({ ok: false, error: String(e.message).slice(0, 140) }); }
});
// ---- verification code on sign-in and sign-up: Meser Go OTP, by SMS or by a voice call, as the visitor chooses ----
// On as soon as Meser Go is connected (the office can switch it off). A provider problem never locks people out:
// sign-in keeps the personal code, and sign-up goes through unverified when no code could be sent.
const MG_OTP = /^https:\/\//.test(process.env.MESERGO_OTP_BASE || '') ? process.env.MESERGO_OTP_BASE.replace(/\/+$/, '') : 'https://cloud.mesergo.co.il';
const otpOn = () => getKV('otp').on !== false && !!(mgCfg().user && mgCfg().token);
const otps = new Map(); // phone -> { h, exp, tries, purpose, sent: [times], ok }
setInterval(() => { const now = Date.now(); for (const [k, v] of otps) if (v.exp < now && (v.sent[v.sent.length - 1] || 0) < now - 3600000) otps.delete(k); }, 60000).unref();
const otpHash = (phone, code) => crypto.createHash('sha256').update(`otp:${phone}:${code}:${SECRET}`).digest('hex');
async function otpSend(phone, channel) {
  const c = mgCfg(), t = msgs(), code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'), voice = channel === 'voice';
  const put = s => String(s).replace(/\{קוד\}/g, '{OtpCode}');
  const Data = { Channel: voice ? 'VOICE' : 'SMS', Phone: phone, OtpCode: code, CampaignName: 'rabeinu-otp' };
  if (voice) Data.VoiceSettings = { Language: 'he-female', Message: put(noEmoji(t.otpVoice)) }; else Data.SMSSettings = { ...(c.sender ? { Sender: c.sender } : {}), Message: put(noEmoji(t.otpSms)) };
  const r = await post(MG_OTP + '/api/v2/Otp/Message/Send', { Data }, { Authorization: 'Basic ' + Buffer.from(c.user + ':' + c.token).toString('base64'), 'Content-Type': 'application/json; charset=utf-8' });
  let j = null; try { j = JSON.parse(r.body); } catch { }
  if (!j) throw new Error('HTTP ' + r.status); if (j.StatusId !== 1) throw new Error(`${j.StatusDescription || 'סירוב'} (${j.StatusId})`);
  const er = j.Data && j.Data.Errors; if (Array.isArray(er) && er.length && !((j.Data.RecipientsSMS || 0) + (j.Data.RecipientsVoice || 0) > 0)) throw new Error(JSON.stringify(er).slice(0, 100));
  return code;
}
// one place decides if a code may go out now: at most one every 40 seconds and five an hour per number
// a ceiling on codes per day for the whole site, so a flood of requests cannot run up the bill
let otpDay = { d: '', n: 0 }; const OTP_DAY_MAX = Math.max(50, +process.env.OTP_DAY_MAX || 400);
const otpBudget = () => { const d = today(); if (otpDay.d !== d) otpDay = { d, n: 0 }; if (otpDay.n >= OTP_DAY_MAX) { if (otpDay.n === OTP_DAY_MAX) { otpDay.n++; notifyAdmin('קודי אימות: הגענו לתקרה היומית', `נשלחו היום ${OTP_DAY_MAX} קודי אימות. עד מחר הכניסה היא עם הקוד האישי, וההרשמה ממשיכה בלי אימות.`); } return false; } otpDay.n++; return true; };
function otpGate(phone) { const now = Date.now(), o = otps.get(phone) || { sent: [] }; o.sent = o.sent.filter(x => x > now - 3600000); if (o.sent.length && now - o.sent[o.sent.length - 1] < 40000) return { wait: Math.ceil((40000 - (now - o.sent[o.sent.length - 1])) / 1000) }; if (o.sent.length >= 5) return { blocked: true }; return { o }; }
app.get('/api/otp', (_, res) => res.json({ on: otpOn() }));
app.post('/api/otp/send', limit(10, 600000), async (req, res) => {
  if (!otpOn()) return bad(res, 'קוד אימות לא פעיל כרגע');
  const phone = phoneNorm(req.body?.phone), purpose = req.body?.purpose === 'join' ? 'join' : 'login', channel = req.body?.channel === 'voice' ? 'voice' : 'sms';
  if (!/^05\d{8}$/.test(phone)) return bad(res, 'נא להזין מספר נייד ישראלי תקין');
  const mem = db.prepare("SELECT id, box_status FROM members WHERE phone=?").get(phone);
  if (purpose === 'login' && (!mem || mem.box_status === 'cancelled')) return bad(res, 'המספר הזה לא רשום אצלנו – אפשר להצטרף ולקבל קופה', 404);
  if (purpose === 'join' && mem) return bad(res, 'המספר הזה כבר רשום – היכנסו לאזור האישי', 409);
  const g = otpGate(phone); if (g.wait) return bad(res, `אפשר לבקש קוד נוסף בעוד ${g.wait} שניות`, 429); if (g.blocked) return bad(res, 'נשלחו יותר מדי קודים למספר הזה. נסו שוב בעוד שעה', 429);
  try { if (!otpBudget()) throw new Error('daily ceiling'); const code = await otpSend(phone, channel); otps.set(phone, { h: otpHash(phone, code), exp: Date.now() + 10 * 60000, tries: 0, purpose, sent: [...g.o.sent, Date.now()], ok: false }); res.json({ ok: true, channel }); }
  catch (e) { console.error('otp', e.message); if (purpose === 'join') { otps.set(phone, { h: '', exp: Date.now() + 30 * 60000, tries: 0, purpose, sent: [...g.o.sent, Date.now()], ok: true }); if (e.message !== 'daily ceiling') notifyAdmin('קוד אימות לא נשלח', `הרשמה של ${phone} המשיכה בלי אימות, כי מסר גו לא שלח קוד: ${String(e.message).slice(0, 120)}`); return res.json({ ok: true, skipped: true }); } bad(res, channel === 'voice' ? 'לא הצלחנו להתקשר כרגע. נסו בהודעת SMS' : 'לא הצלחנו לשלוח הודעה כרגע. נסו בהודעה קולית', 502); }
});
function otpCheck(phone, code, purpose) {
  const o = otps.get(phone); if (!o || !o.h || o.purpose !== purpose || o.exp < Date.now()) return 'הקוד פג תוקף. בקשו קוד חדש';
  if (o.tries >= 5) return 'יותר מדי ניסיונות. בקשו קוד חדש';
  const a = Buffer.from(otpHash(phone, String(code || '').replace(/\D/g, ''))), b = Buffer.from(o.h);
  if (!crypto.timingSafeEqual(a, b)) { o.tries++; return 'הקוד לא נכון'; }
  return '';
}
app.post('/api/otp/login', limit(20, 600000), (req, res) => {
  const phone = phoneNorm(req.body?.phone); const e = otpCheck(phone, req.body?.code, 'login'); if (e) return bad(res, e);
  const m = db.prepare("SELECT id FROM members WHERE phone=? AND box_status!='cancelled'").get(phone); if (!m) return bad(res, 'המספר הזה לא רשום אצלנו', 404);
  otps.get(phone).h = ''; res.cookie('rm', sign({ m: m.id, exp: Date.now() + 365 * 864e5 }), cookieOpts); res.json({ ok: true });
});
// sign-up: the number is confirmed first, then the form may be sent within half an hour
app.post('/api/otp/verify', limit(20, 600000), (req, res) => { const phone = phoneNorm(req.body?.phone); const e = otpCheck(phone, req.body?.code, 'join'); if (e) return bad(res, e); const o = otps.get(phone); o.h = ''; o.ok = true; o.exp = Date.now() + 30 * 60000; res.json({ ok: true }); });
const otpJoinOk = phone => { if (!otpOn()) return true; const o = otps.get(phone); return !!(o && o.ok && o.purpose === 'join' && o.exp > Date.now()); };
app.get('/api/admin/otp', aAuth, (_, res) => res.json({ on: getKV('otp').on !== false, ready: !!(mgCfg().user && mgCfg().token) }));
app.put('/api/admin/otp', aAuth, (req, res) => { setKV('otp', { on: !!req.body?.on }); res.json({ ok: true }); });
app.post('/api/admin/otp/test', aAuth, limit(8, 600000), async (req, res) => { const phone = phoneNorm(req.body?.phone); if (!/^05\d{8}$/.test(phone)) return bad(res, 'נא להזין מספר נייד לבדיקה'); if (!(mgCfg().user && mgCfg().token)) return bad(res, 'קודם מחברים את מסר גו'); try { await otpSend(phone, req.body?.channel === 'voice' ? 'voice' : 'sms'); res.json({ ok: true }); } catch (e) { res.json({ ok: false, error: String(e.message).slice(0, 160) }); } });
// SMS and phone-call providers are connected the same way: an address with {phone} and {text} that we POST to.
async function viaProvider(kind, phone, text) {
  if (kind === 'call' && unseal(getKV('yemot').key)) return ymCall(phone, text);
  if (kind === 'sms' && unseal(getKV('mesergo').token)) return mgSms(phone, text);
  const tpl = getKV(kind).url; if (!tpl) return { status: 'queued', info: 'ממתין לחיבור ספק ' + (kind === 'sms' ? 'SMS' : 'שיחות') };
  if (!/^https:\/\//i.test(tpl)) return { status: 'failed', info: 'כתובת הספק חייבת להתחיל ב-https' };
  const r = await post(tpl.replace(/\{phone\}/g, encodeURIComponent(phone)).replace(/\{text\}/g, encodeURIComponent(text)), '');
  // some providers answer 200 even when they refuse, so keep the start of the answer for the log
  return { status: r.status < 300 ? 'sent' : 'failed', info: (r.status + ' ' + String(r.body || '').replace(/\s+/g, ' ')).slice(0, 140) };
}
app.post('/api/admin/reminders/test', aAuth, limit(10, 600000), async (req, res) => {
  const kind = req.body?.kind === 'call' ? 'call' : 'sms', phone = phoneNorm(req.body?.phone); if (!/^05\d{8}$/.test(phone)) return bad(res, 'נא להזין מספר נייד לבדיקה');
  if (!getKV(kind).url && !(kind === 'call' && unseal(getKV('yemot').key)) && !(kind === 'sms' && unseal(getKV('mesergo').token))) return bad(res, 'קודם מחברים ספק');
  try { res.json(await viaProvider(kind, phone, reminderText({ first: 'ישראל', last: 'ישראלי', box_no: 1, prayer: 'שחרית', amount: 1, phone }, kind))); } catch (e) { res.json({ status: 'failed', info: String(e.message).slice(0, 140) }); }
});
// ---- wordings the office can edit: daily reminder per channel, welcome message, one-off sends ----
const MSG0 = {
  sms: '{שם}, בוקר טוב! הגיע הזמן לשקל של היום בקופה של רבינו ({תפילה}). בזכותך עוד יהודי יזכה להגיע לאומן.',
  call: 'שלום {שם}. זוהי תזכורת מרבינו שלי. נא לא לשכוח לשים היום שקל בקופה. בזכותך עוד יהודי יזכה להגיע לאומן. תודה רבה ויום טוב.',
  mailSubject: 'השקל של היום לרבינו 🔥',
  mail: '{שם}, בוקר טוב ☀️\nהגיע הזמן לשקל של היום בקופה של רבינו ({תפילה}).\nבזכותך עוד יהודי יזכה להגיע לאומן 🔥',
  otpSms: 'קוד האימות שלך לרבינו שלי: {קוד}',
  otpVoice: 'שלום. קוד האימות שלך לרבינו שלי הוא {קוד}. שוב. {קוד}',
  first: 'רבינו שלי: שלום {שם}, זו הודעה ראשונה ממיזם קופות הצדקה לאומן. נרשמת אצלנו עם קופה מס׳ {קופה}, ומעכשיו נעדכן אותך כאן. לאישור או להסרה: {הסרה}',
  welcome: 'שלום {שם}, ברוך הבא לרבינו שלי!\nהקופה שלך היא מספר {קופה}.\nלאזור האישי: {קישור}\nטלפון: {טלפון}\nקוד אישי: {קוד}'
};
const MSG_MAX = { first: 300, otpSms: 160, otpVoice: 300, sms: 400, call: 500, mailSubject: 120, mail: 1500, welcome: 600 };
const msgs = () => { const k = getKV('msgs'), o = {}; for (const f in MSG0) o[f] = typeof k[f] === 'string' && k[f].trim() ? k[f] : MSG0[f]; return o; };
const siteUrl = () => (process.env.BASE_URL || '').replace(/\/+$/, '');
const fillMsg = (t, m) => String(t).replace(/\{שם מלא\}/g, `${m.first || ''} ${m.last || ''}`.trim()).replace(/\{שם\}/g, m.first || '').replace(/\{קופה\}/g, m.box_no || '').replace(/\{תפילה\}/g, m.prayer || '').replace(/\{סכום\}/g, m.amount || 1).replace(/\{עיר\}/g, m.city || '').replace(/\{טלפון\}/g, m.phone || '').replace(/\{קישור\}/g, siteUrl() + '/me').replace(/\{הסרה\}/g, siteUrl() + '/x/' + xTok(m.id || 0));
const noEmoji = s => String(s).replace(/[☀-➿\u{1F300}-\u{1FAFF}️]/gu, '').replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+([,.!?:])/g, '$1').trim();
const reminderText = (m, kind) => { const t = msgs(); return kind === 'mail' ? fillMsg(t.mail, m) : noEmoji(fillMsg(kind === 'call' ? t.call : t.sms, m)); };
app.get('/api/admin/messages', aAuth, (_, res) => res.json({ ...msgs(), defaults: MSG0, max: MSG_MAX, site: siteUrl(), log: getKV('sends').list || [] }));
app.put('/api/admin/messages', aAuth, (req, res) => { const b = req.body || {}, k = getKV('msgs'); for (const f in MSG0) if (b[f] !== undefined) { const v = String(b[f]).replace(/\r/g, '').trim().slice(0, MSG_MAX[f]); if (/^otp/.test(f) && v && !v.includes('{קוד}')) return bad(res, 'בנוסח של קוד האימות חייב להופיע {קוד}'); if (f === 'first' && v && !v.includes('{הסרה}')) return bad(res, 'בהודעה הראשונה חייב להופיע {הסרה} – לפי החוק צריך לתת דרך להסרה'); if (!v || v === MSG0[f]) delete k[f]; else k[f] = v; } setKV('msgs', k); res.json({ ok: true, ...msgs() }); });
// one-off SMS to a group of members, written by the office
const SEND_TO = { all: "box_status!='cancelled'", sms: "box_status!='cancelled' AND remind_channel='sms'", delivered: "box_status='delivered'", waiting: "box_status IN ('new','out')" };
const NOT_OUT = " AND IFNULL(optout_at,'')=''";
const sendGroup = to => SEND_TO[to] ? db.prepare(`SELECT * FROM members WHERE ${SEND_TO[to]}${NOT_OUT} AND phone LIKE '05%' ORDER BY id`).all() : [];
let sending = false;
app.get('/api/admin/send/count', aAuth, (req, res) => { const o = {}; for (const k in SEND_TO) o[k] = sendGroup(k).length; res.json({ counts: o, busy: sending, smsReady: !!(unseal(getKV('mesergo').token) || getKV('sms').url) }); });
app.post('/api/admin/send', aAuth, limit(6, 600000), async (req, res) => {
  const b = req.body || {}; const text = String(b.text || '').replace(/\r/g, '').trim().slice(0, 400); if (text.length < 3) return bad(res, 'נא לכתוב הודעה');
  if (!(unseal(getKV('mesergo').token) || getKV('sms').url)) return bad(res, 'קודם מחברים ספק SMS בהגדרות');
  const list = sendGroup(String(b.to || '')); if (!list.length) return bad(res, 'אין נמענים בקבוצה הזו');
  if (+b.count !== list.length) return bad(res, `מספר הנמענים השתנה ל-${list.length}. נא לאשר שוב`, 409);
  if (sending) return bad(res, 'שליחה קודמת עדיין רצה', 409);
  sending = true; const rec = { at: new Date().toISOString(), to: b.to, text, n: list.length, sent: 0, failed: 0, done: false, lastError: '' };
  const save = () => { const k = getKV('sends'); k.list = [rec, ...(k.list || []).filter(x => x.at !== rec.at)].slice(0, 15); setKV('sends', k); }; save();
  res.json({ ok: true, n: list.length });
  try { for (const m of list) { try { const r = await viaProvider('sms', m.phone, noEmoji(fillMsg(text, m))); if (r.status === 'sent') rec.sent++; else { rec.failed++; rec.lastError = r.info || ''; } } catch (e) { rec.failed++; rec.lastError = String(e.message).slice(0, 100); } if ((rec.sent + rec.failed) % 10 === 0) save(); await new Promise(x => setTimeout(x, 120)); } }
  finally { rec.done = true; save(); sending = false; }
});
// first message to people the office added by hand: who sends it, that it is the first, and a way out (Communications Law 30A)
let firstBusy = false;
app.post('/api/admin/members/first', aAuth, limit(10, 600000), async (req, res) => {
  const ids = (req.body?.ids || []).map(Number).filter(Boolean).slice(0, 500); if (!ids.length) return bad(res, 'לא נבחרו קופות');
  if (!(unseal(getKV('mesergo').token) || getKV('sms').url)) return bad(res, 'קודם מחברים ספק SMS בהגדרות');
  if (firstBusy) return bad(res, 'שליחה קודמת עדיין רצה', 409); firstBusy = true;
  const out = { sent: 0, failed: 0, skipped: 0, lastError: '' };
  try {
    for (const id of ids) {
      const m = db.prepare('SELECT * FROM members WHERE id=?').get(id);
      if (!m || m.optout_at || !/^05\d{8}$/.test(m.phone || '')) { out.skipped++; continue; }
      try { const r = await viaProvider('sms', m.phone, noEmoji(fillMsg(msgs().first, m)));
        if (r.status === 'sent') { out.sent++; db.prepare("UPDATE members SET welcome_at=datetime('now') WHERE id=?").run(m.id); } else { out.failed++; out.lastError = r.info || ''; } }
      catch (e) { out.failed++; out.lastError = String(e.message).slice(0, 100); }
      await new Promise(x => setTimeout(x, 120));
    }
  } finally { firstBusy = false; }
  res.json({ ok: true, ...out });
});
const xPage = (body) => `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>רבינו שלי</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1633;color:#f3ead6;font-family:Arial,sans-serif;text-align:center;padding:24px}main{max-width:420px}img{width:120px}h1{color:#e5b64f;font-size:26px}p{font-size:17px;line-height:1.6}button{display:block;width:100%;margin:12px 0;padding:16px;border:0;border-radius:14px;font-size:18px;font-weight:700;cursor:pointer}.y{background:#e5b64f;color:#0d1633}.n{background:transparent;color:#f3ead6;box-shadow:inset 0 0 0 1px rgba(243,234,214,.5)}</style></head><body><main><img src="/logo.png" alt="רבינו שלי" onerror="this.remove()">${body}</main></body></html>`;
app.get('/x/:t', (req, res) => {
  const m = db.prepare('SELECT id, first, box_no, optout_at, consent_at FROM members WHERE id=?').get(xId(req.params.t)); res.setHeader('Cache-Control', 'no-store');
  if (!m) return res.status(404).send(xPage('<h1>הקישור לא תקין</h1><p>אפשר לפנות אלינו בקו המידע.</p>'));
  const t = req.params.t.replace(/[^\w.-]/g, '');
  res.send(xPage(m.optout_at ? `<h1>הוסרת מרשימת התפוצה</h1><p>${m.first ? m.first.replace(/[<>&"]/g, '') + ', ' : ''}לא נשלח אליך יותר הודעות.</p><form method="post" action="/x/${t}"><input type="hidden" name="a" value="yes"><button class="y">טעות, אני רוצה לקבל עדכונים</button></form>`
    : `<h1>שלום${m.first ? ' ' + m.first.replace(/[<>&"]/g, '') : ''}</h1><p>נרשמת למיזם "רבינו שלי" עם קופה מס׳ ${m.box_no}.${m.consent_at ? '<br>כבר אישרת לקבל מאיתנו עדכונים.' : ''}</p><form method="post" action="/x/${t}"><input type="hidden" name="a" value="yes"><button class="y">אני מאשר לקבל עדכונים</button></form><form method="post" action="/x/${t}"><input type="hidden" name="a" value="no"><button class="n">הסירו אותי</button></form>`));
});
app.post('/x/:t', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
  const id = xId(req.params.t); if (!id) return res.status(404).send(xPage('<h1>הקישור לא תקין</h1>'));
  if (req.body?.a === 'no') db.prepare("UPDATE members SET optout_at=datetime('now'), remind_channel='none' WHERE id=?").run(id);
  else db.prepare("UPDATE members SET consent_at=datetime('now'), optout_at='' WHERE id=?").run(id);
  res.send(xPage(req.body?.a === 'no' ? '<h1>הוסרת בהצלחה</h1><p>לא נשלח אליך יותר הודעות.</p>' : '<h1>תודה!</h1><p>אישרת לקבל עדכונים מ"רבינו שלי".</p>'));
});
async function tickReminders() {
  const now = new Date(); const hm = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' }); const dow = String(new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' })).getDay()); const t = today();
  if (offName(t)) return;
  const due = db.prepare("SELECT * FROM members WHERE remind_channel!='none' AND box_status!='cancelled' AND IFNULL(optout_at,'')='' AND remind_time=? AND instr(remind_days, ?)>0 AND id NOT IN (SELECT member_id FROM checkins WHERE day=?) AND id NOT IN (SELECT member_id FROM reminders WHERE day=?)").all(hm, dow, t, t);
  for (const m of due) {
    let status = 'queued', info = '';
    try {
      if (m.remind_channel === 'email') { status = (await sendMail(m.email, fillMsg(msgs().mailSubject, m), `<div dir="rtl" style="font-family:Arial;font-size:16px;line-height:1.7;white-space:pre-line">${reminderText(m, 'mail').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}<br><br><a href="${process.env.BASE_URL || ''}/me">סימון "שמתי היום" ←</a></div>`)) ? 'sent' : 'queued'; if (status === 'queued') info = 'מייל לא מחובר'; }
      else if (m.remind_channel === 'sms' || m.remind_channel === 'call') ({ status, info } = await viaProvider(m.remind_channel, m.phone, reminderText(m, m.remind_channel)));
      else info = 'ממתין לחיבור ספק ' + ({ sms: 'SMS', whatsapp: 'וואטסאפ', call: 'שיחות' }[m.remind_channel] || '');
    } catch (e) { status = 'failed'; info = e.message.slice(0, 100); }
    db.prepare('INSERT OR IGNORE INTO reminders(member_id,channel,day,status,info) VALUES(?,?,?,?,?)').run(m.id, m.remind_channel, t, status, info);
  }
}
setInterval(() => tickReminders().catch(e => console.error('reminders', e.message)), 60000).unref();

// ---------- phone line: Yemot HaMashiach "API extension" ----------
// Their switch calls this address on every step of a call and reads back what we answer.
// Everything a member can do on the site, by keys: mark today, hear the box state, order a pickup,
// set the reminder, change the daily amount, join, or sign in from another phone.
const ivrCfg = () => { const k = getKV('ivr'); if (!k.key) { k.key = crypto.randomBytes(18).toString('base64url'); setKV('ivr', k); } return { key: k.key, record: k.record || '', on: k.on !== false }; };
const ivrCalls = new Map(); // call id -> { n, expect, mid, d, empty, tries, t }
setInterval(() => { const old = Date.now() - 30 * 60000; for (const [k, v] of ivrCalls) if (v.t < old) ivrCalls.delete(k); }, 60000).unref();
// their text-to-speech item: no dots, hyphens or separators inside a sentence; sentences are joined with dots
const ivrClean = s => String(s).replace(/[.\-=&"'*#|]/g, ' ').replace(/\s+/g, ' ').replace(/\s+,/g, ',').replace(/,{2,}/g, ',').replace(/^,|,$/g, '').trim();
const ivrSay = (lines, menu) => [[].concat(lines).filter(Boolean).map(ivrClean).filter(Boolean).join(', '), menu ? ivrClean(menu) : ''].filter(Boolean).map(x => 't-' + x).join('.');
const ivrAsk = (c, expect, lines, { max = 1, min = 1, keys = '', timeout = 8, menu = '' } = {}) => { c.expect = expect; c.n++; return `read=${ivrSay(lines, menu)}=v${c.n},,${max},${min},${timeout},NO,yes,no,,${keys},2,Ok,None,,no`; };
const ivrEnd = lines => `id_list_message=${ivrSay(lines)}&go_to_folder=hangup`;
const ivrNum = n => String(Math.round(+n || 0));
const ivrTime = t => { const [h, m] = String(t || '07:30').split(':').map(Number); return m ? `${h} ו ${m} דקות` : `${h}`; };
const CHN = { call: 'בשיחת טלפון', sms: 'בהודעת SMS', whatsapp: 'בוואטסאפ', email: 'במייל', none: 'כבויה' };
const IVR_MAIN = 'לסימון ששמתם היום, הקישו 1, למצב הקופה, הקישו 2, להזמנת שליח, הקישו 3, לתזכורת היומית, הקישו 4, לשינוי הסכום היומי, הקישו 5, למצב המיזם, הקישו 6, לסיום, הקישו 9';
const IVR_GUEST = 'להצטרפות וקבלת קופה, הקישו 1, אם אתם רשומים במספר אחר, הקישו 2, לשמיעה על המיזם, הקישו 3, לסיום, הקישו 9';
const ivrMain = (c, m, pre) => ivrAsk(c, 'main', [].concat(pre || []), { keys: '1234569', menu: IVR_MAIN });
const ivrGuest = (c, pre) => ivrAsk(c, 'guest', [].concat(pre || []), { keys: '1239', menu: IVR_GUEST });
const ivrAbout = () => { const s = stats(); return [`במיזם רבינו שלי שמים כל בוקר שקל בקופה`, `הכסף מממן כרטיסי טיסה לאומן ליהודים שידם אינה משגת`, `עד היום הצטרפו ${ivrNum(s.boxes)} קופות ב ${ivrNum(s.cities)} ערים`, s.tickets ? `בקצב הזה נממן ${ivrNum(s.tickets)} כרטיסים` : '']; };
const ivrState = m => { const b = boxState(m); const open = db.prepare("SELECT 1 FROM collections WHERE member_id=? AND kind='pickup' AND status IN ('requested','scheduled')").get(m.id);
  return [`קופה מספר ${m.box_no}`, m.box_status === 'delivered' ? '' : 'הקופה עוד לא נמסרה אליכם', `בקופה אמורים להיות כ ${ivrNum(b.balance)} שקלים`, `רצף של ${ivrNum(b.streak)} ימים`, b.checkedToday ? 'היום כבר סימנתם' : (b.todayOff ? `היום ${b.todayOff} ולא שמים` : 'היום עוד לא סימנתם'), `התזכורת היומית ${CHN[m.remind_channel] || 'כבויה'}${m.remind_channel !== 'none' ? ' בשעה ' + ivrTime(m.remind_time) : ''}`, open ? 'יש בקשת איסוף פתוחה והשליח בדרך' : '']; };
function ivrStep(q) {
  const id = String(q.ApiCallId || '').slice(0, 80); if (!id) return ivrEnd('שגיאה בזיהוי השיחה');
  if (q.hangup === 'yes') { ivrCalls.delete(id); return 'noop=bye'; }
  let c = ivrCalls.get(id); const caller = phoneNorm(q.ApiPhone);
  if (!c) { let n = 0; for (const k in q) { const x = /^v(\d+)$/.exec(k); if (x) n = Math.max(n, +x[1]); } c = { n, expect: 'start', mid: 0, d: {}, empty: 0, tries: 0 }; ivrCalls.set(id, c); }
  c.t = Date.now();
  const raw = c.expect === 'start' ? '' : String(q['v' + c.n] ?? 'None'); const v = raw === 'None' ? '' : raw.replace(/\D/g, '');
  let m = c.mid ? db.prepare('SELECT * FROM members WHERE id=?').get(c.mid) : (/^05\d{8}$/.test(caller) ? db.prepare("SELECT * FROM members WHERE phone=? AND box_status!='cancelled'").get(caller) : null);
  if (c.expect !== 'start' && !v) { if (++c.empty >= 3) { ivrCalls.delete(id); return ivrEnd('לא התקבלה הקשה  להתראות'); } return m ? ivrMain(c, m, 'לא התקבלה הקשה') : ivrGuest(c, 'לא התקבלה הקשה'); }
  c.empty = 0;
  const back = pre => m ? ivrMain(c, m, pre) : ivrGuest(c, pre);
  switch (c.expect) {
    case 'start': return m ? ivrMain(c, m, `שלום ${m.first}`) : ivrGuest(c, 'שלום, הגעתם לקו רבינו שלי');
    case 'main': {
      if (!m) return ivrGuest(c);
      if (v === '1') { const off = offName(today()); if (off) return back(off === 'שבת' ? 'שבת שלום  בשבת לא שמים' : `היום ${off}  חג שמח  היום לא שמים`); db.prepare('INSERT OR IGNORE INTO checkins(member_id,day) VALUES(?,?)').run(m.id, today()); const b = boxState(m); return back(['נרשם  יישר כח', `רצף של ${ivrNum(b.streak)} ימים`, `בקופה כ ${ivrNum(b.balance)} שקלים`]); }
      if (v === '2') return back(ivrState(m));
      if (v === '3') { if (db.prepare("SELECT 1 FROM collections WHERE member_id=? AND kind='pickup' AND status IN ('requested','scheduled')").get(m.id)) return back('כבר יש בקשת איסוף פתוחה והשליח בדרך'); const b = boxState(m); if (b.balance < MIN_EMPTY) return back([`בקופה כ ${ivrNum(b.balance)} שקלים`, `אפשר להזמין איסוף מ ${MIN_EMPTY} שקלים`]); return ivrAsk(c, 'pickup', [`בקופה כ ${ivrNum(b.balance)} שקלים`, 'לאישור הזמנת שליח הקישו 1', 'לחזרה הקישו 2'], { keys: '12' }); }
      if (v === '4') return ivrAsk(c, 'remind', [`התזכורת היומית כרגע ${CHN[m.remind_channel] || 'כבויה'}${m.remind_channel !== 'none' ? ' בשעה ' + ivrTime(m.remind_time) : ''}`, 'לתזכורת בשיחת טלפון הקישו 1', 'לתזכורת בהודעת SMS הקישו 2', 'לביטול התזכורת הקישו 3', 'לשינוי שעת התזכורת הקישו 4', 'לחזרה הקישו 9'], { keys: '12349' });
      if (v === '5') return ivrAsk(c, 'amount', [`הסכום היומי שלכם הוא ${ivrNum(m.amount)} שקלים`, 'הקישו את הסכום החדש בשקלים ואחריו סולמית'], { max: 3, min: 1, timeout: 10 });
      if (v === '6') return back(ivrAbout());
      if (v === '9') { ivrCalls.delete(id); return ivrEnd('תודה ולהתראות  נתראה באומן'); }
      return back('הקשה לא מוכרת');
    }
    case 'pickup': { if (!m) return ivrGuest(c); if (v !== '1') return back('ההזמנה לא נרשמה'); const b = boxState(m); if (b.balance < MIN_EMPTY || db.prepare("SELECT 1 FROM collections WHERE member_id=? AND kind='pickup' AND status IN ('requested','scheduled')").get(m.id)) return back('לא ניתן להזמין איסוף כרגע'); db.prepare("INSERT INTO collections(member_id,kind,amount_est,preferred,note) VALUES(?,?,?,?,?)").run(m.id, 'pickup', b.balance, '', 'הוזמן בקו הטלפוני'); notifyAdmin(`בקשת איסוף – קופה #${m.box_no}`, `${m.first} ${m.last}, ${m.street} ${m.house} ${m.city} · כ-₪${b.balance} · הוזמן בקו הטלפוני`); return back('הבקשה נרשמה  שליח יתאם איתכם את האיסוף'); }
    case 'remind': {
      if (!m) return ivrGuest(c);
      if (v === '1' || v === '2') { const ch = v === '1' ? 'call' : 'sms'; db.prepare('UPDATE members SET remind_channel=? WHERE id=?').run(ch, m.id); return back(`מעכשיו התזכורת תגיע ${CHN[ch]} בשעה ${ivrTime(m.remind_time)}`); }
      if (v === '3') { db.prepare("UPDATE members SET remind_channel='none' WHERE id=?").run(m.id); return back('התזכורת בוטלה'); }
      if (v === '4') return ivrAsk(c, 'rtime', ['הקישו את שעת התזכורת בארבע ספרות', 'למשל 0 7 3 0 לשבע וחצי בבוקר'], { max: 4, min: 4, timeout: 12 });
      return back();
    }
    case 'rtime': { if (!m) return ivrGuest(c); const h = +v.slice(0, 2), mi = +v.slice(2, 4); if (v.length !== 4 || h > 23 || mi > 59) return back('השעה לא תקינה והתזכורת לא שונתה'); const t = v.slice(0, 2) + ':' + v.slice(2, 4); db.prepare('UPDATE members SET remind_time=? WHERE id=?').run(t, m.id); return back([`שעת התזכורת עודכנה ל ${ivrTime(t)}`, m.remind_channel === 'none' ? 'שימו לב שהתזכורת כבויה  אפשר להפעיל אותה בתפריט התזכורת' : '']); }
    case 'amount': { if (!m) return ivrGuest(c); const a = +v; if (!(a >= 1 && a <= 100)) return back('אפשר לבחור סכום בין שקל אחד למאה שקלים  הסכום לא שונה'); db.prepare('UPDATE members SET amount=? WHERE id=?').run(a, m.id); statsCache.t = 0; return back(`הסכום היומי עודכן ל ${ivrNum(a)} שקלים`); }
    case 'guest': {
      if (v === '1') { if (/^05\d{8}$/.test(caller)) { if (db.prepare('SELECT 1 FROM members WHERE phone=?').get(caller)) return ivrGuest(c, 'המספר הזה כבר רשום אצלנו  אם ביטלתם את הקופה פנו אלינו לחידוש'); c.d = { phone: caller }; return ivrAsk(c, 'jpin', ['נרשום אתכם עם מספר הטלפון שממנו התקשרתם', 'בחרו קוד אישי בן ארבע ספרות לכניסה לאזור האישי באתר'], { max: 4, min: 4, timeout: 12 }); } return ivrAsk(c, 'jphone', ['הקישו את מספר הטלפון הנייד שלכם בעשר ספרות'], { max: 10, min: 10, timeout: 15 }); }
      if (v === '2') return ivrAsk(c, 'lphone', ['הקישו את מספר הטלפון הנייד שבו נרשמתם'], { max: 10, min: 10, timeout: 15 });
      if (v === '3') return ivrGuest(c, ivrAbout());
      if (v === '9') { ivrCalls.delete(id); return ivrEnd('תודה ולהתראות'); }
      return ivrGuest(c, 'הקשה לא מוכרת');
    }
    case 'jphone': { const p = phoneNorm(v); if (!/^05\d{8}$/.test(p)) return ivrGuest(c, 'המספר לא תקין'); if (db.prepare('SELECT 1 FROM members WHERE phone=?').get(p)) return ivrGuest(c, 'המספר הזה כבר רשום אצלנו'); c.d = { phone: p }; return ivrAsk(c, 'jpin', ['בחרו קוד אישי בן ארבע ספרות לכניסה לאזור האישי באתר'], { max: 4, min: 4, timeout: 12 }); }
    case 'jpin': { if (!/^\d{4}$/.test(v) || !c.d.phone) return ivrGuest(c, 'הקוד לא תקין'); c.d.pin = v; return ivrAsk(c, 'jrem', ['איך תרצו לקבל תזכורת יומית', 'בשיחת טלפון הקישו 1', 'בהודעת SMS הקישו 2', 'בלי תזכורת הקישו 3'], { keys: '123' }); }
    case 'jrem': {
      if (!c.d.phone || !c.d.pin) return ivrGuest(c);
      if (db.prepare('SELECT 1 FROM members WHERE phone=?').get(c.d.phone)) return ivrGuest(c, 'המספר הזה כבר רשום אצלנו');
      const ch = v === '1' ? 'call' : v === '2' ? 'sms' : 'none'; const boxNo = (db.prepare('SELECT MAX(box_no) m FROM members').get().m || 0) + 1;
      let code; do code = crypto.randomBytes(4).toString('base64url').replace(/[-_]/g, 'x').slice(0, 6); while (db.prepare('SELECT 1 FROM members WHERE ref_code=?').get(code));
      const rec = ivrCfg().record;
      const r = db.prepare('INSERT INTO members(box_no,first,last,phone,email,street,house,apt,city,region,lat,lng,notes,pin,amount,prayer,start_date,remind_channel,remind_time,ref_code,public,source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(boxNo, 'חבר', 'חדש מהטלפון', c.d.phone, '', '', '', '', '', 'אחר', null, null, 'הצטרף בקו הטלפוני. להשלים שם וכתובת' + (rec ? ` (הקלטה בימות המשיח, תיקייה ${rec}, קובץ ${c.d.phone})` : ' בשיחה חוזרת') + '.', hashPw(c.d.pin), 1, 'ויברך דוד', today(), ch, '07:30', code, 0, 'קו טלפוני');
      statsCache.t = 0; c.mid = r.lastInsertRowid; notifyAdmin(`קופה חדשה #${boxNo} – הצטרפות בטלפון`, `טלפון ${c.d.phone}. חסרים שם וכתובת${rec ? ', יש הקלטה בימות המשיח' : ', צריך לחזור אליו'}.`);
      const done = [`ברוכים הבאים  נרשמתם בהצלחה`, `הקופה שלכם היא מספר ${boxNo}`];
      if (rec) { c.expect = 'jrec'; c.n++; return `read=${ivrSay([...done, 'כדי שנביא אליכם את הקופה אמרו אחרי הצליל את שמכם המלא ואת הכתובת המלאה', 'בסיום הקישו סולמית'])}=v${c.n},,record,${rec},${c.d.phone},no,yes,no,2,90`; }
      m = db.prepare('SELECT * FROM members WHERE id=?').get(c.mid); return ivrMain(c, m, [...done, 'נציג יחזור אליכם לקבלת השם והכתובת למסירת הקופה']);
    }
    case 'jrec': return m ? ivrMain(c, m, 'תודה  ההקלטה נשמרה ונציג יביא אליכם את הקופה') : ivrGuest(c);
    case 'lphone': { const p = phoneNorm(v); if (!/^05\d{8}$/.test(p)) return ivrGuest(c, 'המספר לא תקין'); c.d = { lphone: p }; return ivrAsk(c, 'lpin', ['הקישו את הקוד האישי שלכם ואחריו סולמית'], { max: 6, min: 4, timeout: 12 }); }
    case 'lpin': { const x = c.d.lphone ? db.prepare("SELECT * FROM members WHERE phone=? AND box_status!='cancelled'").get(c.d.lphone) : null; if (!x || !checkPw(v, x.pin)) { if (++c.tries >= 3) { ivrCalls.delete(id); return ivrEnd('הפרטים לא נכונים  להתראות'); } return ivrGuest(c, 'מספר הטלפון או הקוד לא נכונים'); } c.mid = x.id; return ivrMain(c, x, `שלום ${x.first}`); }
  }
  return back();
}
const ivrKeyOk = k => { const a = Buffer.from(String(k || '')), b = Buffer.from(ivrCfg().key); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const ivrHandle = (req, res) => { const q = { ...(req.query || {}), ...(req.body && typeof req.body === 'object' ? req.body : {}) }; res.type('text/plain; charset=utf-8'); if (!ivrKeyOk(q.key)) return res.status(403).send('id_list_message=t-הקו אינו מחובר&go_to_folder=hangup'); if (!ivrCfg().on) return res.send(ivrEnd('הקו הטלפוני סגור כרגע  אפשר להיכנס לאתר')); try { res.send(ivrStep(q)); } catch (e) { console.error('ivr', e.message); res.send(ivrEnd('אירעה תקלה  נסו שוב מאוחר יותר')); } };
app.get('/ivr/yemot', ivrHandle); app.post('/ivr/yemot', express.urlencoded({ extended: false, limit: '20kb' }), ivrHandle);
app.get('/api/admin/ivr', aAuth, (req, res) => { const c = ivrCfg(); const site = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, ''); res.json({ on: c.on, record: c.record, link: site + '/ivr/yemot', ini: `type=api\napi_link=${site}/ivr/yemot\napi_add_0=key=${c.key}\napi_wait_answer_music_on_hold=yes`, joined: db.prepare("SELECT COUNT(*) n FROM members WHERE source='קו טלפוני'").get().n }); });
app.put('/api/admin/ivr', aAuth, (req, res) => { const b = req.body || {}, k = getKV('ivr'); if (b.on !== undefined) k.on = !!b.on; if (b.record !== undefined) { const r = String(b.record).trim(); if (r && !/^\/[\w\/]{1,40}$/.test(r)) return bad(res, 'תיקייה: מתחילה ב-/ ומכילה ספרות או אותיות באנגלית, למשל /9'); k.record = r.replace(/\/+$/, ''); } if (b.newKey) k.key = crypto.randomBytes(18).toString('base64url'); setKV('ivr', k); res.json({ ok: true }); });

// ---------- pages ----------
const pub = f => path.join(__dirname, 'public', f);
const canonHost = () => { try { return new URL(process.env.BASE_URL || '').host; } catch { return ''; } };
app.use((req, res, next) => {
  const h = canonHost(), host = String(req.get('host') || '');
  if (!h || host === h || req.method !== 'GET' || req.path.startsWith('/api/') || req.path.startsWith('/ivr/') || /^localhost|^127\./.test(host)) return next();
  res.redirect(301, `https://${h}${req.originalUrl}`);
});
app.get('/robots.txt', (req, res) => res.type('text/plain').send(`User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nDisallow: /me\nSitemap: ${process.env.BASE_URL || ''}/sitemap.xml\n`));
app.get('/sitemap.xml', (req, res) => { const b = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, ''), d = new Date().toISOString().slice(0, 10);
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[['/', 'daily', '1.0'], ['/terms.html', 'monthly', '0.3'], ['/accessibility.html', 'monthly', '0.3']].map(([p, f, pr]) => `<url><loc>${b}${p}</loc><lastmod>${d}</lastmod><changefreq>${f}</changefreq><priority>${pr}</priority></url>`).join('')}</urlset>`); });
// what WhatsApp, Facebook and Google read: full addresses, the canonical page, and who the site is
const absOg = (req, html) => {
  const b = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, ''), u = b + (req.path === '/index.html' ? '/' : req.path);
  const ver = String(process.env.GOOGLE_SITE_VERIFICATION || '').split(',').map(x => x.trim()).filter(x => /^[\w-]{10,120}$/.test(x)).map(x => `<meta name="google-site-verification" content="${x}">`).join('');
  const ld = JSON.stringify({ '@context': 'https://schema.org', '@graph': [
    { '@type': 'WebSite', '@id': b + '/#site', url: b + '/', name: 'רבינו שלי', inLanguage: 'he' },
    { '@type': 'Organization', '@id': b + '/#org', name: 'רבינו שלי', url: b + '/', logo: b + '/icon-512.png', description: 'קופת צדקה ליד התפילין: שקל אחד ביום, ובראש השנה השקלים הופכים לכרטיסי טיסה לאומן ליהודים שעוד לא זכו.' }] });
  return html.replace('content="/og.jpg"', `content="${b}/og.jpg?v=2"`).replace('<meta property="og:type"', `<link rel="canonical" href="${u}"><meta property="og:url" content="${u}"><meta property="og:site_name" content="רבינו שלי"><meta property="og:locale" content="he_IL"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="קופת רבינו שלי: שקל אחד ביום לרבינו"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${b}/og.jpg?v=2">${ver}<script type="application/ld+json">${ld}</script><meta property="og:type"`);
};
app.get(['/', '/index.html'], (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.send(absOg(req, fs.readFileSync(pub('index.html'), 'utf8'))); });
app.get(['/terms.html', '/accessibility.html'], (req, res) => { res.setHeader('Cache-Control', 'no-cache'); const b = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, ''); res.send(fs.readFileSync(pub(req.path.slice(1)), 'utf8').replace('</head>', `<link rel="canonical" href="${b}${req.path}"></head>`)); });
app.use(express.static(pub(''), { maxAge: '10m', setHeaders: (res, p) => { if (p.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); } }));
app.get(['/me', '/me/*'], (_, res) => res.sendFile(pub('me.html')));
app.get(['/admin', '/admin/*'], (_, res) => res.sendFile(pub('admin.html')));
app.get('/q', (req, res) => res.redirect(member(req) ? '/me' : '/?utm_source=box#join'));
app.get('/api/qr', async (req, res) => { const d = String(req.query.d || '').slice(0, 300); if (!d) return bad(res, 'd'); const c = /^#?[0-9a-f]{6}$/i.test(req.query.c || '') ? '#' + String(req.query.c).replace('#', '') : '#d4b06a';
  try { const svg = await QR.toString(d, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: c, light: '#0000' } }); res.setHeader('Cache-Control', 'public, max-age=86400'); res.type('image/svg+xml').send(svg); } catch { bad(res, 'qr'); } });
app.get('/r/:code', (req, res) => {
  const code = String(req.params.code).replace(/[^\w]/g, '').slice(0, 20);
  const e = v => String(v || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let html = fs.readFileSync(pub('index.html'), 'utf8');
  html = absOg(req, html.replace('<head>', `<head><meta name="rb-ref" content="${e(code)}">`));
  res.setHeader('Cache-Control', 'no-cache'); res.send(html);
});
app.get('*', (_, res) => res.sendFile(pub('index.html')));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('rabeinu up', PORT));
