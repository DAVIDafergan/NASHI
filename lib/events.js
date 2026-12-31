// Fundraising events: live event screens (styles from the screens app), pledges that show only on
// the screen (never added to the campaign total), and optional live campaign donations on the screen.
const crypto = require('crypto');

module.exports = function installEvents(app, { db, J, bad, auth, own, stats, isTest, safeUrl, SITE, pub, notify, senderOk }) {
  db.exec(`CREATE TABLE IF NOT EXISTS fr_events(id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER REFERENCES campaigns(id) ON DELETE CASCADE, key TEXT UNIQUE, name TEXT, at TEXT DEFAULT '', settings TEXT DEFAULT '{}', live_from TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS fr_pledges(id INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER REFERENCES fr_events(id) ON DELETE CASCADE, name TEXT, phone TEXT DEFAULT '', email TEXT DEFAULT '', amount INTEGER DEFAULT 0, dedication TEXT DEFAULT '', note TEXT DEFAULT '', status TEXT DEFAULT 'pledged', hidden INTEGER DEFAULT 0, sent_at TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS fr_pl_e ON fr_pledges(event_id);`);

  // rewards: a prize for the ambassadors (or the groups) who reach a set sum; shown on a rewards screen
  db.exec(`CREATE TABLE IF NOT EXISTS fr_rewards(id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER REFERENCES campaigns(id) ON DELETE CASCADE, title TEXT DEFAULT '', prize TEXT DEFAULT '', img TEXT DEFAULT '', scope TEXT DEFAULT 'amb', group_id INTEGER DEFAULT 0, target INTEGER DEFAULT 0, max_winners INTEGER DEFAULT 0, from_at TEXT DEFAULT '', until_at TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS fr_rw_c ON fr_rewards(campaign_id);`);
  try { db.exec("ALTER TABLE fr_rewards ADD COLUMN group_ids TEXT DEFAULT ''"); } catch { }
  for (const col of ["months INTEGER DEFAULT 1", "donation_id INTEGER DEFAULT 0", "sent_via TEXT DEFAULT ''", "team_id INTEGER DEFAULT 0", "prev_goal INTEGER DEFAULT -1"]) { try { db.exec('ALTER TABLE fr_pledges ADD COLUMN ' + col); } catch { } }
  // modern screens (event-live.html) + the decorated gala screen from the screens app (event-screen.html)
  const STYLES = {
    stage: { engine: 'modern' }, aurora: { engine: 'modern' }, gold: { engine: 'modern' }, paper: { engine: 'modern' }, score: { engine: 'modern' }, wall: { engine: 'modern' },
    gala: { engine: 'gala', skin: 'gala', layout: 'center' }
  };
  const FONTS = ['heebo', 'rubik', 'assistant', 'secular', 'suez', 'frank', 'david', 'bellefair'];
  const BASE = { theme: 'royal', layout: 'center', primary: '#D9B46A', bg1: '#0B1D3A', bg2: '#1E3A6E', text: '#FFFFFF', font: 'Heebo', showGoal: true, showTicker: true, showList: true, listCount: 8, showClock: true, showQr: true, popupStyle: 'card', popupSeconds: 7, sound: 'chime', volume: 0.8, confetti: true, bigThreshold: 1000, bigSound: 'fanfare', showAmount: true, roundUp: true, blessing: 'תזכו למצוות', goalMsg: 'הגענו ליעד! תודה!', speech: false, dedicationShow: true, latestFirst: true, dim: 0.35, idleMsg: '', countUp: true, wallCols: 3, logoScale: 1, screens: {}, skin: '', plaqueImg: '/ev/skin/plaque.webp', res: 'auto', tier1Name: '', tier2Name: '', tier3Name: '' };
  const shade = (hex, p) => { const n = parseInt(String(hex).slice(1), 16); const f = v => Math.max(0, Math.min(255, Math.round(v + (p < 0 ? v : 255 - v) * p / 100))); return '#' + [n >> 16, n >> 8 & 255, n & 255].map(v => f(v).toString(16).padStart(2, '0')).join(''); };
  const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
  const campOf = e => db.prepare('SELECT * FROM campaigns WHERE id=?').get(e.campaign_id);
  // the organisation's own logo, when neither the event nor the campaign has one
  const orgLogo = c => { try { return (db.prepare('SELECT logo FROM users WHERE id=?').get(c.user_id) || {}).logo || ''; } catch { return ''; } };

  // a commitments screen: ambassadors take a personal goal on stage; the screen adds up the goals they took
  const isCommit = e => J(e && e.settings).kind === 'commit';
  const LBL_COMMIT = { total: 'סך היעדים שהשגרירים לקחו', count: 'שגרירים', feed: 'השגרירים שהתחייבו', pop: 'שגריר התחייב!', popBig: 'התחייבות מיוחדת!', blessing: 'לקח/ה על עצמו יעד אישי 💪', empty: 'מי השגריר הראשון? 💪', list: 'השגרירים שהתחייבו', avg: 'יעד ממוצע', site: '' };
  function settingsFor(e, c, styleOverride) {
    const es = J(e.settings), cs = J(c.settings), med = (cs.media && cs.media.default) || {};
    const style = STYLES[styleOverride] ? styleOverride : (STYLES[es.style] ? es.style : 'stage');
    const col = /^#[0-9a-f]{6}$/i.test(c.color || '') ? c.color : '#5C0A1E';
    // background: the style's own (default) / the campaign banner / media uploaded for the screens only
    const bgMode = ['campaign', 'own', 'color'].includes(es.bg) ? es.bg : 'style';
    return { ...BASE, ...STYLES[style], bg1: shade(col, -70), bg2: shade(col, -35),
      title: es.title || c.title, subtitle: es.subtitle !== undefined ? es.subtitle : (c.subtitle || ''),
      logo: es.logoShow === false ? '' : (es.logo || c.logo || orgLogo(c)), logoScale: Math.min(3, Math.max(0.5, +es.logoScale || 1)), bgImage: bgMode === 'campaign' ? ((med.desktop || [])[0] || c.cover || '') : bgMode === 'own' ? (es.bgImage || '') : '', bgColor: bgMode === 'color' && HEX.test(es.bgColor || '') ? es.bgColor : '', bgColor2: bgMode === 'color' && HEX.test(es.bgColor || '') && HEX.test(es.bgColor2 || '') ? es.bgColor2 : '', bgVideo: bgMode === 'own' ? (es.bgVideo || '') : '',
      currency: (({ USD: '$', EUR: '€', GBP: '£' })[c.currency] || '₪'), qrUrl: `${SITE()}/c/${c.slug}`, qrText: es.qrText || 'סרקו ותרמו', showQr: es.showQr !== false,
      ticker: es.ticker || `תודה לכל התורמים! · ${c.title}`, res: /^\d{3,5}x\d{3,5}$/.test(es.res || '') ? es.res : 'auto',
      showAmount: es.showAmount !== false, sound: es.sound || 'chime', confetti: es.confetti !== false, idleMsg: es.idleMsg || '',
      popupSeconds: Math.min(20, Math.max(3, +es.popupSeconds || 7)), style, engine: STYLES[style].engine,
      ...(isCommit(e) ? { kind: 'commit', lbl: LBL_COMMIT, blessing: LBL_COMMIT.blessing, qrText: es.qrText || 'סרקו ותרמו לשגרירים' } : {}),
      font: FONTS.includes(es.font) ? es.font : '', accentSet: /^#[0-9a-f]{6}$/i.test(es.accent || ''), accent: /^#[0-9a-f]{6}$/i.test(es.accent || '') ? es.accent : col, bigThreshold: Math.max(1, +es.bigThreshold || (isCommit(e) ? 10000 : 1000)) };
  }
  const pledgesOf = e => db.prepare("SELECT * FROM fr_pledges WHERE event_id=? AND status!='cancelled' AND hidden=0 ORDER BY id DESC").all(e.id);
  const liveOf = (e, c) => { if (J(e.settings).live === false || !e.live_from) return []; return db.prepare("SELECT * FROM donations WHERE campaign_id=? AND status='paid' AND test=? AND COALESCE(paid_at,created)>=? ORDER BY id DESC LIMIT 500").all(c.id, isTest(c) ? 1 : 0, e.live_from); };
  const HEX = /^#[0-9a-f]{6}$/i;
  const full = p => (+p.amount || 0) * Math.max(1, +p.months || 1);
  // a standing order can be shown on the screen for a limited number of months (the event's goal is for one year, say),
  // while the pledge itself keeps the full number of months the donor committed to
  // Open for one campaign only for now ("מאירים את העמק"); another campaign gets it by settings.evCap = true.
  const capAllowed = c => !!c && (J(c.settings).evCap === true || /מאירים את העמק/.test(String(c.title || '')));
  const capCamp = e => { try { return db.prepare('SELECT title,settings FROM campaigns WHERE id=?').get(e.campaign_id); } catch { return null; } };
  const capOf = e => { if (!e) return 0; const n = Math.round(+J(e.settings).capMonths || 0); return n >= 1 && capAllowed(capCamp(e)) ? Math.min(120, n) : 0; };
  const shownMonths = (p, e) => { const m = Math.max(1, +p.months || 1), c = capOf(e); return c ? Math.min(m, c) : m; };
  const scr = (p, e) => (+p.amount || 0) * shownMonths(p, e);
  const key9 = v => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 9 ? d.slice(-9) : ''; };
  const linked = e => new Set(db.prepare('SELECT donation_id FROM fr_pledges WHERE event_id=? AND donation_id>0').all(e.id).map(x => x.donation_id));
  // a pledger who then donated on the campaign page (same phone or email) is marked as paid, and that
  // donation is not counted a second time on the screen
  function sync(e, c) {
    try {
      const open = db.prepare("SELECT id,phone,email FROM fr_pledges WHERE event_id=? AND status='pledged' AND donation_id=0 AND (phone!='' OR email!='')").all(e.id); if (!open.length) return 0;
      const used = linked(e); const since = String(e.created || e.live_from || '').slice(0, 10);
      const ds = db.prepare("SELECT id,phone,email FROM donations WHERE campaign_id=? AND status='paid' AND test=? AND COALESCE(paid_at,created)>=? ORDER BY id").all(c.id, isTest(c) ? 1 : 0, since).filter(d => !used.has(d.id));
      let k = 0; const up = db.prepare("UPDATE fr_pledges SET status='paid', donation_id=? WHERE id=?");
      for (const p of open) { const ph = key9(p.phone), em = String(p.email || '').trim().toLowerCase(); const i = ds.findIndex(d => (ph && key9(d.phone) === ph) || (em && String(d.email || '').trim().toLowerCase() === em)); if (i < 0) continue; up.run(ds[i].id, p.id); ds.splice(i, 1); k++; }
      return k;
    } catch (er) { console.error('events.sync', er.message); return 0; }
  }
  const pItem = (p, e) => ({ id: 'p' + p.id, donor: p.name || 'תורם', amount: scr(p, e), months: shownMonths(p, e), dedication: p.dedication || '', created_at: p.created });
  // a standing order donated on the campaign page is stored as the whole sum (monthly × months); with a cap the screen counts only the capped months
  const dAmt = (d, e) => { const c = capOf(e), m = +d.installments || 0; return c && d.monthly && m > c ? Math.round((+d.amount || 0) * c / m) : (+d.amount || 0); };
  const dItem = (d, e) => ({ id: 'd' + d.id, donor: d.anonymous || !d.name ? 'אנונימי/ת' : d.name, amount: dAmt(d, e), dedication: d.dedication || '', created_at: d.paid_at || d.created, live: 1 });
  function totals(e, c) {
    sync(e, c); const s = J(e.settings); const lk = linked(e); const pl = pledgesOf(e), lv = liveOf(e, c).filter(d => !lk.has(d.id));
    const items = [...pl.map(p => pItem(p, e)), ...lv.map(d => dItem(d, e))].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    let total = items.reduce((a, x) => a + (+x.amount || 0), 0), count = items.length;
    if (s.addCampaign) {
      // the rest of the campaign: everything that is not already on the list above (shown live, or belongs to a pledge), capped the same way
      const st = stats(c, isTest(c)); const mine = new Set([...liveOf(e, c).map(d => d.id), ...lk]); let gone = 0, n = 0, over = 0;
      for (const d of db.prepare("SELECT id,amount,monthly,installments FROM donations WHERE campaign_id=? AND status='paid' AND test=?").all(c.id, isTest(c) ? 1 : 0)) { if (mine.has(d.id)) { gone += +d.amount || 0; n++; } else over += (+d.amount || 0) - dAmt(d, e); }
      total += Math.max(0, st.total - gone - over); count += Math.max(0, st.count - n);
    }
    return { items, total, count, goal: +s.goal || c.goal || 0 };
  }
  const DEMO = [['משפחת כהן', 1800, 'לעילוי נשמת סבא'], ['יוסף לוי', 360, ''], ['אנונימי/ת', 5000, 'להצלחת הילדים'], ['שרה ודוד', 180, ''], ['משפחת אברהם', 1000, 'לרפואה שלמה'], ['מנחם', 72, ''], ['ישראל ורחל', 3600, ''], ['בית הכנסת', 2500, '']];
  function state(e, c, q = {}) {
    const s = settingsFor(e, c, q.style); let { items, total, count, goal } = totals(e, c);
    if (q.demo && !items.length) { items = DEMO.map(([donor, amount, dedication], i) => ({ id: 'x' + i, donor, amount, dedication, created_at: '' })); total = items.reduce((a, x) => a + x.amount, 0); count = items.length; }
    const amounts = {}; items.forEach(x => { amounts[x.amount] = (amounts[x.amount] || 0) + 1; });
    if (isReward(e)) { const r = rwOf(c, J(e.settings).rewardId); return { build: 'ev2', engine: 'reward', kind: 'reward', slug: e.key, name: e.name, settings: s, rw: r ? standings(c, r) : null }; }
    return { build: 'ev2', engine: s.engine, slug: e.key, name: e.name, goal, total, count, settings: s, recent: items.slice(0, 30), wall: items.slice(0, 300), amounts, top: [...items].sort((a, b) => b.amount - a.amount).slice(0, 10) };
  }

  // ---- rewards ----
  // A reward: who competes (every ambassador, the ambassadors of one group, or the groups), the sum to reach, the prize,
  // how many prizes there are (0 = everyone who reaches the sum), and optionally from when / until when donations count.
  // A participant's sum is what the ambassador's page shows: the paid donations credited to them (a standing order at its full sum).
  const UTC = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/;
  const rwIn = b => ({ title: String(b.title || '').trim().slice(0, 100), prize: String(b.prize || '').trim().slice(0, 120), img: safeUrl(b.img || ''), scope: b.scope === 'group' ? 'group' : 'amb', group_id: Math.max(0, Math.round(+b.group_id || 0)), group_ids: (Array.isArray(b.group_ids) ? b.group_ids : String(b.group_ids || '').split(',')).map(x => Math.round(+x || 0)).filter(x => x > 0).slice(0, 200).join(','), target: Math.max(0, Math.min(1e9, Math.round(+b.target || 0))), max_winners: Math.max(0, Math.min(1000, Math.round(+b.max_winners || 0))), from_at: UTC.test(b.from_at || '') ? String(b.from_at) : '', until_at: UTC.test(b.until_at || '') ? String(b.until_at) : '' });
  // chosen groups must belong to the campaign; a race between groups needs at least two of them
  const rwGroupsErr = (c, r) => { const ids = String(r.group_ids || '').split(',').map(Number).filter(Boolean); if (!ids.length) return ''; const ok = new Set(db.prepare('SELECT id FROM team_groups WHERE campaign_id=?').all(c.id).map(g => g.id)); r.group_ids = ids.filter(x => ok.has(x)).join(','); if (r.scope === 'group' && r.group_ids && r.group_ids.split(',').length < 2) return 'לתחרות בין קבוצות צריך לבחור לפחות שתי קבוצות'; return ''; };
  const rwOf = (c, rid) => db.prepare('SELECT * FROM fr_rewards WHERE id=? AND campaign_id=?').get(+rid || 0, c.id);
  function standings(c, r) {
    // the groups taking part: the ones the manager chose (none chosen = all of them)
    const allG = db.prepare('SELECT id,name,photo FROM team_groups WHERE campaign_id=? ORDER BY pos,id').all(c.id);
    const want = new Set(String(r.group_ids || '').split(',').map(Number).filter(Boolean)); if (!want.size && +r.group_id) want.add(+r.group_id);
    const G = want.size ? allG.filter(g => want.has(g.id)) : allG; const chosen = want.size ? G : [];
    const grpName = chosen.map(g => g.name).join(', ');
    const teams = db.prepare('SELECT id,name,photo,group_id FROM teams WHERE campaign_id=? ORDER BY name COLLATE NOCASE').all(c.id);
    const people = r.scope === 'group' ? G : teams.filter(t => !want.size || want.has(+t.group_id));
    const toP = new Map(); if (r.scope === 'group') teams.forEach(t => { if (t.group_id) toP.set(t.id, +t.group_id); }); else people.forEach(t => toP.set(t.id, t.id));
    const P = new Map(people.map(p => [p.id, { id: p.id, name: p.name, photo: p.photo || '', raised: 0, donors: 0, at: '' }]));
    const ds = db.prepare(`SELECT team_id, amount, COALESCE(paid_at,created) t FROM donations WHERE campaign_id=? AND status='paid' AND test=? AND team_id IS NOT NULL${r.from_at ? ' AND COALESCE(paid_at,created)>=?' : ''}${r.until_at ? ' AND COALESCE(paid_at,created)<=?' : ''} ORDER BY COALESCE(paid_at,created), id`).all(c.id, isTest(c) ? 1 : 0, ...(r.from_at ? [r.from_at] : []), ...(r.until_at ? [r.until_at] : []));
    for (const d of ds) { const p = P.get(toP.get(d.team_id)); if (!p) continue; p.raised += +d.amount || 0; p.donors++; if (r.target > 0 && !p.at && p.raised >= r.target) p.at = d.t; }
    const all = [...P.values()]; const reached = all.filter(p => p.at).sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const won = new Set((r.max_winners > 0 ? reached.slice(0, r.max_winners) : reached).map(p => p.id));
    const rows = all.map(p => ({ ...p, pct: r.target > 0 ? Math.min(100, Math.round(p.raised / r.target * 1000) / 10) : 0, left: Math.max(0, r.target - p.raised), reached: !!p.at, won: won.has(p.id) }))
      .sort((a, b) => (b.won - a.won) || (a.won && b.won ? String(a.at).localeCompare(String(b.at)) : 0) || (b.raised - a.raised) || String(a.name).localeCompare(String(b.name), 'he'));
    rows.forEach((p, i) => p.rank = i + 1);
    const t = Date.now(), until = r.until_at ? Date.parse(r.until_at.replace(' ', 'T') + 'Z') : 0, from = r.from_at ? Date.parse(r.from_at.replace(' ', 'T') + 'Z') : 0;
    const allWon = r.max_winners > 0 && won.size >= r.max_winners;
    return { reward: { id: r.id, title: r.title, prize: r.prize, img: r.img, scope: r.scope, group_id: r.group_id, group_ids: chosen.map(g => g.id), groups: chosen.map(g => g.name), group: grpName, target: r.target, max_winners: r.max_winners, from_at: r.from_at, until_at: r.until_at,
      status: from && t < from ? 'soon' : (until && t > until) || allWon ? 'ended' : 'live', endsIn: until && t < until ? until - t : 0 },
      rows, count: rows.length, winners: rows.filter(p => p.won).length, reachedCount: reached.length, prizesLeft: r.max_winners > 0 ? Math.max(0, r.max_winners - won.size) : null };
  }
  const rwList = c => db.prepare('SELECT * FROM fr_rewards WHERE campaign_id=? ORDER BY id DESC').all(c.id).map(r => { const s = standings(c, r); return { ...s.reward, count: s.count, winners: s.winners, leader: s.rows[0] && s.rows[0].raised > 0 ? { name: s.rows[0].name, raised: s.rows[0].raised, pct: s.rows[0].pct } : null, screens: db.prepare('SELECT id,key,name,settings FROM fr_events WHERE campaign_id=?').all(c.id).filter(e => isReward(e) && +J(e.settings).rewardId === r.id).map(e => ({ id: e.id, key: e.key, name: e.name })) }; });
  const isReward = e => J(e && e.settings).kind === 'reward';
  // every rewards screen showing this reward gets the new standings
  const rwRefresh = (c, rid) => { try { for (const e of db.prepare('SELECT * FROM fr_events WHERE campaign_id=?').all(c.id)) if (isReward(e) && (!rid || +J(e.settings).rewardId === +rid) && subs.get(e.id) && subs.get(e.id).size) refresh(e, c); } catch (er) { console.error('rewards.refresh', er.message); } };
  app.get('/api/campaigns/:id/rewards', auth, own, (req, res) => res.json(rwList(req.c)));
  app.get('/api/campaigns/:id/rewards/:rid', auth, own, (req, res) => { const r = rwOf(req.c, req.params.rid); if (!r) return bad(res, 'not found', 404); res.json(standings(req.c, r)); });
  app.post('/api/campaigns/:id/rewards', auth, own, (req, res) => {
    const r = rwIn(req.body || {}); if (!r.prize && !r.title) return bad(res, 'נא לכתוב מה הפרס'); if (!r.target) return bad(res, 'נא להזין את הסכום שצריך להגיע אליו');
    const gErr = rwGroupsErr(req.c, r); if (gErr) return bad(res, gErr);
    const id = db.prepare('INSERT INTO fr_rewards(campaign_id,title,prize,img,scope,group_id,group_ids,target,max_winners,from_at,until_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(req.c.id, r.title, r.prize, r.img, r.scope, 0, r.group_ids, r.target, r.max_winners, r.from_at, r.until_at).lastInsertRowid;
    res.json({ id });
  });
  app.put('/api/campaigns/:id/rewards/:rid', auth, own, (req, res) => {
    const r0 = rwOf(req.c, req.params.rid); if (!r0) return bad(res, 'not found', 404); const r = rwIn({ ...r0, ...(req.body || {}) });
    if (!r.prize && !r.title) return bad(res, 'נא לכתוב מה הפרס'); if (!r.target) return bad(res, 'נא להזין את הסכום שצריך להגיע אליו');
    if (req.body && req.body.group_ids === undefined && !r.group_ids && +r0.group_id) r.group_ids = String(r0.group_id);
    const gErr = rwGroupsErr(req.c, r); if (gErr) return bad(res, gErr);
    db.prepare('UPDATE fr_rewards SET title=?,prize=?,img=?,scope=?,group_id=0,group_ids=?,target=?,max_winners=?,from_at=?,until_at=? WHERE id=?').run(r.title, r.prize, r.img, r.scope, r.group_ids, r.target, r.max_winners, r.from_at, r.until_at, r0.id);
    rwRefresh(req.c, r0.id); res.json({ ok: true });
  });
  app.delete('/api/campaigns/:id/rewards/:rid', auth, own, (req, res) => { const r0 = rwOf(req.c, req.params.rid); if (!r0) return bad(res, 'not found', 404); db.prepare('DELETE FROM fr_rewards WHERE id=?').run(r0.id); rwRefresh(req.c, r0.id); res.json({ ok: true }); });

  const subs = new Map();
  const send = (eid, msg) => { const set = subs.get(eid); if (!set || !set.size) return; const m = `data: ${JSON.stringify(msg)}\n\n`; for (const r of set) { try { r.write(m); } catch { } } };
  const push = (e, c, item, extra = {}) => { const t = totals(e, c); send(e.id, { type: 'donation', donation: item, total: t.total, count: t.count, goal: t.goal, ...extra }); };
  const refresh = (e, c) => send(e.id, { type: 'state', state: state(e, c) });
  function forward(cid, data) {
    try {
      if (!subs.size) return; const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(cid); if (!c) return; const d = data.donation;
      for (const e of db.prepare("SELECT * FROM fr_events WHERE campaign_id=? AND live_from!=''").all(cid)) {
        if (isReward(e)) { if (subs.get(e.id) && subs.get(e.id).size) refresh(e, c); continue; }
        if (J(e.settings).live === false || !(subs.get(e.id) && subs.get(e.id).size)) continue;
        if (sync(e, c) && linked(e).has(d.id)) { refresh(e, c); continue; }
        const row = db.prepare('SELECT * FROM donations WHERE id=?').get(d.id); push(e, c, row ? dItem(row, e) : { id: 'd' + d.id, donor: d.anonymous || !d.name ? 'אנונימי/ת' : d.name, amount: d.amount, dedication: d.dedication || '', created_at: d.created, live: 1 });
      }
    } catch (er) { console.error('events.forward', er.message); }
  }

  // automatic message to a new pledger, by the one channel the organisation chose for the event: SMS or email
  const chans = c => { try { return (notify && notify.ready(c)) || {}; } catch { return {}; } };
  const MSG0 = 'שלום {שם},\nתודה על ההתחייבות שלך בסך {סכום} ב{אירוע}! 🙏\nאפשר להשלים את התרומה כאן:\n{קישור}';
  const msgFor = (e, c, p) => { const cur = (({ USD: '$', EUR: '€', GBP: '£' })[c.currency] || '₪'); const amt = cur + full(p).toLocaleString('he-IL') + (p.months > 1 ? ` (${p.months} חודשים × ${cur}${(+p.amount).toLocaleString('he-IL')})` : ''); return String(J(e.settings).autoMsgText || MSG0).replace(/\{שם\}/g, String(p.name || '').split(' ')[0]).replace(/\{שם מלא\}/g, p.name || '').replace(/\{סכום\}/g, amt).replace(/\{אירוע\}/g, e.name || c.title).replace(/\{קמפיין\}/g, c.title).replace(/\{קישור\}/g, `${SITE()}/c/${c.slug}`); };
  async function greet(e, c, p) {
    try {
      if (!J(e.settings).autoMsg || !notify) return ''; const ch = chans(c), text = msgFor(e, c, p); let via = '';
      const want = J(e.settings).autoVia === 'email' ? 'email' : 'sms';
      if (want === 'sms' && key9(p.phone) && ch.sms && await notify.sms(c, p.phone, text)) via = 'sms';
      if (want === 'email' && ch.email && /^\S+\x40\S+\.\S+$/.test(p.email || '') && await notify.mail(c, p.email, `תודה על ההתחייבות – ${e.name || c.title}`, text)) via = 'email';
      if (via) db.prepare('UPDATE fr_pledges SET sent_at=?, sent_via=? WHERE id=?').run(now(), via, p.id);
      return via;
    } catch (er) { console.error('events.greet', er.message); return ''; }
  }
  const evOwn = (req, res, next) => { const e = db.prepare('SELECT * FROM fr_events WHERE id=? AND campaign_id=?').get(req.params.eid, req.c.id); if (!e) return bad(res, 'not found', 404); req.ev = e; next(); };
  const out = e => ({ ...e, settings: J(e.settings) });
  const pOut = (p, e) => ({ id: p.id, team_id: +p.team_id || 0, name: p.name, phone: p.phone, email: p.email, amount: p.amount, months: Math.max(1, +p.months || 1), total: full(p), screen: scr(p, e), auto: p.donation_id > 0, donated: p.donation_id > 0 ? ((db.prepare('SELECT amount FROM donations WHERE id=?').get(p.donation_id) || {}).amount || 0) : 0, sent_via: p.sent_via || '', dedication: p.dedication, note: p.note, status: p.status, hidden: !!p.hidden, sent_at: p.sent_at, created: p.created });
  const pIn = b => ({ name: String(b.name || '').trim().slice(0, 80), phone: String(b.phone || '').replace(/[^\d+]/g, '').slice(0, 20), email: String(b.email || '').trim().slice(0, 120), amount: Math.max(0, Math.round(+b.amount || 0)), months: Math.min(120, Math.max(1, Math.round(+b.months || 1))), dedication: String(b.dedication || '').slice(0, 200), note: String(b.note || '').slice(0, 300) });


  // ---- commitments screen: an ambassador takes a goal, and that goal becomes the ambassador's goal everywhere
  // (the ambassadors list, the ambassador's donation page, the campaign page). Cancelling or deleting the
  // commitment gives the ambassador back the goal they had before, unless someone changed it since.
  const teamOf = (c, tid) => db.prepare('SELECT * FROM teams WHERE id=? AND campaign_id=?').get(+tid || 0, c.id);
  const setGoal = (t, g) => db.prepare('UPDATE teams SET goal=? WHERE id=?').run(Math.max(0, Math.min(1e8, Math.round(+g || 0))), t.id);
  const giveBack = (c, p) => { if (!(+p.team_id)) return; const t = teamOf(c, p.team_id); if (t && +t.goal === +p.amount && +p.prev_goal >= 0) setGoal(t, p.prev_goal); };
  const ambassadors = (e, c) => {
    const raised = {}; for (const r of db.prepare("SELECT team_id, SUM(COALESCE(shown,amount)) s, COUNT(*) n FROM donations WHERE campaign_id=? AND (status='paid' OR (status='cancelled' AND shown IS NOT NULL)) AND test=? AND team_id IS NOT NULL GROUP BY team_id").all(c.id, isTest(c) ? 1 : 0)) raised[r.team_id] = r;
    const took = {}; for (const p of db.prepare("SELECT id,team_id,amount FROM fr_pledges WHERE event_id=? AND team_id>0 AND status!='cancelled'").all(e.id)) took[p.team_id] = p;
    return db.prepare('SELECT id,name,slug,goal,phone,group_id FROM teams WHERE campaign_id=? ORDER BY name COLLATE NOCASE').all(c.id)
      .map(t => ({ id: t.id, name: t.name, slug: t.slug, goal: +t.goal || 0, phone: t.phone ? '•••' + String(t.phone).replace(/\D/g, '').slice(-4) : '', raised: raised[t.id] ? +raised[t.id].s || 0 : 0, donors: raised[t.id] ? raised[t.id].n : 0, pledge: took[t.id] ? took[t.id].id : 0 }));
  };
  app.get('/api/campaigns/:id/events', auth, own, (req, res) => res.json(db.prepare('SELECT * FROM fr_events WHERE campaign_id=? ORDER BY id DESC').all(req.c.id).map(e => { const t = totals(e, req.c); return { ...out(e), total: t.total, count: t.count, screens: (subs.get(e.id) || new Set()).size, pledges: db.prepare("SELECT COUNT(*) n FROM fr_pledges WHERE event_id=? AND status!='cancelled'").get(e.id).n }; })));
  app.post('/api/campaigns/:id/events', auth, own, (req, res) => {
    const b = req.body || {}; const name = String(b.name || '').trim().slice(0, 100) || 'אירוע התרמה'; const key = crypto.randomBytes(6).toString('base64url');
    const commit = b.kind === 'commit', rw = b.kind === 'reward' ? rwOf(req.c, b.rewardId) : null;
    if (b.kind === 'reward' && !rw) return bad(res, 'התגמול לא נמצא');
    const r = db.prepare('INSERT INTO fr_events(campaign_id,key,name,at,settings,live_from) VALUES(?,?,?,?,?,?)').run(req.c.id, key, String(b.name || '').trim() ? name : (commit ? 'מסך התחייבויות שגרירים' : rw ? ('מסך תגמולים – ' + (rw.title || rw.prize)).slice(0, 100) : name), String(b.at || '').slice(0, 20), JSON.stringify(commit ? { style: 'stage', live: false, bg: 'style', kind: 'commit' } : rw ? { style: 'stage', live: false, bg: 'style', kind: 'reward', rewardId: rw.id } : { style: 'stage', live: true, bg: 'style' }), now());
    res.json({ id: r.lastInsertRowid, key });
  });
  app.get('/api/campaigns/:id/events/:eid', auth, own, evOwn, (req, res) => { const t = totals(req.ev, req.c); const tFull = capOf(req.ev) ? totals({ ...req.ev, settings: JSON.stringify({ ...J(req.ev.settings), capMonths: 0 }) }, req.c).total : t.total; res.json({ ...out(req.ev), kind: isCommit(req.ev) ? 'commit' : isReward(req.ev) ? 'reward' : 'event', capAllowed: capAllowed(req.c), totalFull: tFull, auto: chans(req.c), total: t.total, count: t.count, goal: t.goal, liveCount: t.items.filter(x => x.live).length, liveSum: t.items.filter(x => x.live).reduce((a, x) => a + x.amount, 0), screens: (subs.get(req.ev.id) || new Set()).size, pledges: db.prepare('SELECT * FROM fr_pledges WHERE event_id=? ORDER BY id DESC').all(req.ev.id).map(p => pOut(p, req.ev)) }); });
  app.put('/api/campaigns/:id/events/:eid', auth, own, evOwn, (req, res) => {
    const b = req.body || {}; const s = { ...J(req.ev.settings) };
    for (const k of ['title', 'subtitle', 'ticker', 'qrText', 'idleMsg']) if (b[k] !== undefined) s[k] = String(b[k]).slice(0, 200);
    if (b.autoMsgText !== undefined) s.autoMsgText = String(b.autoMsgText).slice(0, 600);
    if (b.autoVia !== undefined) s.autoVia = b.autoVia === 'email' ? 'email' : 'sms';
    if (b.autoMsg === true && !s.autoMsg && senderOk && !senderOk(req.c.user_id)) return res.status(428).json({ error: 'לפני הפעלת הודעות אוטומטיות צריך לאשר את התחייבות העמותה כשולחת הודעות', needTerms: true });
    for (const k of ['live', 'addCampaign', 'showQr', 'showAmount', 'confetti', 'logoShow', 'autoMsg']) if (b[k] !== undefined) s[k] = !!b[k];
    if (b.kind !== undefined && s.kind !== 'reward') { s.kind = b.kind === 'commit' ? 'commit' : ''; if (s.kind === 'commit') s.live = false; }
    if (b.rewardId !== undefined && s.kind === 'reward') { if (!rwOf(req.c, b.rewardId)) return bad(res, 'התגמול לא נמצא'); s.rewardId = +b.rewardId; }
    if (b.capMonths !== undefined && capAllowed(req.c)) s.capMonths = Math.min(120, Math.max(0, Math.round(+b.capMonths || 0)));
    if (b.logoScale !== undefined) s.logoScale = Math.min(3, Math.max(0.5, +b.logoScale || 1));
    if (b.style !== undefined && STYLES[b.style]) s.style = b.style;
    if (b.bg !== undefined) s.bg = ['campaign', 'own', 'color'].includes(b.bg) ? b.bg : 'style';
    if (b.bgColor !== undefined) s.bgColor = HEX.test(b.bgColor || '') ? b.bgColor : '';
    if (b.bgColor2 !== undefined) s.bgColor2 = HEX.test(b.bgColor2 || '') ? b.bgColor2 : '';
    for (const k of ['bgImage', 'bgVideo', 'logo']) if (b[k] !== undefined) s[k] = safeUrl(b[k]);
    if (b.res !== undefined) s.res = /^\d{3,5}x\d{3,5}$/.test(b.res) ? b.res : 'auto';
    if (b.goal !== undefined) s.goal = Math.max(0, Math.round(+b.goal || 0));
    if (b.sound !== undefined) s.sound = String(b.sound).slice(0, 20);
    if (b.font !== undefined) s.font = FONTS.includes(b.font) ? b.font : '';
    if (b.accent !== undefined) s.accent = /^#[0-9a-f]{6}$/i.test(b.accent || '') ? b.accent : '';
    if (b.bigThreshold !== undefined) s.bigThreshold = Math.max(1, Math.round(+b.bigThreshold || 1000));
    if (b.popupSeconds !== undefined) s.popupSeconds = Math.min(20, Math.max(3, +b.popupSeconds || 7));
    const name = b.name !== undefined ? (String(b.name).trim().slice(0, 100) || req.ev.name) : req.ev.name; const at = b.at !== undefined ? String(b.at).slice(0, 20) : req.ev.at;
    const liveFrom = b.resetLive ? now() : req.ev.live_from;
    db.prepare('UPDATE fr_events SET name=?, at=?, settings=?, live_from=? WHERE id=?').run(name, at, JSON.stringify(s), liveFrom, req.ev.id);
    refresh(db.prepare('SELECT * FROM fr_events WHERE id=?').get(req.ev.id), req.c); res.json({ ok: true });
  });
  app.delete('/api/campaigns/:id/events/:eid', auth, own, evOwn, (req, res) => { db.prepare('DELETE FROM fr_pledges WHERE event_id=?').run(req.ev.id); db.prepare('DELETE FROM fr_events WHERE id=?').run(req.ev.id); res.json({ ok: true }); });

  app.get('/api/campaigns/:id/events/:eid/ambassadors', auth, own, evOwn, (req, res) => res.json(ambassadors(req.ev, req.c)));
  app.post('/api/campaigns/:id/events/:eid/pledges', auth, own, evOwn, async (req, res) => {
    if (req.body && req.body.team_id) {
      const t = teamOf(req.c, req.body.team_id); if (!t) return bad(res, 'השגריר לא נמצא בקמפיין');
      const goal = Math.max(0, Math.min(1e8, Math.round(+req.body.amount || 0))); if (!goal) return bad(res, 'נא להזין יעד');
      const old = db.prepare("SELECT * FROM fr_pledges WHERE event_id=? AND team_id=? AND status!='cancelled' ORDER BY id DESC").get(req.ev.id, t.id);
      let id;
      if (old) { db.prepare('UPDATE fr_pledges SET amount=?, name=?, hidden=0 WHERE id=?').run(goal, t.name, old.id); id = old.id; }
      else id = db.prepare('INSERT INTO fr_pledges(event_id,name,phone,amount,months,dedication,note,team_id,prev_goal) VALUES(?,?,?,?,1,?,?,?,?)').run(req.ev.id, t.name, '', goal, '', '', t.id, +t.goal || 0).lastInsertRowid;
      setGoal(t, goal);
      push(req.ev, req.c, pItem(db.prepare('SELECT * FROM fr_pledges WHERE id=?').get(id), req.ev));
      return res.json({ ok: true, n: 1, id, updated: !!old, team: { id: t.id, name: t.name, goal } });
    }
    const list = Array.isArray(req.body && req.body.list) ? req.body.list.slice(0, 2000) : [req.body || {}];
    const silent = !!(req.body && req.body.silent) || list.length > 1; let n = 0, last = null;
    const ins = db.prepare('INSERT INTO fr_pledges(event_id,name,phone,email,amount,months,dedication,note) VALUES(?,?,?,?,?,?,?,?)'); const made = [];
    for (const raw of list) { const p = pIn(raw); if (!p.name || p.amount <= 0) continue; const r = ins.run(req.ev.id, p.name, p.phone, p.email, p.amount, p.months, p.dedication, p.note); last = db.prepare('SELECT * FROM fr_pledges WHERE id=?').get(r.lastInsertRowid); made.push(last); n++; }
    if (!n) return bad(res, 'נא למלא שם וסכום');
    if (silent) refresh(req.ev, req.c); else push(req.ev, req.c, pItem(last, req.ev));
    const want = !!J(req.ev.settings).autoMsg && list.length === 1 && Object.values(chans(req.c)).some(Boolean);
    if (want && made.length === 1) { const via = await greet(req.ev, req.c, made[0]); return res.json({ ok: true, n, id: last.id, sent: via }); }
    res.json({ ok: true, n, id: last.id, queued: want ? made.length : 0 });
    if (want) for (const p of made) { await greet(req.ev, req.c, p); await new Promise(x => setTimeout(x, 150)); }
  });
  app.put('/api/campaigns/:id/events/:eid/pledges/:pid', auth, own, evOwn, (req, res) => {
    const p0 = db.prepare('SELECT * FROM fr_pledges WHERE id=? AND event_id=?').get(req.params.pid, req.ev.id); if (!p0) return bad(res, 'not found', 404);
    const b = req.body || {}; const p = pIn({ ...p0, ...b });
    const status = ['pledged', 'paid', 'cancelled'].includes(b.status) ? b.status : p0.status; const hidden = b.hidden !== undefined ? (b.hidden ? 1 : 0) : p0.hidden; const sent = b.sent ? now() : p0.sent_at; const don = b.status !== undefined && status !== 'paid' && p0.donation_id > 0 ? -1 : (b.status === 'pledged' && p0.donation_id === -1 ? -1 : p0.donation_id);
    db.prepare('UPDATE fr_pledges SET name=?,phone=?,email=?,amount=?,months=?,dedication=?,note=?,status=?,hidden=?,sent_at=?,sent_via=?,donation_id=? WHERE id=?').run(p.name || p0.name, p.phone, p.email, p.amount || p0.amount, p.months, p.dedication, p.note, status, hidden, sent, b.sent ? 'manual' : (p0.sent_via || ''), don, p0.id);
    if (+p0.team_id) { const t = teamOf(req.c, p0.team_id), amt = p.amount || p0.amount;
      if (t && status === 'cancelled' && p0.status !== 'cancelled') giveBack(req.c, p0);
      else if (t && status !== 'cancelled' && (amt !== +p0.amount || p0.status === 'cancelled')) setGoal(t, amt); }
    if (!b.sent) refresh(req.ev, req.c); res.json({ ok: true });
  });
  app.delete('/api/campaigns/:id/events/:eid/pledges/:pid', auth, own, evOwn, (req, res) => { const p0 = db.prepare('SELECT * FROM fr_pledges WHERE id=? AND event_id=?').get(req.params.pid, req.ev.id); if (p0 && p0.status !== 'cancelled') giveBack(req.c, p0); db.prepare('DELETE FROM fr_pledges WHERE id=? AND event_id=?').run(req.params.pid, req.ev.id); refresh(req.ev, req.c); res.json({ ok: true }); });
  app.post('/api/campaigns/:id/events/:eid/pledges/:pid/show', auth, own, evOwn, (req, res) => { const p = db.prepare('SELECT * FROM fr_pledges WHERE id=? AND event_id=?').get(req.params.pid, req.ev.id); if (!p) return bad(res, 'not found', 404); const t = totals(req.ev, req.c); send(req.ev.id, { type: 'donation', donation: pItem(p, req.ev), total: t.total, count: t.count, goal: t.goal, replay: 1 }); res.json({ ok: true }); });
  app.post('/api/campaigns/:id/events/:eid/screen', auth, own, evOwn, (req, res) => {
    const b = req.body || {};
    if (b.text) send(req.ev.id, { type: 'message', text: String(b.text).slice(0, 200), seconds: Math.min(60, +b.seconds || 10) });
    else if (b.cmd) send(req.ev.id, { type: 'command', cmd: String(b.cmd).slice(0, 20), arg: String(b.arg || '').slice(0, 200) });
    res.json({ ok: true, screens: (subs.get(req.ev.id) || new Set()).size });
  });

  app.get('/api/campaigns/:id/events/:eid/pledges/:pid/message', auth, own, evOwn, (req, res) => { const p = db.prepare('SELECT * FROM fr_pledges WHERE id=? AND event_id=?').get(req.params.pid, req.ev.id); if (!p) return bad(res, 'not found', 404); res.json({ text: msgFor(req.ev, req.c, p) }); });
  const XLSX = require('./xlsx');
  const ST = { pledged: 'התחייב', paid: 'שילם', cancelled: 'בוטל' };
  // ---- pledges to Excel: one event, or every event of the campaign ----
  const xlsxSend = (res, name, sheets) => { res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'); res.setHeader('Content-Disposition', `attachment; filename="pledges-${new Date().toISOString().slice(0, 10)}.xlsx"; filename*=UTF-8''${encodeURIComponent(name.replace(/[\\/:*?"<>|]+/g, ' ').trim())}.xlsx`); res.setHeader('Cache-Control', 'no-store'); res.send(XLSX.build(sheets)); };
  const plStatus = p => p.status === 'paid' ? (p.donation_id ? 'תרם באתר' : 'שילם') : ST[p.status] || p.status;
  const plCols = (withEvent, withScreen) => [{ h: '#', t: 'int', w: 6, count: 1 }, ...(withEvent ? [{ h: 'אירוע', w: 22 }] : []), { h: 'תאריך', t: 'date', w: 17 }, { h: 'שם', w: 24 }, { h: 'טלפון', w: 14 }, { h: 'אימייל', w: 26 }, { h: 'סטטוס', w: 12 }, { h: 'סוג', w: 12 }, { h: 'חודשים', t: 'int', w: 9 }, { h: 'סכום לחודש', t: 'money', w: 13 }, { h: 'סה"כ התחייבות', t: 'money', w: 15, sum: 1 }, ...(withScreen ? [{ h: 'על המסך', t: 'money', w: 13, sum: 1 }] : []), { h: 'הקדשה', t: 'wrap', w: 28 }, { h: 'הערה', t: 'wrap', w: 24 }, { h: 'הודעה נשלחה', w: 17 }, { h: 'מוסתר מהמסך', w: 11 }];
  const plRow = (p, i, e, withEvent, withScreen) => { const rec = (+p.months || 1) > 1; return [i + 1, ...(withEvent ? [e.name] : []), p.created, p.name, p.phone, p.email, plStatus(p), rec ? 'הוראת קבע' : 'חד-פעמי', rec ? +p.months : '', rec ? +p.amount : '', full(p), ...(withScreen ? [scr(p, e)] : []), p.dedication, p.note, p.sent_at || '', p.hidden ? 'כן' : '']; };
  const plSum = (title, list) => { const act = list.filter(p => p.status !== 'cancelled'), sum = a => a.reduce((x, p) => x + full(p), 0), by = st => act.filter(p => p.status === st);
    return { name: 'סיכום', title, cols: [{ h: 'נושא', w: 30 }, { h: 'מספר', t: 'int', w: 10 }, { h: 'סכום', t: 'money', w: 15 }], rows: [['התחייבויות פעילות', act.length, sum(act)], ['מתוכן שילמו', by('paid').length, sum(by('paid'))], ['עוד לא שילמו', by('pledged').length, sum(by('pledged'))], ['מתוכן הוראות קבע', act.filter(p => (+p.months || 1) > 1).length, sum(act.filter(p => (+p.months || 1) > 1))], ['בוטלו', list.length - act.length, sum(list.filter(p => p.status === 'cancelled'))]] }; };
  const day = () => new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
  app.get('/api/campaigns/:id/events/:eid/pledges.xlsx', auth, own, evOwn, (req, res) => {
    const e = req.ev, c = req.c; sync(e, c); const lk = linked(e); const cap = !!capOf(e);
    const ps = db.prepare('SELECT * FROM fr_pledges WHERE event_id=? ORDER BY id').all(e.id); const lv = liveOf(e, c).filter(d => !lk.has(d.id));
    const sheets = [{ name: 'מתחייבים', title: `מתחייבים – ${e.name} · ${c.title} · הופק ${day()}`, cols: plCols(false, cap), rows: ps.map((p, i) => plRow(p, i, e, false, cap)), totals: { label: 'סה"כ' } }];
    if (lv.length) sheets.push({ name: 'תרומות מהאתר', title: 'תרומות שנכנסו לקמפיין בזמן האירוע', cols: [{ h: '#', t: 'int', w: 6, count: 1 }, { h: 'תאריך', t: 'date', w: 17 }, { h: 'שם', w: 24 }, { h: 'סכום', t: 'money', w: 13, sum: 1 }, { h: 'הקדשה', t: 'wrap', w: 28 }], rows: lv.map((d, i) => [i + 1, d.paid_at || d.created, (d.name || '') + (d.anonymous ? ' (אנונימי בדף)' : ''), d.amount, d.dedication || '']), totals: { label: 'סה"כ' } });
    const sm = plSum(`סיכום – ${e.name}`, ps); if (lv.length) sm.rows.push(['תרומות מהאתר בזמן האירוע', lv.length, lv.reduce((x, d) => x + (+d.amount || 0), 0)]); sheets.push(sm);
    xlsxSend(res, `${e.name} - מתחייבים`, sheets);
  });
  app.get('/api/campaigns/:id/pledges.xlsx', auth, own, (req, res) => {
    const c = req.c; const evs = db.prepare('SELECT * FROM fr_events WHERE campaign_id=? ORDER BY id').all(c.id); const cap = evs.some(e => capOf(e));
    const all = []; for (const e of evs) { sync(e, c); for (const p of db.prepare('SELECT * FROM fr_pledges WHERE event_id=? ORDER BY id').all(e.id)) all.push({ p, e }); }
    const sheets = [{ name: 'כל המתחייבים', title: `כל המתחייבים – ${c.title} · ${evs.length === 1 ? 'אירוע אחד' : evs.length + ' אירועים'} · הופק ${day()}`, cols: plCols(true, cap), rows: all.map((x, i) => plRow(x.p, i, x.e, true, cap)), totals: { label: 'סה"כ' } }];
    if (evs.length > 1) sheets.push({ name: 'לפי אירוע', title: 'סיכום לפי אירוע', cols: [{ h: 'אירוע', w: 26 }, { h: 'תאריך', w: 14 }, { h: 'מתחייבים', t: 'int', w: 11, sum: 1 }, { h: 'שילמו', t: 'int', w: 10, sum: 1 }, { h: 'סה"כ התחייבויות', t: 'money', w: 16, sum: 1 }, { h: 'מתוכו שולם', t: 'money', w: 15, sum: 1 }],
      rows: evs.map(e => { const l = all.filter(x => x.e.id === e.id && x.p.status !== 'cancelled').map(x => x.p), pd = l.filter(p => p.status === 'paid'); return [e.name, e.at || '', l.length, pd.length, l.reduce((a, p) => a + full(p), 0), pd.reduce((a, p) => a + full(p), 0)]; }), totals: { label: 'סה"כ' } });
    sheets.push(plSum(`סיכום – ${c.title}`, all.map(x => x.p)));
    xlsxSend(res, `${c.title} - כל המתחייבים`, sheets);
  });
  app.post('/api/campaigns/:id/events/:eid/duplicate', auth, own, evOwn, (req, res) => {
    const key = crypto.randomBytes(6).toString('base64url');
    const r = db.prepare('INSERT INTO fr_events(campaign_id,key,name,at,settings,live_from) VALUES(?,?,?,?,?,?)').run(req.c.id, key, (req.ev.name + ' (עותק)').slice(0, 100), '', req.ev.settings, now());
    res.json({ id: r.lastInsertRowid, key });
  });
  const byKey = k => db.prepare('SELECT * FROM fr_events WHERE key=?').get(String(k || ''));
  app.get('/api/e/:key/state', (req, res) => { const e = byKey(req.params.key); if (!e) return bad(res, 'not found', 404); res.setHeader('Cache-Control', 'no-store'); res.json(state(e, campOf(e), { style: req.query.style, demo: req.query.demo === '1' })); });
  app.get('/api/e/:key/stream', (req, res) => {
    const e = byKey(req.params.key); if (!e) return res.status(404).end();
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' }); res.flushHeaders && res.flushHeaders(); res.write(':' + ' '.repeat(2048) + '\n\n:ok\n\n');
    if (!subs.has(e.id)) subs.set(e.id, new Set()); subs.get(e.id).add(res);
    const ping = setInterval(() => { try { res.write(':p\n\n'); } catch { } }, 15000);
    req.on('close', () => { clearInterval(ping); const s = subs.get(e.id); if (s) s.delete(res); });
  });
  app.get('/e/:key', (req, res) => { const e = byKey(req.params.key); if (!e) return res.status(404).sendFile(pub('404.html')); const st = STYLES[req.query.style] ? req.query.style : J(e.settings).style; res.setHeader('Cache-Control', 'no-cache'); res.sendFile(pub(isReward(e) ? 'event-reward.html' : STYLES[st] && STYLES[st].engine === 'gala' ? 'event-screen.html' : 'event-live.html')); });

  return { forward };
};
