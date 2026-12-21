// "The living book": every letter, word, verse and portion that is sold gets a real place in the
// text of the Torah, so the donor can see it - and the name they chose - written into the scroll.
//
// The text is public/torah-text.json: Miqra according to the Masorah (the Aleppo Codex tradition),
// in the readings of Ashkenazi and Sephardi scrolls. It holds exactly 304,805 letters, book by book
// 78,064 / 63,529 / 44,790 / 63,530 / 54,892, as a kosher scroll does.
const fs = require('fs'), path = require('path');
const { gem } = require('./cert');

const SOF = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };
const base = ch => SOF[ch] || ch;
const PLACED = ['letter', 'word', 'verse', 'portion'];

let T = null;
function text() {
  if (T) return T;
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'torah-text.json'), 'utf8'));
  let letters = '';
  const words = [], wordText = [], verses = [], vref = [];
  doc.books.forEach((b, bi) => b.ch.forEach((c, ci) => c.forEach((v, vi) => {
    verses.push(letters.length); vref.push([bi, ci + 1, vi + 1]);
    for (const w of v.split(' ')) { words.push(letters.length); wordText.push(w); for (const ch of w) letters += base(ch); }
  })));
  const N = letters.length;
  // a portion runs from its first verse to the first verse of the next one
  const vIdx = (bi, c, v) => vref.findIndex(r => r[0] === bi && r[1] === c && r[2] === v);
  const starts = doc.par.map(([, bi, c, v]) => verses[vIdx(bi, c, v)]);
  const portions = {}; doc.par.forEach(([name], i) => { portions[name] = [starts[i], i + 1 < starts.length ? starts[i + 1] : N]; });
  T = { N, letters, words, wordText, verses, vref, books: doc.books.map(b => b.he), portions };
  return T;
}
// the last index whose start is at or before pos
const floorIdx = (arr, pos) => { let lo = 0, hi = arr.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (arr[m] <= pos) lo = m; else hi = m - 1; } return lo; };
// where a letter sits: "בתיבה "בראשית" · בראשית א, א"
function where(pos) {
  const t = text(), w = floorIdx(t.words, pos), v = floorIdx(t.verses, pos), [bi, c, vv] = t.vref[v];
  return { word: t.wordText[w], ref: `${t.books[bi]} ${gem(c).replace(/[׳״]/g, '')}, ${gem(vv).replace(/[׳״]/g, '')}`, letter: t.letters[pos] };
}

module.exports = function torahBook(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS torah_marks(id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL, test INTEGER NOT NULL DEFAULT 0,
    donation_id INTEGER NOT NULL, pos INTEGER NOT NULL, len INTEGER NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS torah_marks_c ON torah_marks(campaign_id,test,pos)');
  db.exec('CREATE INDEX IF NOT EXISTS torah_marks_d ON torah_marks(donation_id)');
  try { db.exec('ALTER TABLE donations ADD COLUMN tname TEXT'); } catch { }

  const LIVE = `SELECT m.pos,m.len,m.donation_id d FROM torah_marks m JOIN donations x ON x.id=m.donation_id
    WHERE m.campaign_id=? AND m.test=? AND x.status='paid' AND m.len>0`;
  function takenMap(cid, test) {
    const t = text(), taken = new Uint8Array(t.N);
    for (const r of db.prepare(LIVE).all(cid, test ? 1 : 0)) taken.fill(1, r.pos, Math.min(t.N, r.pos + r.len));
    return taken;
  }
  // consecutive free letters become one range
  const runs = ps => { const out = []; for (const p of ps.sort((a, b) => a - b)) { const l = out[out.length - 1]; if (l && l[0] + l[1] === p) l[1]++; else out.push([p, 1]); } return out; };
  const allFree = (taken, a, b) => { for (let i = a; i < b; i++) if (taken[i]) return false; return true; };

  // Where a paid gift is written. Letters bought for a name go, letter by letter in reading order, to the
  // first free letter of the same kind (final forms count as their letter); other letters fill the book from
  // its first free letter on; words and verses take the first ones that are still wholly free; a portion
  // takes whatever of it is still free.
  function place(d, kind, taken) {
    const t = text(), qty = Math.max(1, +d.qty || 1), ps = [];
    if (kind === 'letter') {
      const name = [...String(d.tname || '')].filter(c => /[א-ת]/.test(c)).map(base);
      if (name.length) {
        let from = 0;
        for (const ch of name) {
          let p = -1;
          for (let pass = 0; pass < 2 && p < 0; pass++) { let q = t.letters.indexOf(ch, pass ? 0 : from); while (q >= 0 && taken[q]) q = t.letters.indexOf(ch, q + 1); p = q; }
          if (p < 0) { p = taken.indexOf(0); if (p < 0) break; }
          taken[p] = 1; ps.push(p); from = p + 1;
        }
        // a name of fewer letters than were paid for: the rest fill the book from the start
        for (let k = ps.length, p = 0; k < qty; k++) { p = taken.indexOf(0, p); if (p < 0) break; taken[p] = 1; ps.push(p); }
        return ps.map(p => [p, 1]);   // each letter of a name is its own place, in the name's order
      }
      for (let k = 0, p = 0; k < qty; k++) { p = taken.indexOf(0, p); if (p < 0) break; taken[p] = 1; ps.push(p); }
      return runs(ps);
    }
    if (kind === 'word' || kind === 'verse') {
      const st = kind === 'word' ? t.words : t.verses, out = [];
      for (let i = 0; i < st.length && out.length < qty; i++) {
        const a = st[i], b = i + 1 < st.length ? st[i + 1] : t.N;
        if (allFree(taken, a, b)) { taken.fill(1, a, b); out.push([a, b - a]); }
      }
      return out;
    }
    if (kind === 'portion') {
      const r = t.portions[d.parasha]; if (!r) return [];
      for (let i = r[0]; i < r[1]; i++) if (!taken[i]) { taken[i] = 1; ps.push(i); }
      return runs(ps);
    }
    return [];
  }
  const ins = db.prepare('INSERT INTO torah_marks(campaign_id,test,donation_id,pos,len) VALUES(?,?,?,?,?)');
  const kindOf = d => d.level_id ? (db.prepare('SELECT kind FROM levels WHERE id=?').get(d.level_id) || {}).kind : null;
  // a paid gift that has no place yet gets one; a row of length 0 records that nothing was left to give
  const assign = db.transaction((c, d, taken) => {
    if (db.prepare('SELECT 1 FROM torah_marks WHERE donation_id=? LIMIT 1').get(d.id)) return null;
    const kind = kindOf(d); if (!PLACED.includes(kind)) return null;
    taken = taken || takenMap(c.id, d.test);
    const rs = place(d, kind, taken);
    if (!rs.length) ins.run(c.id, d.test ? 1 : 0, d.id, 0, 0);
    for (const [p, l] of rs) ins.run(c.id, d.test ? 1 : 0, d.id, p, l);
    return rs;
  });
  // gifts that were paid before the book existed (or while it was switched off) are written in, in the order they came
  function backfill(c, test) {
    const due = db.prepare(`SELECT d.* FROM donations d JOIN levels l ON l.id=d.level_id WHERE d.campaign_id=? AND d.test=? AND d.status='paid'
      AND l.kind IN ('letter','word','verse','portion') AND NOT EXISTS (SELECT 1 FROM torah_marks m WHERE m.donation_id=d.id) ORDER BY d.paid_at, d.id LIMIT 5000`).all(c.id, test ? 1 : 0);
    if (!due.length) return 0;
    const taken = takenMap(c.id, test);
    for (const d of due) assign(c, d, taken);
    return due.length;
  }
  const marksOf = did => db.prepare('SELECT pos,len FROM torah_marks WHERE donation_id=? AND len>0 ORDER BY id').all(did);
  // what a donor is told: where each of their letters is (a few of them, when there are many)
  function placesOf(did, max = 8) {
    const out = []; let more = 0;
    for (const r of marksOf(did)) {
      if (out.length >= max) { more += 1; continue; }
      if (r.len === 1) { const w = where(r.pos); out.push({ letter: text().letters[r.pos], ...w }); }
      else { const a = where(r.pos), b = where(r.pos + r.len - 1); out.push({ from: a, to: b, len: r.len }); }
    }
    return { list: out, more };
  }
  // the page asks for one stretch of the book at a time; the map of the whole book comes with it
  const COLS = 248;
  function view(c, test, from, to) {
    const t = text(); from = Math.max(0, Math.min(t.N, from | 0)); to = Math.max(from, Math.min(t.N, to | 0, from + 40000));
    const all = db.prepare(LIVE).all(c.id, test ? 1 : 0);
    const per = t.N / COLS, cols = new Array(COLS).fill(0);
    let written = 0;
    for (const r of all) {
      written += r.len;
      for (let p = r.pos, e = r.pos + r.len; p < e;) { const k = Math.min(COLS - 1, Math.floor(p / per)), end = Math.min(e, Math.round((k + 1) * per)); cols[k] += Math.max(1, end - p); p = Math.max(end, p + 1); }
    }
    const marks = all.filter(r => r.pos < to && r.pos + r.len > from).map(r => [r.pos, r.len, r.d]);
    const ids = [...new Set(marks.map(m => m[2]))].slice(0, 4000);
    const who = {};
    if (ids.length) for (const d of db.prepare(`SELECT id,name,anonymous,dedication,ded_kind,tname,paid_at FROM donations WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids))
      who[d.id] = [d.anonymous ? '' : String(d.name || '').slice(0, 60), [d.ded_kind, d.dedication].filter(Boolean).join(' ').slice(0, 120), d.tname || '', d.paid_at];
    const last = db.prepare(`SELECT m.pos,m.donation_id d FROM torah_marks m JOIN donations x ON x.id=m.donation_id WHERE m.campaign_id=? AND m.test=? AND x.status='paid' AND m.len>0 ORDER BY m.id DESC LIMIT 1`).get(c.id, test ? 1 : 0);
    return { n: t.N, written, cols: cols.map(v => Math.min(100, Math.round(v / per * 100))), marks, who, last: last ? last.pos : null };
  }
  return { text, where, place, assign, backfill, placesOf, view, takenMap, PLACED, base };
};
