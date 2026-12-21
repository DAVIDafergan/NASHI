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

// A crown drawn with characters and borders only, so it survives every e-mail client (most drop SVG)
const SERIF = `'Frank Ruhl Libre','David Libre','David',Georgia,serif`;
const RULE = (g, w = 90) => `<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="border-collapse:collapse;margin:0 auto"><tr>
  <td style="width:${w}px;vertical-align:middle"><div style="height:1px;background:${g};font-size:0;line-height:0">&nbsp;</div></td>
  <td style="padding:0 10px;color:${g};font:400 11px/1 ${SERIF};vertical-align:middle">◆</td>
  <td style="width:${w}px;vertical-align:middle"><div style="height:1px;background:${g};font-size:0;line-height:0">&nbsp;</div></td></tr></table>`;

/**
 * @param {object} o  org, scroll, donor, kind, qty, unitName, dedication, date, no, signer, signerRole,
 *                    blessing, logo, color, campaign, parasha, tname, places, page (true = standalone printable page)
 */
function certificate(o = {}) {
  // deep night blue and antique gold; a nonprofit's own colour replaces the gold
  const gold = /^#[0-9a-f]{6}$/i.test(o.color || '') ? o.color : '#b38b3a', navy = '#0f1b33', ink = '#1d1a16', paper = '#fdfaf2', mut = '#6d6553';
  const what = countOf(o.kind, Math.max(1, +o.qty || 1), o.unitName);
  const scroll = o.scroll ? `בספר התורה ${o.scroll}` : 'בספר התורה';
  const ded = String(o.dedication || '').trim();
  const par = String(o.parasha || '').trim();
  const tname = [...String(o.tname || '').trim()];
  const places = o.places && o.places.list && o.places.list.length ? o.places : null;
  const cell = (inner, pad = '0') => `<tr><td style="padding:${pad};text-align:center">${inner}</td></tr>`;
  const body = `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:${navy};border-radius:6px">
   <tr><td style="padding:14px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;border:1px solid ${gold}">
     <tr><td style="padding:5px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:${paper};border:2px solid ${gold}">
       <tr><td style="padding:6px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;border:1px solid ${gold}66">
         ${cell(o.logo ? `<img src="${esc(o.logo)}" alt="" style="height:58px;max-width:200px;object-fit:contain;display:block;margin:0 auto">`
            : `<div style="font:400 30px/1 ${SERIF};color:${gold};letter-spacing:6px">✦ ✦ ✦</div>`, '34px 30px 0')}
         ${cell(`<div style="font:700 14px/1.5 ${SERIF};color:${gold};letter-spacing:.32em">${esc(o.org || '')}</div>`, '12px 30px 0')}
         ${cell(`<div style="font:900 46px/1.1 ${SERIF};color:${navy};letter-spacing:.02em">תעודת הקדשה</div>`, '18px 24px 6px')}
         ${cell(RULE(gold), '6px 0 0')}
         ${cell(`<div style="font:400 15px/1.6 ${SERIF};color:${gold};letter-spacing:.24em">בסימן טוב ובמזל טוב</div>`, '10px 24px 0')}
         ${cell(`<div style="font:400 18px/1.8 ${SERIF};color:${mut}">הרינו לאשר בזאת כי</div>`, '26px 24px 0')}
         ${cell(`<div style="font:900 44px/1.25 ${SERIF};color:${ink}">${esc(o.donor || '')}</div>
           <div style="width:70px;height:2px;background:${gold};margin:10px auto 0;font-size:0;line-height:0">&nbsp;</div>`, '4px 24px 0')}
         ${cell(`<div style="font:400 19px/1.8 ${SERIF};color:${ink}">הקדיש/ה <b style="color:${gold};font-weight:700">${esc(what)}</b> ${esc(scroll)}</div>
           ${par ? `<div style="font:400 17px/1.7 ${SERIF};color:${mut}">בפרשת <b style="color:${ink}">${esc(par)}</b></div>` : ''}`, '16px 30px 0')}
         ${tname.length ? cell(`<div style="font:400 13px/1.4 ${SERIF};color:${gold};letter-spacing:.3em;margin-bottom:10px">האותיות של השם</div>
           <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="border-collapse:separate;border-spacing:6px 0;margin:0 auto"><tr>${tname.map(ch => `<td style="width:54px;height:62px;text-align:center;vertical-align:middle;border:1px solid ${gold};background:#fff;font:900 36px/1 ${SERIF};color:${navy}">${esc(ch)}</td>`).join('')}</tr></table>`, '22px 20px 0') : ''}
         ${places ? cell(`<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="border-collapse:collapse;margin:0 auto;max-width:440px">
           <tr><td colspan="2" style="font:400 13px/1.4 ${SERIF};color:${gold};letter-spacing:.3em;text-align:center;padding-bottom:8px">המקום בספר</td></tr>
           ${places.list.map(p => p.letter
             ? `<tr><td style="padding:3px 0 3px 12px;font:900 22px/1.3 ${SERIF};color:${gold};text-align:center;width:28px">${esc(p.letter)}</td><td style="padding:3px 0;font:400 16px/1.5 ${SERIF};color:${ink};text-align:right">בתיבה "${esc(p.word)}" · <span style="color:${mut}">${esc(p.ref)}</span></td></tr>`
             : `<tr><td colspan="2" style="padding:3px 0;font:400 16px/1.5 ${SERIF};color:${ink};text-align:center">${p.from.ref === p.to.ref ? `${esc(p.from.ref)}, מהתיבה "${esc(p.from.word)}" עד "${esc(p.to.word)}"` : `מ${esc(p.from.ref)} עד ${esc(p.to.ref)}`}</td></tr>`).join('')}
           ${places.more ? `<tr><td colspan="2" style="font:400 14px/1.6 ${SERIF};color:${mut};text-align:center">ועוד ${places.more} מקומות</td></tr>` : ''}</table>`, '22px 24px 0') : ''}
         ${ded ? cell(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;max-width:460px;margin:0 auto"><tr><td style="background:${navy};padding:16px 20px;text-align:center;border-radius:2px">
           <div style="font:400 12px/1.4 ${SERIF};color:${gold};letter-spacing:.34em;margin-bottom:6px">הקדשה</div>
           <div style="font:700 21px/1.6 ${SERIF};color:#f6efdc;white-space:pre-line">${esc(ded)}</div></td></tr></table>`, '24px 30px 0') : ''}
         ${cell(`<div style="font:400 16px/1.9 ${SERIF};color:${mut};max-width:440px;margin:0 auto">${esc(o.blessing || 'יהי רצון שתעמוד לו זכות התורה הקדושה, ויזכה לרוות נחת מכל יוצאי חלציו, ולראות בשמחת בניין בית המקדש.')}</div>`, '24px 34px 0')}
         ${cell(RULE(gold, 60), '22px 0 0')}
         <tr><td style="padding:20px 34px 30px">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>
           <td width="50%" style="text-align:right;vertical-align:bottom;font:400 14px/1.7 ${SERIF};color:${ink};white-space:nowrap">${esc(o.date || hebDate())}<br><span style="color:${mut};font-size:13px">תעודה מספר ${esc(o.no || '')}</span></td>
           <td width="50%" style="text-align:left;vertical-align:bottom">
            ${o.signer || o.signerRole ? `<div style="display:inline-block;min-width:160px;text-align:center;border-top:1px solid ${gold};padding-top:7px">
             <div style="font:700 15px/1.5 ${SERIF};color:${ink}">${esc(o.signer || '')}</div>
             <div style="font:400 13px/1.4 ${SERIF};color:${mut}">${esc(o.signerRole || '')}</div></div>` : ''}</td>
          </tr></table></td></tr>
        </table>
       </td></tr>
      </table>
     </td></tr>
    </table>
   </td></tr>
  </table>`;

  if (!o.page) return body;
  return `<!doctype html><html dir="rtl" lang="he"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>תעודת הקדשה · ${esc(o.org || '')}</title><meta name="robots" content="noindex">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Frank+Ruhl+Libre:wght@400;700;900&display=swap" rel="stylesheet">
<style>
 *{box-sizing:border-box}
 body{margin:0;background:radial-gradient(120% 80% at 50% 0%,#24324f,#0b1222 70%);min-height:100vh;padding:28px 14px;font-family:${SERIF}}
 .sheet{max-width:720px;margin:0 auto;box-shadow:0 40px 80px -30px #000c}
 .acts{max-width:720px;margin:0 auto 18px;display:flex;gap:10px;justify-content:center;flex-wrap:wrap}
 .acts button,.acts a{font:700 15px/1 ${SERIF};background:transparent;color:#ecd9a8;border:1px solid #b38b3a;border-radius:999px;padding:12px 20px;cursor:pointer;text-decoration:none}
 .acts button:hover,.acts a:hover{background:#b38b3a22}
 @media(max-width:520px){.sheet td{padding-left:14px!important;padding-right:14px!important}}
 @media print{body{background:#fff;padding:0}.acts{display:none}.sheet{max-width:none;box-shadow:none}@page{size:A4 portrait;margin:10mm}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body>
<div class="acts"><button onclick="window.print()">הדפסה או שמירה כ-PDF</button>${o.campaign ? `<a href="${esc(o.campaign)}">לדף הקמפיין</a>` : ''}</div>
<div class="sheet">${body}</div></body></html>`;
}
const PARASHOT = ['בראשית', 'נח', 'לך לך', 'וירא', 'חיי שרה', 'תולדות', 'ויצא', 'וישלח', 'וישב', 'מקץ', 'ויגש', 'ויחי', 'שמות', 'וארא', 'בא', 'בשלח', 'יתרו', 'משפטים', 'תרומה', 'תצוה', 'כי תשא', 'ויקהל', 'פקודי', 'ויקרא', 'צו', 'שמיני', 'תזריע', 'מצורע', 'אחרי מות', 'קדושים', 'אמור', 'בהר', 'בחקתי', 'במדבר', 'נשא', 'בהעלתך', 'שלח', 'קרח', 'חקת', 'בלק', 'פינחס', 'מטות', 'מסעי', 'דברים', 'ואתחנן', 'עקב', 'ראה', 'שפטים', 'כי תצא', 'כי תבוא', 'נצבים', 'וילך', 'האזינו', 'וזאת הברכה'];
module.exports = { certificate, hebDate, gem, countOf, UNITS, PARASHOT };
