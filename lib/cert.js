// A purchase certificate for a letter in a Torah scroll: one designed page, used both as the
// e-mail body and as a printable page of its own. Everything is inline so it survives e-mail clients.
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Hebrew numerals, the way a certificate writes a date: 24 → כ״ד, 5787 → תשפ״ז
const GEM = [[400, 'ת'], [300, 'ש'], [200, 'ר'], [100, 'ק'], [90, 'צ'], [80, 'פ'], [70, 'ע'], [60, 'ס'], [50, 'נ'], [40, 'מ'], [30, 'ל'], [20, 'כ'], [10, 'י'], [9, 'ט'], [8, 'ח'], [7, 'ז'], [6, 'ו'], [5, 'ה'], [4, 'ד'], [3, 'ג'], [2, 'ב'], [1, 'א']];
function gem(n) {
  n = Math.max(0, Math.floor(+n || 0)); if (!n) return '';
  let out = '';
  while (n > 0) {
    if (n === 15) { out += 'טו'; break; }           // not י-ה
    if (n === 16) { out += 'טז'; break; }           // not י-ו
    const g = GEM.find(([v]) => v <= n); out += g[1]; n -= g[0];
  }
  return out.length > 1 ? out.slice(0, -1) + '״' + out.slice(-1) : out + '׳';
}
function hebDate(d = new Date()) {
  try {
    const p = new Intl.DateTimeFormat('he-u-ca-hebrew', { day: 'numeric', month: 'long', year: 'numeric' }).formatToParts(d);
    const g = k => (p.find(x => x.type === k) || {}).value || '';
    const y = +String(g('year')).replace(/\D/g, '');
    return `${gem(g('day'))} ב${g('month')} ${y ? gem(y % 1000) : ''}`.trim();
  } catch { return d.toLocaleDateString('he-IL'); }
}

// "3 אותיות" / "אות אחת" - the unit, counted properly
const UNITS = {
  letter: ['אות', 'אותיות', 'אות אחת'], word: ['תיבה', 'תיבות', 'תיבה אחת'], verse: ['פסוק', 'פסוקים', 'פסוק אחד'],
  portion: ['פרשה', 'פרשות', 'פרשה אחת'], column: ['עמוד', 'עמודים', 'עמוד אחד'], sheet: ['יריעה', 'יריעות', 'יריעה אחת'],
  special: ['מקטע', 'מקטעים', 'מקטע אחד'], book: ['ספר תורה', 'ספרי תורה', 'ספר תורה שלם'],
};
const countOf = (kind, n, fallback) => {
  const u = UNITS[kind]; if (!u) return `${n > 1 ? n + ' × ' : ''}${fallback || ''}`.trim();
  return n === 1 ? u[2] : `${n} ${u[1]}`;
};

const ORN = c => `<svg width="46" height="46" viewBox="0 0 46 46" fill="none" style="display:block"><path d="M2 2h14M2 2v14M6 6h6M6 6v6" stroke="${c}" stroke-width="1.4" stroke-linecap="round"/><circle cx="17" cy="17" r="2.6" fill="${c}"/></svg>`;
const CROWN = c => `<svg width="74" height="48" viewBox="0 0 74 48" fill="none" style="display:block;margin:0 auto"><path d="M6 40h62M9 40 14 16l9 10L37 8l14 18 9-10 5 24" stroke="${c}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/><circle cx="14" cy="12" r="3" fill="${c}"/><circle cx="37" cy="4" r="3.4" fill="${c}"/><circle cx="60" cy="12" r="3" fill="${c}"/><path d="M4 44h66" stroke="${c}" stroke-width="2.6" stroke-linecap="round"/></svg>`;

/**
 * @param {object} o  org, scroll, donor, kind, qty, unitName, dedication, date, no, signer, signerRole,
 *                    blessing, logo, color, campaign, page (true = standalone printable page)
 */
function certificate(o = {}) {
  const gold = o.color || '#8a6a2f', ink = '#2b2419', soft = '#f7f2e6';
  const what = countOf(o.kind, Math.max(1, +o.qty || 1), o.unitName);
  const scroll = o.scroll ? `בספר התורה ${o.scroll}` : 'בספר התורה';
  const ded = String(o.dedication || '').trim();
  const par = String(o.parasha || '').trim();   // the portion the buyer chose, if the campaign offers the choice
  const body = `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#fffdf7;border:2px solid ${gold};border-radius:4px">
   <tr><td style="padding:0">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;border:1px solid ${gold}33;margin:7px">
     <tr>
      <td style="padding:26px 34px 0;text-align:center">
       ${o.logo ? `<img src="${esc(o.logo)}" alt="" style="height:54px;margin:0 auto 10px;display:block">` : CROWN(gold)}
       <div style="font:600 15px/1.5 'David Libre',Georgia,serif;color:${gold};letter-spacing:.14em;margin-top:8px">${esc(o.org || '')}</div>
      </td>
     </tr>
     <tr><td style="padding:4px 34px 0;text-align:center">
      <div style="font:700 40px/1.2 'David Libre',Georgia,serif;color:${ink};margin:14px 0 2px">תעודת רכישה</div>
      <div style="height:2px;width:120px;background:${gold};margin:10px auto 0"></div>
      <div style="font:400 14px/1.6 'David Libre',Georgia,serif;color:${gold};margin-top:12px;letter-spacing:.08em">בסימן טוב ובמזל טוב</div>

      <div style="font:400 17px/1.9 'David Libre',Georgia,serif;color:${ink};margin:22px 0 0">הרינו לאשר בזה כי</div>
      <div style="font:700 32px/1.4 'David Libre',Georgia,serif;color:${ink};margin:6px 0 2px">${esc(o.donor || '')}</div>
      <div style="font:400 17px/1.9 'David Libre',Georgia,serif;color:${ink}">רכש/ה <b style="color:${gold}">${esc(what)}</b> ${esc(scroll)}</div>
      ${par ? `<div style="font:400 16px/1.7 'David Libre',Georgia,serif;color:${gold};margin-top:2px">בפרשת ${esc(par)}</div>` : ''}
      ${o.tname ? `<div style="font:400 16px/1.7 'David Libre',Georgia,serif;color:${ink};margin-top:2px">האותיות של השם <b style="font-size:22px;color:${gold}">${esc(o.tname)}</b></div>` : ''}
      ${o.places && o.places.list && o.places.list.length ? `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:14px auto 0">
        <tr><td colspan="2" style="font:400 12px/1.4 'David Libre',Georgia,serif;color:${gold};letter-spacing:.14em;text-align:center;padding-bottom:6px">ה מ ק ו ם &nbsp; ב ס פ ר</td></tr>
        ${o.places.list.map(p => p.letter ? `<tr><td style="font:700 22px/1.3 'David Libre',Georgia,serif;color:${gold};padding:2px 0 2px 12px;text-align:center">${esc(p.letter)}</td><td style="font:400 15px/1.6 'David Libre',Georgia,serif;color:${ink};text-align:right">בתיבה "${esc(p.word)}" · ${esc(p.ref)}</td></tr>`
          : `<tr><td colspan="2" style="font:400 15px/1.6 'David Libre',Georgia,serif;color:${ink};text-align:center">${p.from.ref === p.to.ref ? `${esc(p.from.ref)}, מהתיבה "${esc(p.from.word)}" עד "${esc(p.to.word)}"` : `מ${esc(p.from.ref)} עד ${esc(p.to.ref)}`}</td></tr>`).join('')}
        ${o.places.more ? `<tr><td colspan="2" style="font:400 13px/1.6 'David Libre',Georgia,serif;color:${ink}88;text-align:center">ועוד ${o.places.more} מקומות</td></tr>` : ''}</table>` : ''}

      ${ded ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:20px 0 4px"><tr><td style="background:${soft};border:1px solid ${gold}44;border-radius:3px;padding:14px 18px;text-align:center">
        <div style="font:400 12px/1.4 'David Libre',Georgia,serif;color:${gold};letter-spacing:.14em;margin-bottom:6px">ה ה ק ד ש ה</div>
        <div style="font:400 19px/1.7 'David Libre',Georgia,serif;color:${ink};white-space:pre-line">${esc(ded)}</div></td></tr></table>` : ''}

      <div style="font:400 15px/1.9 'David Libre',Georgia,serif;color:${ink}99;margin:${ded ? '16px' : '26px'} 0 0;max-width:430px;margin-inline:auto">${esc(o.blessing || 'יהי רצון שתעמוד לו זכות התורה הקדושה, ויזכה לרוות נחת מכל יוצאי חלציו, ולראות בשמחת בניין בית המקדש.')}</div>
     </td></tr>
     <tr><td style="padding:26px 34px 22px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
       <tr>
        <td width="34%" style="text-align:right;font:400 13px/1.7 'David Libre',Georgia,serif;color:${ink}aa">
         ${esc(o.date || hebDate())}<br><span style="color:${ink}66">תעודה מספר ${esc(o.no || '')}</span></td>
        <td width="32%" style="text-align:center">${CROWN(gold + '55')}</td>
        <td width="34%" style="text-align:left">
         <div style="border-top:1px solid ${ink}55;padding-top:6px;display:inline-block;min-width:150px;text-align:center">
          <div style="font:600 14px/1.5 'David Libre',Georgia,serif;color:${ink}">${esc(o.signer || '')}</div>
          <div style="font:400 12px/1.4 'David Libre',Georgia,serif;color:${ink}88">${esc(o.signerRole || '')}</div></div></td>
       </tr></table>
     </td></tr>
    </table>
   </td></tr>
  </table>`;

  if (!o.page) return body;
  return `<!doctype html><html dir="rtl" lang="he"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>תעודת רכישה · ${esc(o.org || '')}</title><meta name="robots" content="noindex">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=David+Libre:wght@400;500;700&display=swap" rel="stylesheet">
<style>
 *{box-sizing:border-box}
 body{margin:0;background:#efe9dc;padding:26px 14px;font-family:'David Libre',Georgia,serif}
 .sheet{max-width:760px;margin:0 auto}
 .acts{max-width:760px;margin:0 auto 16px;display:flex;gap:10px;justify-content:center;flex-wrap:wrap}
 .acts button,.acts a{font:600 14px/1 'David Libre',Georgia,serif;background:#fff;color:#2b2419;border:1px solid #d6cdb8;border-radius:10px;padding:11px 18px;cursor:pointer;text-decoration:none}
 .acts button:hover,.acts a:hover{background:#faf6ec}
 @media print{body{background:#fff;padding:0}.acts{display:none}.sheet{max-width:none}@page{size:A4 portrait;margin:12mm}}
</style></head><body>
<div class="acts"><button onclick="window.print()">🖨 הדפסה או שמירה כ-PDF</button>${o.campaign ? `<a href="${esc(o.campaign)}">לדף הקמפיין</a>` : ''}</div>
<div class="sheet">${body}</div></body></html>`;
}
const PARASHOT = ['בראשית', 'נח', 'לך לך', 'וירא', 'חיי שרה', 'תולדות', 'ויצא', 'וישלח', 'וישב', 'מקץ', 'ויגש', 'ויחי', 'שמות', 'וארא', 'בא', 'בשלח', 'יתרו', 'משפטים', 'תרומה', 'תצוה', 'כי תשא', 'ויקהל', 'פקודי', 'ויקרא', 'צו', 'שמיני', 'תזריע', 'מצורע', 'אחרי מות', 'קדושים', 'אמור', 'בהר', 'בחקתי', 'במדבר', 'נשא', 'בהעלתך', 'שלח', 'קרח', 'חקת', 'בלק', 'פינחס', 'מטות', 'מסעי', 'דברים', 'ואתחנן', 'עקב', 'ראה', 'שפטים', 'כי תצא', 'כי תבוא', 'נצבים', 'וילך', 'האזינו', 'וזאת הברכה'];
module.exports = { certificate, hebDate, gem, countOf, UNITS, PARASHOT };
