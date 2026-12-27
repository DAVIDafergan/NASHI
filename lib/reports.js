// Income reports to Excel: money by month (one-time gifts, card installments, standing orders), by year,
// by campaign, by way of payment, and every standing order with what it brought in and what is still due.
// A standing order is one donation row: the monthly sum and for how many months. The charges themselves are
// made by the clearing provider, so the months of an order follow its schedule (as on the standing-orders
// screen) and the sheets say so.
const XLSX = require('./xlsx');

module.exports = function installReports(app, { db, bad, auth, own, isTest, myCamps, payWay, HOW_HE, donorsActive }) {
  const IL = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' });
  const ilDay = s => { const t = String(s || ''); if (!t) return null; const d = new Date(t.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? '' : 'Z')); if (isNaN(d)) return null; const p = Object.fromEntries(IL.formatToParts(d).map(x => [x.type, x.value])); return { y: +p.year, m: +p.month, d: +p.day }; };
  const mIdx = p => p.y * 12 + (p.m - 1);
  const MON = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
  const mName = i => `${MON[i % 12]} ${Math.floor(i / 12)}`;
  const dmy = (i, day) => `${String(Math.min(day, 28)).padStart(2, '0')}.${String(i % 12 + 1).padStart(2, '0')}.${Math.floor(i / 12)}`;
  const r2 = v => Math.round(v * 100) / 100;
  const KIND = { once: 'חד-פעמי', inst: 'תשלומים בכרטיס', monthly: 'הוראת קבע' };
  const CST = { draft: 'טיוטה', test: 'בדיקה', live: 'באוויר', ended: 'הסתיים' };
  const today = () => new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
  const send = (res, name, sheets) => { res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'); res.setHeader('Content-Disposition', `attachment; filename="report-${new Date().toISOString().slice(0, 10)}.xlsx"; filename*=UTF-8''${encodeURIComponent(name.replace(/[\\/:*?"<>|]+/g, ' ').trim())}.xlsx`); res.setHeader('Cache-Control', 'no-store'); res.send(XLSX.build(sheets)); };

  // one paid donation as a money schedule: which month each part of it comes in
  function plan(d, now) {
    const p = ilDay(d.paid_at || d.created); if (!p) return null;
    const s = mIdx(p), amt = +d.amount || 0, n = Math.max(1, +d.installments || 1);
    let o;
    if (d.monthly) { const months = n > 1 ? n : 0; o = { kind: 'monthly', months, per: r2(months ? amt / months : amt) }; }   // months 0 = no end date
    else if (n > 1) o = { kind: 'inst', months: n, per: r2(amt / n) };
    else o = { kind: 'once', months: 1, per: amt };
    o.s = s; o.day = p.d; o.d = d;
    o.last = o.months ? s + o.months - 1 : Infinity;
    o.done = now.i < s ? 0 : Math.min(o.last, now.i) - s + 1;                 // charges up to and including this month
    o.left = o.months ? Math.max(0, o.months - o.done) : null;
    o.amt = amt; o.lastPer = o.months > 1 ? r2(amt - o.per * (o.months - 1)) : o.per;   // the last charge takes the agorot left over
    o.got = o.kind === 'once' ? amt : o.months && o.done >= o.months ? amt : r2(o.per * o.done);
    o.due = o.kind === 'once' ? 0 : o.months ? r2(amt - o.got) : null;
    o.ended = o.months ? now.i > o.last || (now.i === o.last && now.d >= o.day) : false;
    if (o.kind === 'monthly' && !o.ended) { let nx = now.d < o.day ? now.i : now.i + 1; if (nx <= s) nx = s + 1; o.next = nx <= o.last ? nx : null; }
    return o;
  }
  const at = (o, i) => (i < o.s || i > o.last ? 0 : i === o.last ? o.lastPer : o.per);   // what this gift brings in month i

  function sheets(rows, { title, multi }) {
    const t = ilDay(new Date().toISOString()), now = { i: mIdx(t), d: t.d };
    const P = rows.map(d => plan(d, now)).filter(Boolean);
    const sum = (a, f) => r2(a.reduce((x, o) => x + (+f(o) || 0), 0));
    const by = k => P.filter(o => o.kind === k);
    const orders = by('monthly'), live = orders.filter(o => !o.ended);
    const out = [];

    // ---- summary ----
    const thisMonth = sum(P, o => at(o, now.i));
    const endSoon = live.filter(o => o.months && o.last - now.i <= 2);
    out.push({ name: 'סיכום', title: `${title} · דוח הכנסות · הופק ${today()}`, cols: [{ h: 'נושא', w: 46 }, { h: 'מספר', t: 'int', w: 11 }, { h: 'סכום', t: 'money', w: 16 }], rows: [
      ['כל התרומות ששולמו (סכום כולל)', P.length, sum(P, o => o.d.amount)],
      ['  מתוכן חד-פעמיות', by('once').length, sum(by('once'), o => o.d.amount)],
      ['  מתוכן בתשלומים בכרטיס', by('inst').length, sum(by('inst'), o => o.d.amount)],
      ['  מתוכן הוראות קבע', orders.length, sum(orders, o => o.d.amount)],
      ['נכנס עד סוף החודש הנוכחי', '', sum(P, o => o.got)],
      [`נכנס ב${mName(now.i)}`, '', thisMonth],
      ['צפוי להיכנס בהמשך (הוראות קבע עם תאריך סיום ותשלומים)', '', sum(P, o => o.due)],
      ['הוראות קבע פעילות · סכום חודשי', live.length, sum(live, o => o.per)],
      ['  מתוכן בלי תאריך סיום', live.filter(o => !o.months).length, sum(live.filter(o => !o.months), o => o.per)],
      ['הוראות קבע שמסתיימות בשלושת החודשים הקרובים', endSoon.length, sum(endSoon, o => o.per)],
      ['הוראות קבע שהסתיימו', orders.length - live.length, ''],
    ] });

    // ---- month by month, from the first gift to this month ----
    const first = P.length ? Math.min(...P.map(o => o.s)) : now.i;
    const months = []; for (let i = now.i; i >= first; i--) months.push(i);    // newest first
    const mRow = i => { const o1 = sum(by('once'), o => at(o, i)), o2 = sum(by('inst'), o => at(o, i)), o3 = sum(orders, o => at(o, i));
      return [mName(i), o1, o2, o3, r2(o1 + o2 + o3), P.filter(o => o.s === i).length, orders.filter(o => o.s === i).length, orders.filter(o => at(o, i)).length]; };
    out.push({ name: 'לפי חודש', title: `הכנסות לפי חודש – ${title}`, cols: [{ h: 'חודש', w: 16 }, { h: 'חד-פעמי', t: 'money', w: 14, sum: 1 }, { h: 'תשלומים בכרטיס', t: 'money', w: 15, sum: 1 }, { h: 'הוראות קבע', t: 'money', w: 14, sum: 1 }, { h: 'סה"כ נכנס', t: 'money', w: 15, sum: 1 }, { h: 'תרומות חדשות', t: 'int', w: 12, sum: 1 }, { h: 'הוראות קבע חדשות', t: 'int', w: 13, sum: 1 }, { h: 'הוראות קבע שחויבו', t: 'int', w: 13 }],
      rows: months.map(mRow), totals: { label: 'סה"כ' } });

    // ---- year by year, when there is more than one ----
    const years = [...new Set(months.map(i => Math.floor(i / 12)))];
    if (years.length > 1) out.push({ name: 'לפי שנה', title: `הכנסות לפי שנה – ${title}`, cols: [{ h: 'שנה', w: 10 }, { h: 'חד-פעמי', t: 'money', w: 14, sum: 1 }, { h: 'תשלומים בכרטיס', t: 'money', w: 15, sum: 1 }, { h: 'הוראות קבע', t: 'money', w: 14, sum: 1 }, { h: 'סה"כ נכנס', t: 'money', w: 15, sum: 1 }, { h: 'תרומות חדשות', t: 'int', w: 12, sum: 1 }],
      rows: years.map(y => { const r = months.filter(i => Math.floor(i / 12) === y).map(mRow), c = k => r2(r.reduce((a, x) => a + x[k], 0)); return [String(y), c(1), c(2), c(3), c(4), c(5)]; }), totals: { label: 'סה"כ' } });

    // ---- by campaign (the whole organisation) ----
    if (multi) {
      const cs = [...new Map(P.map(o => [o.d.campaign_id, o.d])).values()];
      out.push({ name: 'לפי קמפיין', title: `הכנסות לפי קמפיין – ${title}`, cols: [{ h: 'קמפיין', w: 30 }, { h: 'סטטוס', w: 10 }, { h: 'תרומות', t: 'int', w: 10, sum: 1 }, { h: 'סה"כ גויס', t: 'money', w: 15, sum: 1 }, { h: 'חד-פעמי', t: 'money', w: 14, sum: 1 }, { h: 'תשלומים בכרטיס', t: 'money', w: 15, sum: 1 }, { h: 'הוראות קבע', t: 'money', w: 14, sum: 1 }, { h: 'נכנס עד היום', t: 'money', w: 15, sum: 1 }, { h: 'צפוי בהמשך', t: 'money', w: 14, sum: 1 }, { h: `נכנס ב${mName(now.i)}`, t: 'money', w: 15, sum: 1 }, { h: 'הוראות קבע פעילות', t: 'int', w: 13, sum: 1 }, { h: 'סכום חודשי פעיל', t: 'money', w: 15, sum: 1 }],
        rows: cs.map(c => { const L = P.filter(o => o.d.campaign_id === c.campaign_id), k = x => L.filter(o => o.kind === x), lv = k('monthly').filter(o => !o.ended);
          return [c.ctitle, CST[c.cstatus] || c.cstatus || '', L.length, sum(L, o => o.d.amount), sum(k('once'), o => o.d.amount), sum(k('inst'), o => o.d.amount), sum(k('monthly'), o => o.d.amount), sum(L, o => o.got), sum(L, o => o.due), sum(L, o => at(o, now.i)), lv.length, sum(lv, o => o.per)]; })
          .sort((a, b) => b[3] - a[3]), totals: { label: 'סה"כ' } });
    }

    // ---- the next twelve months ----
    const ahead = []; for (let i = now.i + 1; i <= now.i + 12; i++) ahead.push(i);
    out.push({ name: 'צפי 12 חודשים', title: `צפי הכנסות ל-12 החודשים הבאים לפי לוח הוראות הקבע והתשלומים – ${title}`, cols: [{ h: 'חודש', w: 16 }, { h: 'הוראות קבע', t: 'money', w: 14, sum: 1 }, { h: 'מתוכן בלי תאריך סיום', t: 'money', w: 16, sum: 1 }, { h: 'תשלומים בכרטיס', t: 'money', w: 15, sum: 1 }, { h: 'סה"כ צפוי', t: 'money', w: 15, sum: 1 }, { h: 'הוראות קבע פעילות', t: 'int', w: 13 }, { h: 'מסתיימות בחודש הזה', t: 'int', w: 14, sum: 1 }],
      rows: ahead.map(i => { const a = sum(live, o => at(o, i)), b = sum(live.filter(o => !o.months), o => at(o, i)), c = sum(by('inst'), o => at(o, i)); return [mName(i), a, b, c, r2(a + c), live.filter(o => at(o, i)).length, live.filter(o => o.last === i).length]; }), totals: { label: 'סה"כ' } });

    // ---- every standing order ----
    const st = o => o.ended ? 'הסתיימה' : !o.months ? 'פעילה · בלי תאריך סיום' : o.left <= 2 ? 'מסתיימת בקרוב' : 'פעילה';
    out.push({ name: 'הוראות קבע', title: `כל הוראות הקבע – ${title} · לפי לוח ההוראה (החיובים עצמם נעשים אצל ספק הסליקה)`, cols: [{ h: '#', t: 'int', w: 6, count: 1 }, { h: 'תורם', w: 22 }, { h: 'טלפון', w: 14 }, { h: 'אימייל', w: 24 }, ...(multi ? [{ h: 'קמפיין', w: 22 }] : []), { h: 'סטטוס', w: 18 }, { h: 'סכום לחודש', t: 'money', w: 13, sum: 1 }, { h: 'יום חיוב', t: 'int', w: 9 }, { h: 'חודשים', t: 'int', w: 9 }, { h: 'חיובים עד היום', t: 'int', w: 12 }, { h: 'נשארו', t: 'int', w: 9 }, { h: 'התחלה', t: 'date', w: 17 }, { h: 'חיוב אחרון', w: 12 }, { h: 'החיוב הבא', w: 12 }, { h: 'נכנס עד היום', t: 'money', w: 14, sum: 1 }, { h: 'צפוי בהמשך', t: 'money', w: 14, sum: 1 }, { h: 'התחייבות כוללת', t: 'money', w: 15, sum: 1 }],
      rows: orders.sort((a, b) => (a.ended - b.ended) || b.s - a.s).map((o, i) => [i + 1, o.d.anonymous ? `${o.d.name || ''} (אנונימי בדף)` : o.d.name, o.d.phone || '', o.d.email || '', ...(multi ? [o.d.ctitle] : []), st(o), o.per, o.day, o.months || '', o.done, o.left ?? '', o.d.paid_at || o.d.created, o.months ? dmy(o.last, o.day) : 'ללא', o.next ? dmy(o.next, o.day) : '', o.got, o.due ?? '', o.months ? +o.d.amount : '']),
      totals: { label: 'סה"כ' } });

    // ---- by way of payment ----
    const ways = new Map(); for (const o of P) { const w = HOW_HE[payWay(o.d)] || 'אחר', x = ways.get(w) || [0, 0, 0]; x[0]++; x[1] += +o.d.amount || 0; x[2] += o.got; ways.set(w, x); }
    out.push({ name: 'לפי אמצעי תשלום', title: `לפי אמצעי תשלום – ${title}`, cols: [{ h: 'אמצעי תשלום', w: 22 }, { h: 'תרומות', t: 'int', w: 10, sum: 1 }, { h: 'סה"כ גויס', t: 'money', w: 15, sum: 1 }, { h: 'נכנס עד היום', t: 'money', w: 15, sum: 1 }],
      rows: [...ways].sort((a, b) => b[1][1] - a[1][1]).map(([w, x]) => [w, x[0], r2(x[1]), r2(x[2])]), totals: { label: 'סה"כ' } });

    // ---- every gift (the whole organisation; a campaign has its own donations export) ----
    if (multi) out.push({ name: 'כל התרומות', title: `כל התרומות ששולמו – ${title}`, cols: [{ h: '#', t: 'int', w: 6, count: 1 }, { h: 'תאריך', t: 'date', w: 17 }, { h: 'קמפיין', w: 22 }, { h: 'שם התורם', w: 22 }, { h: 'סכום כולל', t: 'money', w: 13, sum: 1 }, { h: 'סוג', w: 14 }, { h: 'לחודש / לתשלום', t: 'money', w: 13 }, { h: 'חודשים / תשלומים', t: 'int', w: 11 }, { h: 'נכנס עד היום', t: 'money', w: 14, sum: 1 }, { h: 'אופן התשלום', w: 14 }, { h: 'טלפון', w: 14 }, { h: 'אימייל', w: 24 }, { h: 'הקדשה', t: 'wrap', w: 26 }],
      rows: [...P].sort((a, b) => String(b.d.paid_at || b.d.created).localeCompare(String(a.d.paid_at || a.d.created))).map((o, i) => [i + 1, o.d.paid_at || o.d.created, o.d.ctitle, o.d.name, +o.d.amount, o.kind === 'monthly' && !o.months ? 'הוראת קבע ללא סיום' : KIND[o.kind], o.kind === 'once' ? '' : o.per, o.kind === 'once' ? '' : o.months || '', o.got, HOW_HE[payWay(o.d)] || '', o.d.phone || '', o.d.email || '', o.d.dedication || '']), totals: { label: 'סה"כ' } });
    return out;
  }

  const Q = `SELECT d.*, c.title ctitle, c.status cstatus FROM donations d JOIN campaigns c ON c.id=d.campaign_id`;
  const noDon = req => req.user.sub && !req.user.sub.donations;
  // one campaign: open to every organisation, like the campaign's donations export
  app.get('/api/campaigns/:id/report.xlsx', auth, own, (req, res) => {
    if (noDon(req)) return bad(res, 'אין לכם הרשאה לדוחות התרומות', 403);
    const c = req.c, rows = db.prepare(`${Q} WHERE d.campaign_id=? AND d.status='paid' AND (d.test=? OR d.provider='import')`).all(c.id, isTest(c) ? 1 : 0);
    send(res, `${c.title} - דוח הכנסות`, sheets(rows, { title: c.title, multi: false }));
  });
  // the whole organisation, across its campaigns: part of the yearly subscription, like the donors book
  app.get('/api/reports/income.xlsx', auth, (req, res) => {
    const u = db.prepare('SELECT plan,plan_until,acct,plan_org,org_name,org FROM users WHERE id=?').get(req.user.oid) || {};
    if (!donorsActive(u) && req.user.role !== 'admin') return bad(res, 'דוח ההכנסות של כל העמותה כלול במנוי השנתי. דוח לכל קמפיין לבד נמצא בעמוד התרומות של הקמפיין.', 402);
    if (noDon(req) || (req.user.sub && req.user.sub.donors === false)) return bad(res, 'אין לכם הרשאה לדוחות התרומות', 403);
    const ids = myCamps(req); const org = u.org_name || u.org || 'העמותה';
    const rows = ids.length ? db.prepare(`${Q} WHERE d.campaign_id IN (${ids.map(() => '?').join(',')}) AND d.status='paid' AND d.test=0`).all(...ids) : [];
    send(res, `${org} - דוח הכנסות`, sheets(rows, { title: org, multi: true }));
  });
};
