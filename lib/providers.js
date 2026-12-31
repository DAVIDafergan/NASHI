// Payment provider adapters. Each `start(ctx)` returns an instruction for the browser:
//   {mode:'redirect', url}            -> go to a hosted payment page
//   {mode:'iframe', url, post}        -> embed hosted page (Nedarim Plus)
//   {mode:'paypal', clientId, ...}    -> PayPal JS SDK
//   {mode:'test', url}                -> built-in sandbox checkout
// Callbacks/webhooks call `markPaid(donationId, ref, meta)` through the server.

const https = require('https');
const { URL } = require('url');

function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method, headers }, res => {
      let data = ''; res.on('data', c => data += c); res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject); if (body) req.write(body); req.end();
  });
}
const form = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');

const GROW_PAGE = { bit: 'bitPageCode', applepay: 'applePageCode', googlepay: 'googlePageCode', paybox: 'payboxPageCode' };
const providers = {
  // ---- built-in sandbox ----
  test: {
    label: 'מצב בדיקה (ללא סליקה)',
    fields: [],
    start: async ({ base, donation }) => ({ mode: 'test', url: `${base}/pay/test/${donation.token}` })
  },

  // ---- Nedarim Plus (matara.pro) iframe ----
  nedarim: {
    label: 'נדרים פלוס',
    fields: [{ k: 'mosadId', l: 'מספר מוסד', h: 'בפינה העליונה של נדרים פלוס, ליד שם המוסד. למשל 7011515' }, { k: 'apiValid', l: 'סיסמת אימות לדף התשלום', h: 'בנדרים: הגדרות ← מפתחות API ← ApiValid' }, { k: 'apiPassword', l: 'סיסמת API', h: 'אותו מסך, שורת ApiPassword. בלעדיה תרומה לא נספרת — כל תרומה מאומתת מול נדרים', secret: true, required: true }, { k: 'group', l: 'שם קבוצה בנדרים', h: 'לא חובה — לדוחות' }, { k: 'webhookSecret', l: 'מפתח חתימת HMAC (לא חובה)', h: 'אם הפעלתם בנדרים: הגדרות ← API ← Webhook ← חתימת HMAC, הדביקו כאן את אותו מפתח. מרגע זה רק עדכון חתום ייספר.', secret: true }],
    start: async ({ base, donation, campaign, cfg, method }) => {
      if (method === 'bit') return providers.nedarim.startBit({ base, donation, campaign, cfg });
      // Nedarim's document: every parameter must be present even when empty; values that look like HTML (< followed by a letter, &#)
      // are rejected by their server, and a comment with a link is refused. Lengths are the documented maximums.
      const clean = (v, n) => String(v || '').replace(/<\/?[a-z!?][^>]*>?/gi, ' ').replace(/[<>]/g, ' ').replace(/&#/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
      const noLinks = v => String(v || '').replace(/https?:\/\/\S+/gi, ' ').replace(/\bwww\.\S+/gi, ' ').replace(/src\s*=/gi, ' ');
      const [first, ...rest] = clean(donation.name, 101).split(' ');
      const out = {
        mode: 'iframe',
        url: 'https://www.matara.pro/nedarimplus/iframe/?language=he',
        post: {
          Mosad: String(cfg.mosadId || '').trim(), ApiValid: String(cfg.apiValid || '').trim(),
          PaymentType: donation.monthly ? 'HK' : 'Ragil',
          Currency: donation.currency === 'USD' ? '2' : '1',
          Zeout: String(donation.id_number || '').replace(/\D/g, '').slice(0, 9),
          FirstName: (first || '').slice(0, 50), LastName: rest.join(' ').slice(0, 50), Street: '', City: '',
          Phone: String(donation.phone || '').replace(/\D/g, '').slice(0, 20), Mail: clean(donation.email, 50),
          Amount: String(donation.monthly ? Math.round(donation.amount / (donation.installments || 1)) : donation.amount), Tashlumim: String(donation.installments || 1),
          Day: '', StartFrom: '',
          Groupe: clean(cfg.group || campaign.title, 100), Comment: clean(noLinks(donation.dedication), 300),
          Param1: String(donation.id), Param2: donation.token,
          ForceUpdateMatching: '', ThirdPartyReceipt: '',
          CallBack: `${base}/pay/nedarim/callback`, CallBackMailError: '',
          Tokef: ''
        }
      };
      // Apple Pay, Google Pay and bank transfer ("העברה בקליק") run in Nedarim's iframe v3 (StartPayment), narrowed to the
      // method the donor chose (Methods). Apple/Google Pay are charged as card transactions (same Param1/Param2 callback);
      // the transfer, like Bit, has no Param1, so our id and token travel together in Param2. One payment, shekels.
      const V3 = { applepay: 'ApplePay', googlepay: 'GooglePay', transfer: 'DigitalTransfer' }[method];
      if (V3) {
        if (donation.monthly || (+donation.installments || 1) > 1) throw new Error('בארנק דיגיטלי ובהעברה בנקאית התרומה היא בתשלום אחד. להוראת קבע או לתשלומים בחרו כרטיס אשראי');
        if (method === 'transfer' && (donation.currency || 'ILS') !== 'ILS') throw new Error('העברה בנקאית פועלת בשקלים בלבד');
        return { mode: 'iframe3', url: 'https://www.matara.pro/nedarimplus/iframe/v3/?language=he', post: { ...out.post, PaymentType: 'Ragil', Tashlumim: '1', Methods: V3,
          ...(method === 'transfer' ? { Param1: '', Param2: `${donation.id}.${donation.token}` } : {}) } };
      }
      // The first month charged at once (Nedarim's document: "חיוב מיידי + הוראת קבע בהזנת כרטיס אחת"): a regular charge of one
      // month, and only when it is approved, a standing order for the months left, starting a month from today (StartFrom).
      // The donor learns in seconds whether the card works; both go through the same card entry, one message after the other.
      let st = {}; try { st = typeof campaign.settings === 'string' ? JSON.parse(campaign.settings || '{}') : (campaign.settings || {}); } catch { }
      const months = +donation.installments || 1;
      if (donation.monthly && st.hkFirstNow === true) {
        const per = String(Math.round(donation.amount / months));
        const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(new Date()).map(x => [x.type, x.value]));
        let y = +p.year, m = +p.month + 1; if (m > 12) { m = 1; y++; }
        const day = Math.min(+p.day, 28), startFrom = `${String(day).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
        out.hkFirst = true;
        // the receipt shows the comment ("הערה מצורפת"): it says plainly which charge this is and that it is a standing order
        const cur = (({ USD: '$', EUR: '€', GBP: '£' })[donation.currency] || '₪'), ded = out.post.Comment ? ' | ' + out.post.Comment : '';
        const c1 = months > 1 ? `הוראת קבע: חיוב ראשון מתוך ${months} (${cur}${per} לחודש). החיובים הבאים מ-${startFrom}` : `הוראת קבע: חיוב יחיד (${cur}${per})`;
        const c2 = `הוראת קבע: ${cur}${per} לחודש, ${months - 1} חיובים מ-${startFrom} (החיוב הראשון מתוך ${months} נגבה בהקמה)`;
        out.post = { ...out.post, PaymentType: 'Ragil', Amount: per, Tashlumim: '1', Comment: clean(c1 + ded, 300) };
        if (months > 1) out.post2 = { ...out.post, PaymentType: 'HK', Amount: per, Tashlumim: String(months - 1), StartFrom: startFrom, Comment: clean(c2 + ded, 300) };
      }
      return out;
    },
    // Bit through Nedarim (their DebitBit API): we open the Bit request on the server and send the donor to the short link it
    // returns (on a phone it opens the Bit app; on a computer it shows a code to scan). Bit takes one payment in shekels, up to
    // ₪3,600, and has no Param1 - our donation id and token travel together in Param2.
    startBit: async ({ base, donation, campaign, cfg }) => {
      if (donation.monthly || (+donation.installments || 1) > 1) throw new Error('בביט אפשר לתרום רק בתשלום אחד. להוראת קבע או לתשלומים בחרו כרטיס אשראי');
      if ((donation.currency || 'ILS') !== 'ILS') throw new Error('ביט פועל בשקלים בלבד');
      if (+donation.amount > 3600) throw new Error('בביט אפשר לתרום עד ₪3,600. לסכום גבוה יותר בחרו כרטיס אשראי');
      const phone = String(donation.phone || '').replace(/\D/g, '').replace(/^972/, '0');
      if (!/^05\d{8}$/.test(phone)) throw new Error('לתשלום בביט צריך מספר נייד ישראלי (05…). הוסיפו אותו בטופס');
      const clean = (v, n) => String(v || '').replace(/<[^>]*>?/g, ' ').replace(/[<>]/g, ' ').replace(/&#/g, ' ').replace(/https?:\/\/\S+/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
      const body = form({
        Action: 'CreateTransaction', MosadId: String(cfg.mosadId || '').trim(), ApiValid: String(cfg.apiValid || '').trim(),
        Zeout: String(donation.id_number || '').replace(/\D/g, '').slice(0, 9), ClientName: clean(donation.name, 50) || 'תורם', Street: '', City: '',
        Phone: phone, Mail: clean(donation.email, 50), Amount: String(donation.amount), Currency: '1', Tashlumim: '1',
        Groupe: clean(cfg.group || campaign.title, 100), Comment: clean(donation.dedication, 300),
        Param2: `${donation.id}.${donation.token}`, CallBack: `${base}/pay/nedarim/callback`,
        UrlSuccess: `${base}/pay/return/${donation.token}?r=ok`, UrlFailure: `${base}/pay/return/${donation.token}?r=fail`,
        // Redirect: where Bit sends the donor at the end, in place of Nedarim's own thank-you page (which can leave him on the
        // Bit processor's page). Our return page checks the payment with Nedarim and shows thanks or "not approved".
        Redirect: `${base}/pay/return/${donation.token}?r=bit`
      });
      const r = await request('https://matara.pro/nedarimplus/V6/Files/WebServices/DebitBit.aspx', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }, body });
      let j = null; try { j = JSON.parse(r.body); } catch { }
      if (!j) throw new Error('נדרים ביט: תשובה לא צפויה (' + String(r.body || r.status).slice(0, 120) + ')');
      if (!/^ok$/i.test(String(j.Status || '')) || !/^https?:\/\//.test(String(j.Message || ''))) throw new Error('נדרים ביט: ' + String(j.Message || 'הבקשה נדחתה').slice(0, 200));
      // bitWait: the donor's page stays open and waits for the payment, and the Bit link opens beside it. At the end of a
      // Bit payment the donor may be left on the Bit processor's page and never come back through UrlSuccess / Redirect.
      return { mode: 'redirect', bitWait: true, url: String(j.Message), ref: 'BIT' + String(j.PreTransactionId || '') };
    },
    // Has the donor approved the Bit request? OK = paid, and Message is then Nedarim's transaction id
    checkBit: async ({ cfg, preId }) => {
      const r = await request(`https://matara.pro/nedarimplus/V6/Files/WebServices/DebitBit.aspx?${form({ Action: 'CheckTransaction', MosadId: String(cfg.mosadId || '').trim(), TransactionId: preId })}`);
      let j = null; try { j = JSON.parse(r.body); } catch { }
      if (!j) throw new Error('nedarim bit check: ' + String(r.body || r.status).slice(0, 120));
      const ok = /^ok$/i.test(String(j.Status || ''));
      return { paid: ok, transactionId: ok ? String(j.Message || '').trim() : '', refused: !ok && /לא אושרה/.test(String(j.Message || '')), message: String(j.Message || '') };
    },
    // Nedarim Plus posts form fields to CallBack after a transaction. A Bit notice has no Param1: Param2 is "<donation id>.<token>",
    // and the transaction id comes as ID.
    callback: (body) => {
      const ok = /^(ok|success|approved|1)$/i.test(String(body.Status || body.status || '').trim());
      const p2 = String(body.Param2 || ''), bit = !String(body.Param1 || '').trim() && /^\d+\.[a-f0-9]{16,64}$/i.test(p2);
      const [bid, btok] = bit ? p2.split('.') : [];
      return { donationId: bit ? +bid : +(body.Param1 || 0), token: bit ? btok : body.Param2, bit, paid: ok, ref: String(body.TransactionId || body.KevaId || (bit ? body.ID || body.Id || '' : '')), mosad: String(body.Mosad || body.MosadId || body.MosadNumber || ''), amount: +(body.Amount || 0), meta: body };
    },
    // Server-to-server verification: pull the transaction from Nedarim's own history (needs ApiPassword).
    // Returns {found, amount, currency, record} or throws on network/auth error.
    fetchHistory: async ({ cfg, lastId, max = 50 }) => {
      const q = form({ Action: 'GetHistoryJson', MosadId: cfg.mosadId, ApiPassword: cfg.apiPassword, LastId: lastId || undefined, MaxId: max });
      const r = await request(`https://matara.pro/nedarimplus/Reports/Manage3.aspx?${q}`);
      let j; try { j = JSON.parse(r.body); } catch { throw new Error('Nedarim: ' + r.body.slice(0, 120)); }
      if (!Array.isArray(j)) throw new Error('Nedarim: ' + (j?.Message || j?.Error || 'bad response'));
      return j;
    },
    // The standing orders registered at Nedarim (read only). The name of the report differs between accounts, so a few are tried.
    fetchKeva: async ({ cfg }) => {
      let last = '';
      for (const Action of ['GetKevaJson', 'GetKevaNew', 'GetKeva']) {
        const r = await request(`https://matara.pro/nedarimplus/Reports/Manage3.aspx?${form({ Action, MosadId: cfg.mosadId, ApiPassword: cfg.apiPassword })}`);
        let j; try { j = JSON.parse(r.body); } catch { last = String(r.body || '').slice(0, 80); continue; }
        const rows = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : Array.isArray(j?.Data) ? j.Data : null;
        if (rows) return { action: Action, rows };
        last = String(j?.Message || j?.Error || '').slice(0, 80);
      }
      throw new Error('Nedarim keva: ' + (last || 'no list'));
    },
    // One standing order in full (GetKevaId): its status (1 active, 2 frozen, 3 deleted), the charges done and the sum charged so far.
    kevaInfo: async ({ cfg, kevaId }) => {
      const r = await request(`https://matara.pro/nedarimplus/Reports/Manage3.aspx?${form({ Action: 'GetKevaId', MosadId: cfg.mosadId, ApiPassword: cfg.apiPassword, KevaId: String(kevaId) })}`);
      let j; try { j = JSON.parse(r.body); } catch { throw new Error('נדרים: ' + String(r.body || '').slice(0, 120)); }
      if (!j || (j.KevaId === undefined && j.KevaStatus === undefined)) throw new Error('נדרים: ' + String(j?.Message || j?.Error || 'ההוראה לא נמצאה').slice(0, 120));
      return { status: +j.KevaStatus || 0, success: +j.KevaSuccess || 0, left: +j.KevaTashlumim || 0, amount: +j.KevaAmount || 0, charged: +j.TotalHistoryAmount || 0, next: String(j.KevaNextDate || '') };
    },
    // Change a standing order (UpdateKevaNew): only the fields sent change - the monthly sum, the charges left, the next charge date (dd/MM/yyyy).
    kevaEdit: async ({ cfg, kevaId, amount, left, next }) => {
      const q = { Action: 'UpdateKevaNew', MosadId: cfg.mosadId, ApiPassword: cfg.apiPassword, KevaId: String(kevaId) };
      if (amount !== undefined) q.Amount = String(amount); if (left !== undefined) q.Tashlumim = String(left); if (next !== undefined) q.NextDate = String(next);
      const r = await request(`https://matara.pro/nedarimplus/Reports/Manage3.aspx?${form(q)}`);
      let j; try { j = JSON.parse(r.body); } catch { throw new Error('נדרים: ' + String(r.body || '').slice(0, 160)); }
      if (String(j.Result || j.Status || '').toUpperCase() !== 'OK') throw new Error('נדרים: ' + String(j.Message || j.Error || 'העדכון נכשל').slice(0, 160));
      return { ok: true };
    },
    // Delete (for good), freeze or switch back on one standing order. Nedarim answers "OK" in plain text; anything else is the reason it refused.
    kevaAct: async ({ cfg, kevaId, act }) => {
      const Action = { delete: 'DeleteKeva', freeze: 'DisableKeva', resume: 'EnableKevaNew' }[act]; if (!Action) throw new Error('פעולה לא מוכרת');
      const r = await request(`https://matara.pro/nedarimplus/Reports/Manage3.aspx?${form({ Action, MosadId: cfg.mosadId, ApiPassword: cfg.apiPassword, KevaId: String(kevaId) })}`);
      const t = String(r.body || '').trim();
      if (act === 'resume') { let j; try { j = JSON.parse(t); } catch { } if (j && j.NextDate) return { ok: true, next: String(j.NextDate) }; if (/^ok$/i.test(t)) return { ok: true }; throw new Error('נדרים: ' + t.slice(0, 160)); }
      if (/^ok$/i.test(t)) return { ok: true };
      throw new Error('נדרים: ' + (t.slice(0, 160) || 'אין תשובה'));
    },
    verify: async ({ cfg, transactionId }) => {
      if (!cfg.apiPassword || !transactionId) return { checked: false };
      const tid = String(transactionId).replace(/\D/g, ''); if (!tid) return { checked: false };
      const rows = await providers.nedarim.fetchHistory({ cfg, lastId: Math.max(0, +tid - 1), max: 5 });
      const rec = rows.find(x => String(x.TransactionId) === tid || String(x.KevaId) === tid);
      // per Nedarim's document: no Confirmation = a temporary transaction that was not charged; Amount 0 = cancelled
      const charged = !!rec && !!String(rec.Confirmation || '').trim() && +rec.Amount > 0;
      return { checked: true, found: charged, temporary: !!rec && !String(rec.Confirmation || '').trim(), amount: rec ? +rec.Amount : 0, currency: rec?.Currency, record: rec };
    }
  },

  // ---- Meshulam / Grow ----
  // Grow gives each payment method its own page (pageCode): one for cards (often cards + Bit), one for Bit, Apple Pay, Google Pay…
  meshulam: {
    label: 'משולם / Grow',
    fields: [{ k: 'pageCode', l: 'Page code' }, { k: 'userId', l: 'User ID (apiKey)' }, { k: 'bitPageCode', l: 'Page code לביט (לא חובה)', h: 'דף תשלום של Grow שנפתח ישר בביט. מקבלים מ-Grow אחרי שביט פתוח אצלכם. בלעדיו התורם בוחר ביט בדף התשלום הרגיל, אם הדף כולל ביט.' }, { k: 'applePageCode', l: 'Page code ל-Apple Pay (לא חובה)' }, { k: 'googlePageCode', l: 'Page code ל-Google Pay (לא חובה)' }, { k: 'payboxPageCode', l: 'Page code לפייבוקס (לא חובה)' }, { k: 'recurringPageCode', l: 'Page code להוראת קבע (לא חובה)', h: 'דף תשלום ייעודי להוראות קבע, שמקבלים מ-Grow אחרי שהם מאשרים את שירות הוראות הקבע. בלעדיו התרומות בקמפיין הן חד-פעמיות או בתשלומים בלבד.' }, { k: 'sandbox', l: 'Sandbox? (true/false)' }],
    start: async ({ base, donation, campaign, cfg, method }) => {
      const host = String(cfg.sandbox) === 'true' ? 'sandbox.meshulam.co.il' : 'secure.meshulam.co.il';
      // Grow (Light API): chargeType 1 is a regular charge and `sum` is the total; chargeType 2 is a *suspended* charge (J5),
      // never a standing order. A standing order runs on its own page code (Grow's recurring service), where `sum` is
      // the monthly charge and `paymentNum` the number of months. maxPaymentNum is only for letting the donor choose
      // instalments, and must be at least 2.
      const monthly = !!donation.monthly, n = Math.max(1, +donation.installments || 1);
      const rec = String(cfg.recurringPageCode || '').trim();
      if (monthly && !rec) throw new Error('הוראת קבע ב-Grow דורשת דף תשלום ייעודי להוראות קבע');
      if (donation.currency && donation.currency !== 'ILS') throw new Error('Grow גובה בשקלים בלבד');
      // Grow asks for an Israeli mobile on every payment: a number from abroad is refused here, with what to do
      const ilPh = String(donation.phone || '').replace(/[^\d+]/g, '').replace(/^\+972/, '0');
      if (!/^05\d{8}$/.test(ilPh)) throw new Error('בתשלום דרך Grow צריך מספר נייד ישראלי (05…). לתורם מחו"ל – אפשר לתרום באמצעי תשלום אחר, אם הקמפיין מציע');
      const sum = monthly && n > 1 ? Math.round(donation.amount / n * 100) / 100 : donation.amount;
      const body = form({
        pageCode: monthly ? rec : (String(cfg[GROW_PAGE[method]] || '').trim() || cfg.pageCode), userId: cfg.userId, sum, description: campaign.title.slice(0, 60),
        'pageField[fullName]': donation.name, 'pageField[phone]': ilPh, 'pageField[email]': donation.email,
        successUrl: `${base}/pay/return/${donation.token}`, cancelUrl: `${base}/c/${campaign.slug}?cancel=1`, notifyUrl: `${base}/pay/meshulam/webhook`,
        cField1: donation.id, cField2: donation.token, chargeType: 1,
        paymentNum: monthly || n > 1 ? n : undefined, maxPaymentNum: !monthly && n > 1 ? n : undefined
      });
      const r = await request(`https://${host}/api/light/server/1.0/createPaymentProcess`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }, body });
      let j; try { j = JSON.parse(r.body); } catch { throw new Error('Meshulam: bad response'); }
      if (j.status !== 1 || !j.data?.url) throw new Error('Meshulam: ' + (j.err?.message || 'createPaymentProcess failed'));
      return { mode: 'redirect', url: j.data.url, ref: j.data.processId };
    },
    callback: (body) => ({ donationId: +(body.cField1 || body.data?.cField1 || 0), token: body.cField2 || body.data?.cField2, paid: String(body.status ?? body.data?.status ?? '1') === '1' && !body.err, ref: body.transactionId || body.data?.transactionId || body.asmachta || '', meta: body })
  },

  // ---- SUMIT (סאמיט) – hosted payment page ----
  sumit: {
    label: 'SUMIT (סאמיט)',
    fields: [{ k: 'companyId', l: 'מספר חברה (CompanyID) – ב-SUMIT: הגדרות ← API', required: true }, { k: 'apiKey', l: 'מפתח API פרטי (APIKey) – אותו מסך', secret: true, required: true }, { k: 'docType', l: 'סוג מסמך ש-SUMIT תפיק (לא חובה): donation = קבלה על תרומה · receipt = קבלה · invoice = חשבונית מס קבלה' }],
    start: async ({ base, donation, campaign, cfg }) => {
      const sumit = require('./sumit');
      const per = donation.monthly && donation.installments > 1 ? Math.round(donation.amount / donation.installments * 100) / 100 : donation.amount;
      const docType = { receipt: sumit.DOC.receipt, invoice: sumit.DOC.invoiceReceipt }[String(cfg.docType || '').trim()] ?? sumit.DOC.donationReceipt;
      const r = await sumit.beginRedirect(cfg, {
        name: donation.name, phone: donation.phone, email: donation.email, amount: per, currency: donation.currency, docType,
        itemName: `תרומה – ${campaign.title}`.slice(0, 120), description: donation.dedication || null,
        ref: 'gx-d-' + donation.id, returnUrl: `${base}/pay/sumit/return/${donation.token}`, cancelUrl: `${base}/c/${campaign.slug}?cancel=1`,
        maxPayments: donation.monthly ? 1 : (donation.installments || 1), saveCard: !!donation.monthly, lang: campaign.lang
      });
      return { mode: 'redirect', url: r.url };
    }
  },

  // ---- PayPal (Orders API v2) ----
  paypal: {
    label: 'PayPal',
    fields: [{ k: 'clientId', l: 'Client ID' }, { k: 'secret', l: 'Secret' }, { k: 'sandbox', l: 'Sandbox? (true/false)' }],
    // one gift: the PayPal button (Orders API). A monthly gift: a PayPal subscription the donor approves at PayPal (lib/paypal.js)
    start: async (ctx) => { const { donation, cfg } = ctx;
      if (donation.monthly && donation.installments > 1) return require('./paypal').subscribe({ ...ctx, per: Math.round(donation.amount / donation.installments * 100) / 100, months: donation.installments });
      return { mode: 'paypal', clientId: cfg.clientId, currency: donation.currency, amount: donation.amount, sandbox: String(cfg.sandbox) === 'true' }; },
    verify: (o) => require('./paypal').verify(o),
    capture: async ({ cfg, orderId }) => {
      const host = String(cfg.sandbox) === 'true' ? 'api-m.sandbox.paypal.com' : 'api-m.paypal.com';
      const auth = Buffer.from(cfg.clientId + ':' + cfg.secret).toString('base64');
      const t = await request(`https://${host}/v1/oauth2/token`, { method: 'POST', headers: { Authorization: 'Basic ' + auth, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': 29 }, body: 'grant_type=client_credentials' });
      const token = JSON.parse(t.body).access_token; if (!token) throw new Error('PayPal auth failed');
      const c = await request(`https://${host}/v2/checkout/orders/${orderId}/capture`, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Content-Length': 0 } });
      const j = JSON.parse(c.body);
      const cap = j.purchase_units?.[0]?.payments?.captures?.[0];
      return { paid: j.status === 'COMPLETED', amount: +(cap?.amount?.value || 0), currency: cap?.amount?.currency_code, ref: cap?.id || orderId, meta: j };
    }
  },


  // ---- Cardcom, PayPlus, Hyp, Pelecard, iCredit, PayMe, Z-Credit, Morning, Tranzila, Kesher: see lib/gateways.js ----
  ...Object.fromEntries(Object.entries(require('./gateways').G).map(([k, g]) => [k, { ...g, start: ctx => g.start({ ...ctx, urls: { ret: `${ctx.base}/pay/g/${k}/return/${ctx.donation.token}`, cancel: `${ctx.base}/c/${ctx.campaign.slug}?cancel=1`, notify: `${ctx.base}/pay/g/${k}/notify/${ctx.donation.token}` } }) }])),

  // ---- Generic hosted page (any other processor, manual confirmation) ----
  link: {
    label: 'דף תשלום חיצוני (כל ספק אחר – אישור ידני)',
    fields: [{ k: 'url', l: 'כתובת דף התשלום. אפשר להשתמש ב-{amount} {name} {phone} {email} {id}' }],
    start: async ({ donation, cfg }) => {
      const url = String(cfg.url || '').replace(/\{(amount|name|phone|email|id)\}/g, (_, k) => encodeURIComponent(k === 'id' ? donation.id : donation[k] || ''));
      return { mode: 'redirect', url, manual: true };
    }
  }
};
// Wallets each processor can offer on its hosted page (the NGO enables them at the processor)
// Bit through Nedarim's own Bit API (startBit). Nedarim has no PayBox.
providers.nedarim.wallets = ['bit', 'applepay', 'googlepay', 'transfer']; providers.nedarim.direct = ['bit', 'applepay', 'googlepay', 'transfer'];
providers.meshulam.wallets = ['bit', 'paybox', 'applepay', 'googlepay'];
// a method opens straight in it when the nonprofit pasted Grow's page code for it
providers.meshulam.directFor = (k, cfg) => !!String((cfg || {})[GROW_PAGE[k]] || '').trim();
providers.link.wallets = ['bit', 'paybox', 'applepay', 'googlepay'];
providers.paypal.wallets = []; providers.paypal.currencies = require('./currency').PAYPAL; // PayPal takes the ISO code as it is, from its own list
// What each processor cannot do, so a donor is never offered it and the server refuses it:
// PayPal takes no instalments (a monthly gift is a subscription); the external page gets one {amount} and nothing else;
// Grow does standing orders only on a dedicated recurring page code, and charges shekels only.
providers.paypal.noInstallments = true; providers.paypal.noMonthly = false; providers.paypal.monthlyOk = cfg => !!String(cfg.clientId || '').trim() && !!String(cfg.secret || '').trim(); // monthly: PayPal subscriptions
providers.link.noMonthly = true; providers.link.noInstallments = true;
providers.meshulam.monthlyOk = cfg => !!String(cfg.recurringPageCode || '').trim(); providers.meshulam.ilsOnly = true; providers.meshulam.phoneIL = true; // Grow asks for an Israeli mobile on every payment
providers.sumit.wallets = ['bit', 'applepay', 'googlepay'];
module.exports = providers;
