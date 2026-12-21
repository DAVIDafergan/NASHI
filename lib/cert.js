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

// Fonts every e-mail client can fall back from; the printable page loads Heebo and Frank Ruhl Libre
const SANS = `Heebo,'Segoe UI',Arial,sans-serif`, SERIF = `'Frank Ruhl Libre','David Libre',David,Georgia,serif`;
// the living book's colours; where a client cannot draw a gradient it keeps the solid colour before it
const G1 = '#4f8ef7', G2 = '#8b5cf6', G3 = '#e8669e', G4 = '#f6a34c', GRAD = `linear-gradient(100deg,${G1},${G2} 38%,${G3} 72%,${G4})`;

// the words a donor sends to friends: what they did, and the link where friends can do the same
function shareText(o) {
  const n = [...String(o.tname || '')].length, what = n ? `את השם "${o.tname}"` : countOf(o.kind, Math.max(1, +o.qty || 1), o.unitName);
  return `הקדשתי ${what} בספר התורה${o.org ? ' של ' + o.org : ''} ✨\nכל אות שמוקדשת נכתבת בתוך הספר, במקום האמיתי שלה.\nגם אתם יכולים להיות שותפים:\n${o.campaign || ''}`.trim();
}

/**
 * @param {object} o  org, scroll, donor, kind, qty, unitName, dedication, date, no, signer, signerRole,
 *                    blessing, logo, campaign, parasha, tname, places, page (true = standalone printable page)
 */
function certificate(o = {}) {
  const ink = '#14172b', mut = '#6b6f86', line = '#ebe9f5', soft = '#f7f6fe', lav = '#d8d0fb';
  const what = countOf(o.kind, Math.max(1, +o.qty || 1), o.unitName);
  const scroll = o.scroll ? `בספר התורה ${o.scroll}` : 'בספר התורה';
  const ded = String(o.dedication || '').trim(), par = String(o.parasha || '').trim();
  const tname = [...String(o.tname || '').trim()];
  const places = o.places && o.places.list && o.places.list.length ? o.places : null;
  const home = String(o.home || '').replace(/\/$/, '');
  const gt = (txt, size, w = 900, font = SANS) => `<span class="gt" style="color:${G2};font:${w} ${size}/1.15 ${font}">${txt}</span>`;
  const row = (inner, pad) => `<tr><td style="padding:${pad};text-align:center">${inner}</td></tr>`;
  const label = t => `<div style="font:700 13px/1.4 ${SANS};color:${mut};letter-spacing:.12em;margin-bottom:10px">${t}</div>`;
  const bar = w => `<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="border-collapse:collapse;margin:0 auto"><tr><td style="width:${w}px;height:3px;border-radius:3px;background:${G2};background-image:${GRAD};font-size:0;line-height:0">&nbsp;</td></tr></table>`;
  // the seal: a round badge in the book's colours, with the first letter of the Torah
  const seal = (d, f) => `<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="border-collapse:separate;margin:0 auto"><tr><td style="width:${d}px;height:${d}px;border-radius:50%;background:${G2};background-image:${GRAD};text-align:center;vertical-align:middle;box-shadow:0 0 0 5px #fff,0 0 0 6.5px ${lav}">
    <span style="font:900 ${f}px/1 ${SERIF};color:#fff">ב</span></td></tr></table>`;
  const body = `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="card" style="border-collapse:separate;background:${G2};background-image:${GRAD};border-radius:26px">
   <tr><td style="padding:7px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;background:#fff;border-radius:20px">
     <tr><td style="padding:12px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;border:1.5px solid ${lav};border-radius:14px">
       ${row(o.logo ? `<img src="${esc(o.logo)}" alt="" style="height:56px;max-width:200px;object-fit:contain;display:block;margin:0 auto">` : seal(78, 42), '34px 24px 0')}
       ${row(`<div style="font:700 15px/1.5 ${SANS};color:${mut};letter-spacing:.06em">${esc(o.org || '')}</div>`, '18px 24px 0')}
       ${row(`<div style="font:900 52px/1.1 ${SERIF};color:${ink}">תעודת הקדשה</div>`, '10px 20px 12px')}
       ${row(bar(84), '0')}
       ${row(`<div style="font:500 15px/1.5 ${SANS};color:${mut};letter-spacing:.28em">בסימן טוב ובמזל טוב</div>`, '14px 20px 0')}
       ${row(`<div style="font:400 18px/1.6 ${SERIF};color:${mut}">הרינו לאשר בזאת כי</div>`, '26px 20px 0')}
       ${row(gt(esc(o.donor || ''), '50px', 900, SERIF), '6px 20px 0')}
       ${row(`<div style="font:500 19px/1.65 ${SANS};color:${ink}">הקדיש/ה ${gt(esc(what), '19px', 800)} ${esc(scroll)}</div>
         ${par ? `<div style="font:500 17px/1.6 ${SANS};color:${mut}">בפרשת <b style="color:${ink}">${esc(par)}</b></div>` : ''}`, '12px 34px 0')}
       ${tname.length ? row(`${label('השם שנכתב בספר')}
         <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="border-collapse:separate;border-spacing:8px 0;margin:0 auto"><tr>${tname.map(ch => `<td class="tile" style="width:60px;height:72px;text-align:center;vertical-align:middle;background:${soft};border:1px solid ${lav};border-radius:16px">${gt(esc(ch), '40px', 900, SERIF)}</td>`).join('')}</tr></table>`, '26px 14px 0') : ''}
       ${places ? row(`${label('איפה זה כתוב בספר')}
         <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="border-collapse:collapse;margin:0 auto;width:100%;max-width:420px">
         ${places.list.map((p, i) => `<tr><td style="padding:8px 4px;border-top:${i ? `1px solid ${line}` : '0'};text-align:right;font:500 16px/1.5 ${SANS};color:${ink}">${p.letter
            ? `<span style="display:inline-block;width:32px;text-align:center">${gt(esc(p.letter), '23px', 900, SERIF)}</span> בתיבה <b>"${esc(p.word)}"</b> <span style="color:${mut}">· ${esc(p.ref)}</span>`
            : (p.from.ref === p.to.ref ? `${esc(p.from.ref)}, מהתיבה <b>"${esc(p.from.word)}"</b> עד <b>"${esc(p.to.word)}"</b>` : `מ${esc(p.from.ref)} עד ${esc(p.to.ref)}`)}</td></tr>`).join('')}
         ${places.more ? `<tr><td style="padding:8px 4px;border-top:1px solid ${line};text-align:center;font:500 14px/1.5 ${SANS};color:${mut}">ועוד ${places.more} מקומות</td></tr>` : ''}</table>`, '26px 30px 0') : ''}
       ${ded ? row(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;max-width:460px;margin:0 auto"><tr>
         <td style="background:${soft};border:1px solid ${lav};border-radius:18px;padding:16px 20px;text-align:center">${label('הקדשה')}<div style="font:900 24px/1.5 ${SERIF};color:${ink};white-space:pre-line">${esc(ded)}</div></td></tr></table>`, '26px 30px 0') : ''}
       ${row(`<div style="font:400 17px/1.8 ${SERIF};color:${mut};max-width:440px;margin:0 auto">${esc(o.blessing || 'יהי רצון שתעמוד לו זכות התורה הקדושה, ויזכה לרוות נחת מכל יוצאי חלציו, ולראות בשמחת בניין בית המקדש.')}</div>`, '24px 34px 0')}
       <tr><td style="padding:30px 26px 22px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>
         <td width="36%" style="text-align:right;vertical-align:bottom;font:500 14px/1.7 ${SANS};color:${ink};white-space:nowrap">${esc(o.date || hebDate())}<br><span style="color:${mut};font-size:13px">תעודה מס׳ ${esc(o.no || '')}</span></td>
         <td width="28%" style="text-align:center;vertical-align:bottom">${o.logo ? seal(58, 30) : ''}</td>
         <td width="36%" style="text-align:left;vertical-align:bottom">${o.signer || o.signerRole ? `<div style="display:inline-block;min-width:130px;text-align:center;border-top:1.5px solid ${ink};padding-top:6px;font:500 14px/1.6 ${SANS};color:${ink}"><b style="font-weight:800">${esc(o.signer || '')}</b>${o.signerRole ? `<br><span style="color:${mut};font-size:13px">${esc(o.signerRole)}</span>` : ''}</div>` : ''}</td>
        </tr></table></td></tr>
       <tr><td style="padding:0 20px 18px;text-align:center">
        <table role="presentation" class="brand" cellpadding="0" cellspacing="0" align="center" style="border-collapse:collapse;margin:0 auto"><tr>
         <td style="font:500 12px/1 ${SANS};color:${mut};padding-left:8px;vertical-align:middle">הונפקה באמצעות</td>
         ${home ? `<td style="vertical-align:middle;padding-left:5px"><img src="${esc(home)}/apple-touch-icon.png" alt="" width="20" height="20" style="display:block;width:20px;height:20px;border-radius:5px"></td>` : ''}
         <td style="vertical-align:middle;direction:ltr;font:900 16px/1 ${SANS};color:${ink}">Give<span style="color:#1d4ed8">IL</span></td>
        </tr></table></td></tr>
      </table>
     </td></tr>
    </table>
   </td></tr>
  </table>`;

  if (!o.page) return body;
  const wa = o.campaign ? `https://wa.me/?text=${encodeURIComponent(shareText(o))}` : '';
  return `<!doctype html><html dir="rtl" lang="he"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>תעודת הקדשה · ${esc(o.org || '')}</title><meta name="robots" content="noindex">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Heebo:wght@400;500;700;800;900&family=Frank+Ruhl+Libre:wght@900&display=swap" rel="stylesheet">
<style>
 *{box-sizing:border-box}
 body{margin:0;min-height:100vh;background:#f6f6fb;padding:30px 14px 40px;font-family:${SANS};color:${ink};overflow-x:hidden}
 body::before{content:"";position:fixed;inset:-30% -20% auto;height:70vh;z-index:-1;filter:blur(80px);opacity:.38;background:radial-gradient(35% 55% at 15% 45%,${G1},transparent 70%),radial-gradient(35% 55% at 45% 30%,${G2},transparent 70%),radial-gradient(35% 55% at 75% 45%,${G3},transparent 70%),radial-gradient(30% 50% at 95% 30%,${G4},transparent 70%)}
 .wrap{max-width:660px;margin:0 auto}
 .card{box-shadow:0 40px 80px -40px #3b2e8a55}
 .gt{background:${GRAD};-webkit-background-clip:text;background-clip:text;color:transparent!important}
 .acts{display:grid;gap:10px;margin:22px auto 0;max-width:460px}
 .card{box-shadow:0 40px 80px -36px #5b3fd055}
 .acts a,.acts button{display:flex;align-items:center;justify-content:center;gap:10px;min-height:56px;border-radius:999px;font:800 17px ${SANS};text-decoration:none;cursor:pointer;border:0}
 .wa{background:#25d366;color:#fff;box-shadow:0 16px 30px -14px #25d366}
 .more{background:${GRAD};color:#fff;box-shadow:0 16px 30px -14px #7a52e6}
 .pr{background:#fff;color:${ink};border:1px solid ${line}!important}
 .acts a:focus-visible,.acts button:focus-visible{outline:3px solid ${G2};outline-offset:3px}
 .note{text-align:center;color:${mut};font-size:14px;margin:6px 0 0}
 @media(max-width:520px){.card td{padding-left:14px!important;padding-right:14px!important}.tile{width:48px!important;height:60px!important}.card .brand td{padding:0 3px!important}}
 @media print{body{background:#fff;padding:0}body::before,.acts,.note{display:none}.card{box-shadow:none}@page{size:A4 portrait;margin:12mm}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body><div class="wrap">
${body}
<div class="acts">
 ${wa ? `<a class="wa" href="${esc(wa)}" target="_blank" rel="noopener"><svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15l-1.3 4.6 4.7-1.2A10 10 0 1 0 12 2zm5.8 14.1c-.2.7-1.4 1.3-2 1.4-.5.1-1.1.1-1.8-.1a14 14 0 0 1-6.1-5.3c-.5-.8-.8-1.6-.8-2.4 0-.9.5-1.5.8-1.8.2-.2.4-.3.7-.3h.5c.2 0 .4 0 .6.5l.8 1.9c.1.2 0 .4-.1.6l-.4.5c-.1.2-.3.3-.1.6a9 9 0 0 0 4 3.5c.3.1.4.1.6-.1l.9-1c.2-.2.3-.2.6-.1l1.8.9c.3.1.5.2.5.4 0 .1 0 .6-.2 1.2z"/></svg>שתפו בוואטסאפ, שגם חברים יקדישו</a>` : ''}
 ${o.campaign ? `<a class="more" href="${esc(o.campaign)}">להקדיש עוד אות</a>` : ''}
 <button class="pr" onclick="window.print()">הדפסה או שמירה כ-PDF</button>
</div>
${wa ? '<p class="note">החברים יקבלו קישור לדף הקמפיין, ויוכלו לכתוב גם את השם שלהם בספר</p>' : ''}
</div></body></html>`;
}
const PARASHOT = ['בראשית', 'נח', 'לך לך', 'וירא', 'חיי שרה', 'תולדות', 'ויצא', 'וישלח', 'וישב', 'מקץ', 'ויגש', 'ויחי', 'שמות', 'וארא', 'בא', 'בשלח', 'יתרו', 'משפטים', 'תרומה', 'תצוה', 'כי תשא', 'ויקהל', 'פקודי', 'ויקרא', 'צו', 'שמיני', 'תזריע', 'מצורע', 'אחרי מות', 'קדושים', 'אמור', 'בהר', 'בחקתי', 'במדבר', 'נשא', 'בהעלתך', 'שלח', 'קרח', 'חקת', 'בלק', 'פינחס', 'מטות', 'מסעי', 'דברים', 'ואתחנן', 'עקב', 'ראה', 'שפטים', 'כי תצא', 'כי תבוא', 'נצבים', 'וילך', 'האזינו', 'וזאת הברכה'];
module.exports = { certificate, shareText, hebDate, gem, countOf, UNITS, PARASHOT };
