// Israeli card processors that work with a hosted payment page.
// Every adapter has:
//   start({base, donation, campaign, cfg})  -> {mode:'redirect', url, ref}   (ref = the processor's session id, stored on the donation)
//   verify({cfg, donation, input})          -> {state:'paid'|'failed'|'pending', amount, ref, verified, note, meta}
//                                              input = query/body we received on the return/notify call ({} when polling)
//   ping(cfg)                                -> {ok, msg}   (credentials check from the "בדיקה עכשיו" button)
// Rule: a donation is counted only when the processor's own server confirms it (verified:true),
// or – for processors without a lookup API – it is counted as "לא אומת" and flagged for the owner.
const https = require('https');
const { URL } = require('url');

function req(url, { method = 'POST', headers = {}, body, form, timeout = 20000 } = {}) {
  if (process.env.GW_TEST) { const o = new URL(url); url = process.env.GW_TEST + '/' + o.hostname + o.pathname + o.search; } // local mock, tests only
  const u = new URL(url); let data = null;
  if (form) { data = new URLSearchParams(form).toString(); headers['Content-Type'] = 'application/x-www-form-urlencoded'; }
  else if (body !== undefined) { data = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  if (data) headers['Content-Length'] = Buffer.byteLength(data);
  return new Promise((resolve, reject) => {
    const q = (u.protocol === 'http:' ? require('http') : https).request({ hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443), path: u.pathname + u.search, method, headers }, r => {
      let s = ''; r.on('data', c => s += c); r.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { } resolve({ status: r.statusCode, text: s, json: j }); });
    });
    q.on('error', reject); q.setTimeout(timeout, () => q.destroy(new Error('הספק לא ענה בזמן'))); if (data) q.write(data); q.end();
  });
}
const perCharge = d => (d.monthly && d.installments > 1 ? Math.round(d.amount / d.installments * 100) / 100 : d.amount);
const near = (a, b) => Math.abs((+a || 0) - (+b || 0)) <= 1;
const S = v => String(v ?? '').trim();
const desc = (c) => `תרומה – ${c.title}`.slice(0, 100);

const G = {};

// ---------------- Cardcom (API v11, LowProfile) ----------------
// the payment methods the nonprofit added for this account
const W = cfg => (cfg && typeof cfg.wallets === 'object' && cfg.wallets) || {};
G.cardcom = {
  label: 'קארדקום (Cardcom)',
  fields: [{ k: 'terminal', l: 'מספר מסוף (TerminalNumber)', required: true }, { k: 'apiName', l: 'שם משתמש API (ApiName)', required: true }],
  async start({ base, donation: d, campaign: c, cfg, urls, method }) {
    const r = await req('https://secure.cardcom.solutions/api/v11/LowProfile/Create', { body: {
      TerminalNumber: +S(cfg.terminal), ApiName: S(cfg.apiName), Operation: 'ChargeOnly', ReturnValue: 'gx-d-' + d.id, Amount: perCharge(d),
      SuccessRedirectUrl: urls.ret, FailedRedirectUrl: urls.cancel, WebHookUrl: urls.notify, ISOCoinId: d.currency === 'USD' ? 2 : 1, Language: c.lang === 'en' ? 'en' : 'he', ProductName: desc(c),
      UIDefinition: { CardOwnerNameValue: d.name || '', CardOwnerEmailValue: d.email || '', CardOwnerPhoneValue: d.phone || '', MinNumOfPayments: 1, MaxNumOfPayments: d.monthly ? 1 : (d.installments || 1) }
    } });
    const j = r.json || {}; if (j.ResponseCode !== 0 || !j.Url) throw new Error('Cardcom: ' + (j.Description || 'יצירת דף תשלום נכשלה'));
    // Cardcom answers with a link straight to Bit and to PayPal for the same page (UrlToBit / UrlToPayPal)
    const url = (method === 'bit' && j.UrlToBit) || (method === 'paypal' && j.UrlToPayPal) || j.Url;
    return { mode: 'redirect', url, ref: j.LowProfileId };
  },
  async verify({ cfg, donation: d, input }) {
    const lp = S(input.lowprofilecode || input.LowProfileId || input.LowProfileCode || d.ref); if (!lp) return { state: 'pending' };
    const r = await req('https://secure.cardcom.solutions/api/v11/LowProfile/GetLpResult', { body: { TerminalNumber: +S(cfg.terminal), ApiName: S(cfg.apiName), LowProfileId: lp } });
    const j = r.json || {}; const t = j.TranzactionInfo || {};
    if (j.ReturnValue && j.ReturnValue !== 'gx-d-' + d.id) return { state: 'pending', note: 'Cardcom: מזהה לא תואם' };
    if (j.ResponseCode !== 0 || !j.TranzactionInfo) return { state: j.ResponseCode === 0 ? 'pending' : 'failed', note: 'Cardcom: ' + (j.Description || 'לא שולם') };
    if (t.ResponseCode !== undefined && +t.ResponseCode !== 0) return { state: 'failed', note: 'Cardcom: העסקה נדחתה' };
    return { state: 'paid', amount: t.Amount, ref: S(t.TranzactionId || lp), verified: true, meta: { lp, approval: t.ApprovalNumber } };
  },
  async ping(cfg) { const r = await req('https://secure.cardcom.solutions/api/v11/LowProfile/Create', { body: { TerminalNumber: +S(cfg.terminal), ApiName: S(cfg.apiName), Operation: 'ChargeOnly', Amount: 1, ReturnValue: 'gx-test', SuccessRedirectUrl: 'https://giveil.com/', FailedRedirectUrl: 'https://giveil.com/', ProductName: 'בדיקת חיבור' } }); const j = r.json || {}; return j.ResponseCode === 0 ? { ok: true, msg: 'Cardcom יצר דף תשלום לבדיקה – המסוף ושם המשתמש נכונים.' } : { ok: false, msg: 'Cardcom: ' + (j.Description || 'הפרטים לא אושרו') }; }
};

// ---------------- PayPlus ----------------
const ppBase = cfg => (String(cfg.sandbox) === 'true' ? 'https://restapidev.payplus.co.il/api/v1.0' : 'https://restapi.payplus.co.il/api/v1.0');
const ppHead = cfg => ({ 'api-key': S(cfg.apiKey), 'secret-key': S(cfg.secretKey), Authorization: JSON.stringify({ api_key: S(cfg.apiKey), secret_key: S(cfg.secretKey) }) });
// PayPlus generateLink: charge_default = the tab the page opens on
const PP_TAB = { bit: 'bit', applepay: 'apple-pay', googlepay: 'google-pay', paypal: 'paypal' };
G.payplus = {
  label: 'PayPlus (פיי פלוס)',
  fields: [{ k: 'apiKey', l: 'API Key', required: true }, { k: 'secretKey', l: 'Secret Key', secret: true, required: true }, { k: 'pageUid', l: 'Payment Page UID (מזהה דף תשלום)', required: true }, { k: 'sandbox', l: 'סביבת בדיקות? (true/false)' }],
  async start({ donation: d, campaign: c, cfg, urls, method }) {
    const r = await req(ppBase(cfg) + '/PaymentPages/generateLink', { headers: ppHead(cfg), body: {
      payment_page_uid: S(cfg.pageUid), charge_method: 1, amount: perCharge(d), charge_default: PP_TAB[method] || undefined, currency_code: d.currency === 'USD' ? 'USD' : 'ILS', language_code: c.lang === 'en' ? 'en' : 'he',
      refURL_success: urls.ret, refURL_failure: urls.cancel, refURL_callback: urls.notify, send_failure_callback: false, more_info: 'gx-d-' + d.id,
      payments: d.monthly ? 1 : (d.installments || 1), max_payments: d.monthly ? 1 : (d.installments || 1),
      customer: { customer_name: d.name || 'תורם', email: d.email || undefined, phone: d.phone || undefined }, items: [{ name: desc(c), quantity: 1, price: perCharge(d) }]
    } });
    const j = r.json || {}; const link = j.data?.payment_page_link; if (!link) throw new Error('PayPlus: ' + (j.results?.description || j.message || 'יצירת דף תשלום נכשלה'));
    return { mode: 'redirect', url: link, ref: j.data.page_request_uid };
  },
  async verify({ cfg, donation: d, input }) {
    const uid = S(input.page_request_uid || d.ref); if (!uid) return { state: 'pending' };
    const r = await req(ppBase(cfg) + '/PaymentPages/ipn', { headers: ppHead(cfg), body: { payment_request_uid: uid, related_transaction: true } });
    const x = r.json?.data || {}; const st = S(x.status_code || x.status);
    if (x.more_info && x.more_info !== 'gx-d-' + d.id) return { state: 'pending', note: 'PayPlus: מזהה לא תואם' };
    if (st === '000') return { state: 'paid', amount: x.amount, ref: S(x.transaction_uid || x.number || uid), verified: true, meta: { uid, approval: x.approval_num } };
    return { state: st && st !== '000' && r.json?.results?.status === 'success' ? 'failed' : 'pending', note: st ? 'PayPlus: סטטוס ' + st : '' };
  },
  async ping(cfg) { const r = await req(ppBase(cfg) + '/PaymentPages/generateLink', { headers: ppHead(cfg), body: { payment_page_uid: S(cfg.pageUid), charge_method: 1, amount: 1, currency_code: 'ILS', more_info: 'gx-test', customer: { customer_name: 'בדיקה' } } }); return r.json?.data?.payment_page_link ? { ok: true, msg: 'PayPlus יצר דף תשלום לבדיקה – המפתחות ודף התשלום נכונים.' } : { ok: false, msg: 'PayPlus: ' + (r.json?.results?.description || 'הפרטים לא אושרו') }; }
};

// ---------------- Hyp (יעד שריג) ----------------
G.hyp = {
  label: 'Hyp – יעד שריג',
  fields: [{ k: 'masof', l: 'מספר מסוף (Masof)', required: true }, { k: 'key', l: 'מפתח API (KEY)', secret: true, required: true }, { k: 'passp', l: 'סיסמת API (PassP)', secret: true, required: true }],
  async start({ donation: d, campaign: c, cfg, urls }) {
    const p = new URLSearchParams({ action: 'APISign', What: 'SIGN', Sign: 'True', Masof: S(cfg.masof), KEY: S(cfg.key), PassP: S(cfg.passp), UTF8: 'True', UTF8out: 'True',
      Amount: String(perCharge(d)), Order: 'gx-d-' + d.id, Info: desc(c), Coin: d.currency === 'USD' ? '2' : '1', Tash: String(d.monthly ? 1 : (d.installments || 1)), PageLang: c.lang === 'en' ? 'ENG' : 'HEB',
      ClientName: d.name || '', email: d.email || '', cell: d.phone || '', Fild1: String(d.id), tmp: '1' });
    const r = await req('https://pay.hyp.co.il/p/?' + p.toString(), { method: 'GET' });
    const t = S(r.text); if (!/signature=/.test(t)) throw new Error('Hyp: ' + (t.slice(0, 120) || 'החתימה נכשלה'));
    return { mode: 'redirect', url: 'https://pay.hyp.co.il/p/?' + t };
  },
  async verify({ cfg, donation: d, input, rawQuery }) {
    if (!input.Id || input.CCode === undefined) return { state: 'pending' };
    if (S(input.CCode) !== '0') return { state: 'failed', note: 'Hyp: קוד ' + input.CCode };
    if (input.Order && input.Order !== 'gx-d-' + d.id) return { state: 'pending', note: 'Hyp: מזהה לא תואם' };
    const q = 'action=APISign&What=VERIFY&Masof=' + encodeURIComponent(S(cfg.masof)) + '&KEY=' + encodeURIComponent(S(cfg.key)) + '&PassP=' + encodeURIComponent(S(cfg.passp)) + '&' + rawQuery; // same params, same order
    const r = await req('https://pay.hyp.co.il/p/?' + q, { method: 'GET' });
    const ok = /(^|&)CCode=0(&|$)/.test(S(r.text));
    return ok ? { state: 'paid', amount: input.Amount, ref: S(input.Id), verified: true, meta: { acode: input.ACode } } : { state: 'pending', note: 'Hyp: האימות נכשל (' + S(r.text).slice(0, 40) + ')' };
  },
  async ping(cfg) { const p = new URLSearchParams({ action: 'APISign', What: 'SIGN', Sign: 'True', Masof: S(cfg.masof), KEY: S(cfg.key), PassP: S(cfg.passp), Amount: '1', Order: 'gx-test', Info: 'בדיקה', UTF8: 'True', UTF8out: 'True' }); const r = await req('https://pay.hyp.co.il/p/?' + p, { method: 'GET' }); return /signature=/.test(r.text) ? { ok: true, msg: 'Hyp חתם על בקשת בדיקה – הפרטים נכונים.' } : { ok: false, msg: 'Hyp: ' + S(r.text).slice(0, 120) }; }
};

// ---------------- Pelecard ----------------
const pcBase = 'https://gateway21.pelecard.biz/PaymentGW';
G.pelecard = {
  label: 'פלאקארד (Pelecard)',
  fields: [{ k: 'terminal', l: 'מספר מסוף', required: true }, { k: 'user', l: 'שם משתמש', required: true }, { k: 'password', l: 'סיסמה', secret: true, required: true }],
  async start({ donation: d, campaign: c, cfg, urls }) {
    const n = d.monthly ? 1 : (d.installments || 1);
    const r = await req(pcBase + '/init', { body: { terminal: S(cfg.terminal), user: S(cfg.user), password: S(cfg.password), GoodURL: urls.ret, ErrorURL: urls.cancel, CancelURL: urls.cancel, ServerSideGoodFeedbackURL: urls.notify,
      ActionType: 'J4', Currency: d.currency === 'USD' ? '2' : '1', Total: Math.round(perCharge(d) * 100), MaxPayments: String(n), MinPayments: '1', ParamX: 'gx-d-' + d.id, Language: c.lang === 'en' ? 'EN' : 'HE',
      FeedbackDataTransferMethod: 'GET', CustomerIdField: 'optional', EmailField: d.email || 'optional', TelField: d.phone || 'optional', FreeTotal: false } });
    const j = r.json || {}; if (!j.URL || (j.Error && +j.Error.ErrCode !== 0)) throw new Error('Pelecard: ' + (j.Error?.ErrMsg || 'יצירת דף תשלום נכשלה'));
    return { mode: 'redirect', url: j.URL, ref: j.ConfirmationKey || '' };
  },
  async verify({ cfg, donation: d, input }) {
    const tid = S(input.PelecardTransactionId); if (!tid) return { state: 'pending' };
    if (input.PelecardStatusCode && S(input.PelecardStatusCode) !== '000') return { state: 'failed', note: 'Pelecard: קוד ' + input.PelecardStatusCode };
    const r = await req(pcBase + '/GetTransaction', { body: { terminal: S(cfg.terminal), user: S(cfg.user), password: S(cfg.password), TransactionId: tid } });
    const j = r.json || {}; const x = j.ResultData || {};
    if (S(j.StatusCode) !== '000') return { state: 'pending', note: 'Pelecard: ' + S(j.ErrorMessage || j.StatusCode) };
    if (x.ParamX && x.ParamX !== 'gx-d-' + d.id) return { state: 'pending', note: 'Pelecard: מזהה לא תואם' };
    return { state: 'paid', amount: x.DebitTotal ? +x.DebitTotal / 100 : undefined, ref: tid, verified: true, meta: { approval: x.DebitApproveNumber } };
  },
  async ping(cfg) { const r = await req(pcBase + '/init', { body: { terminal: S(cfg.terminal), user: S(cfg.user), password: S(cfg.password), GoodURL: 'https://giveil.com/', ErrorURL: 'https://giveil.com/', ActionType: 'J4', Currency: '1', Total: 100 } }); return r.json?.URL ? { ok: true, msg: 'Pelecard יצר דף תשלום לבדיקה – הפרטים נכונים.' } : { ok: false, msg: 'Pelecard: ' + (r.json?.Error?.ErrMsg || 'הפרטים לא אושרו') }; }
};

// ---------------- iCredit (ריווחית) ----------------
const icBase = cfg => (String(cfg.sandbox) === 'true' ? 'https://testicredit.rivhit.co.il' : 'https://icredit.rivhit.co.il') + '/API/PaymentPageRequest.svc';
G.icredit = {
  label: 'iCredit (ריווחית)',
  fields: [{ k: 'token', l: 'GroupPrivateToken (טוקן דף התשלום)', secret: true, required: true }, { k: 'sandbox', l: 'סביבת בדיקות? (true/false)' }],
  async start({ donation: d, campaign: c, cfg, urls }) {
    const r = await req(icBase(cfg) + '/GetUrl', { body: { GroupPrivateToken: S(cfg.token), Items: [{ UnitPrice: perCharge(d), Quantity: 1, Description: desc(c) }], RedirectURL: urls.ret, FailRedirectURL: urls.cancel, IPNURL: urls.notify, IPNMethod: 1, ...(W(cfg).paypal ? { DisplayPayPalButton: true } : {}),
      Custom1: 'gx-d-' + d.id, EmailAddress: d.email || undefined, CustomerFirstName: d.name || undefined, PhoneNumber: d.phone || undefined, MaxPayments: d.monthly ? 1 : (d.installments || 1), Currency: d.currency === 'USD' ? 2 : 1, HideItemList: true } });
    const j = r.json || {}; if (!j.URL || +j.Status !== 0) throw new Error('iCredit: ' + (j.DebugMessage || 'יצירת דף תשלום נכשלה'));
    return { mode: 'redirect', url: j.URL, ref: j.PrivateSaleToken || '' };
  },
  async verify({ cfg, donation: d, input }) {
    const sale = S(input.SaleId); if (!sale) return { state: 'pending' };
    if (input.Custom1 && input.Custom1 !== 'gx-d-' + d.id) return { state: 'pending', note: 'iCredit: מזהה לא תואם' };
    const r = await req(icBase(cfg) + '/Verify', { body: { GroupPrivateToken: S(cfg.token), SaleId: sale, TotalAmount: perCharge(d) } });
    return S(r.json?.Status).toUpperCase() === 'VERIFIED' ? { state: 'paid', amount: perCharge(d), ref: sale, verified: true } : { state: 'pending', note: 'iCredit: ' + S(r.json?.Status || 'לא אומת') };
  },
  async ping(cfg) { const r = await req(icBase(cfg) + '/GetUrl', { body: { GroupPrivateToken: S(cfg.token), Items: [{ UnitPrice: 1, Quantity: 1, Description: 'בדיקה' }], RedirectURL: 'https://giveil.com/' } }); return r.json?.URL ? { ok: true, msg: 'iCredit יצר דף תשלום לבדיקה – הטוקן נכון.' } : { ok: false, msg: 'iCredit: ' + (r.json?.DebugMessage || 'הטוקן לא אושר') }; }
};

// ---------------- PayMe ----------------
const pmBase = cfg => (String(cfg.sandbox) === 'true' ? 'https://sandbox.payme.io/api' : 'https://live.payme.io/api');
G.payme = {
  label: 'PayMe',
  fields: [{ k: 'sellerId', l: 'Seller PayMe ID (MPL…)', secret: true, required: true }, { k: 'sandbox', l: 'סביבת בדיקות? (true/false)' }],
  async start({ donation: d, campaign: c, cfg, urls, method }) {
    const r = await req(pmBase(cfg) + '/generate-sale', { body: { seller_payme_id: S(cfg.sellerId), sale_price: Math.round(perCharge(d) * 100), currency: d.currency === 'USD' ? 'USD' : 'ILS', product_name: desc(c), transaction_id: 'gx-d-' + d.id, sale_payment_method: { bit: 'bit', applepay: 'apple-pay', googlepay: 'google-pay' }[method] || undefined,
      installments: String(d.monthly ? 1 : (d.installments || 1)), sale_callback_url: urls.notify, sale_return_url: urls.ret, sale_email: d.email || undefined, sale_name: d.name || undefined, sale_mobile: d.phone || undefined, language: c.lang === 'en' ? 'en' : 'he' } });
    const j = r.json || {}; if (+j.status_code !== 0 || !j.sale_url) throw new Error('PayMe: ' + (j.status_error_details || 'יצירת דף תשלום נכשלה'));
    return { mode: 'redirect', url: j.sale_url, ref: j.payme_sale_id };
  },
  async verify({ cfg, donation: d, input }) {
    const id = S(input.payme_sale_id || d.ref); if (!id) return { state: 'pending' };
    const r = await req(pmBase(cfg) + '/get-sales', { body: { seller_payme_id: S(cfg.sellerId), sale_payme_id: id } });
    const x = (r.json?.items || [])[0]; if (!x) return { state: 'pending' };
    if (x.transaction_id && x.transaction_id !== 'gx-d-' + d.id) return { state: 'pending', note: 'PayMe: מזהה לא תואם' };
    if (['completed', 'captured'].includes(S(x.sale_status))) return { state: 'paid', amount: +x.sale_price / 100, ref: id, verified: true };
    return { state: ['failed', 'declined', 'cancelled'].includes(S(x.sale_status)) ? 'failed' : 'pending', note: 'PayMe: ' + S(x.sale_status) };
  },
  async ping(cfg) { const r = await req(pmBase(cfg) + '/get-sales', { body: { seller_payme_id: S(cfg.sellerId), page_size: 1 } }); return r.json && +r.json.status_code === 0 ? { ok: true, msg: 'PayMe זיהה את המוכר – הפרטים נכונים.' } : { ok: false, msg: 'PayMe: ' + (r.json?.status_error_details || 'המזהה לא אושר') }; }
};

// ---------------- Z-Credit (WebCheckout) ----------------
const zcBase = 'https://pci.zcredit.co.il/webcheckout/api/WebCheckout';
G.zcredit = {
  label: 'Z-Credit',
  fields: [{ k: 'key', l: 'מפתח WebCheckout (Key)', secret: true, required: true }],
  async start({ donation: d, campaign: c, cfg, urls }) {
    const r = await req(zcBase + '/CreateSession', { body: { Key: S(cfg.key), Local: c.lang === 'en' ? 'En' : 'He', UniqueId: 'gx-d-' + d.id, SuccessUrl: urls.ret, CancelUrl: urls.cancel, CallbackUrl: urls.notify, PaymentType: 'regular', CreateInvoice: 'false', ShowCart: 'false',
      ...(W(cfg).applepay ? { ApplePayButtonEnabled: 'true' } : {}), ...(W(cfg).googlepay ? { GooglePayButtonEnabled: 'true' } : {}),
      Installments: { Type: 'regular', MinQuantity: '1', MaxQuantity: String(d.monthly ? 1 : (d.installments || 1)) }, Customer: { Email: d.email || '', Name: d.name || '', PhoneNumber: d.phone || '' },
      CartItems: [{ Amount: String(perCharge(d)), Currency: d.currency === 'USD' ? 'USD' : 'ILS', Name: desc(c), Quantity: 1, IsTaxFree: 'true' }] } });
    const j = r.json || {}; if (j.HasError || !j.Data?.SessionUrl) throw new Error('Z-Credit: ' + (j.ReturnMessage || 'יצירת דף תשלום נכשלה'));
    return { mode: 'redirect', url: j.Data.SessionUrl, ref: j.Data.SessionId };
  },
  async verify({ cfg, donation: d, input }) {
    const sid = S(input.SessionId || d.ref); if (!sid) return { state: 'pending' };
    const r = await req(zcBase + '/GetSessionStatus', { body: { Key: S(cfg.key), SessionId: sid } });
    const j = r.json || {}; const x = j.Data || {}; const det = (() => { try { return typeof x.TransactionsDetails === 'string' ? JSON.parse(x.TransactionsDetails) : x.TransactionsDetails; } catch { return null; } })();
    const t = Array.isArray(det) ? det[0] : det;
    if (x.UniqueID && x.UniqueID !== 'gx-d-' + d.id) return { state: 'pending', note: 'Z-Credit: מזהה לא תואם' };
    const ok = !j.HasError && (/success|approved|completed/i.test(S(x.Status || x.SessionStatus)) || (t && !t.HasError && t.ReferenceNumber));
    return ok ? { state: 'paid', amount: t?.Total ?? t?.Amount, ref: S(t?.ReferenceNumber || sid), verified: true } : { state: 'pending', note: 'Z-Credit: ' + S(x.Status || j.ReturnMessage || 'ממתין') };
  },
  async ping(cfg) { const r = await req(zcBase + '/CreateSession', { body: { Key: S(cfg.key), Local: 'He', UniqueId: 'gx-test', SuccessUrl: 'https://giveil.com/', CancelUrl: 'https://giveil.com/', PaymentType: 'regular', CartItems: [{ Amount: '1', Currency: 'ILS', Name: 'בדיקה', Quantity: 1 }] } }); return r.json?.Data?.SessionUrl ? { ok: true, msg: 'Z-Credit יצר דף תשלום לבדיקה – המפתח נכון.' } : { ok: false, msg: 'Z-Credit: ' + (r.json?.ReturnMessage || 'המפתח לא אושר') }; }
};

// ---------------- Morning / חשבונית ירוקה ----------------
const mrBase = cfg => (String(cfg.sandbox) === 'true' ? 'https://sandbox.d.greeninvoice.co.il/api/v1' : 'https://api.greeninvoice.co.il/api/v1');
async function mrToken(cfg) { const r = await req(mrBase(cfg) + '/account/token', { body: { id: S(cfg.apiId), secret: S(cfg.apiSecret) } }); if (!r.json?.token) throw new Error('Morning: ' + (r.json?.errorMessage || 'המפתחות לא אושרו')); return r.json.token; }
G.morning = {
  label: 'Morning (חשבונית ירוקה)',
  fields: [{ k: 'apiId', l: 'מזהה מפתח API (ID)', required: true }, { k: 'apiSecret', l: 'סוד מפתח API (Secret)', secret: true, required: true }, { k: 'pluginId', l: 'מזהה פלאגין סליקה (pluginId)', required: true }, { k: 'sandbox', l: 'סביבת בדיקות? (true/false)' }],
  async start({ donation: d, campaign: c, cfg, urls }) {
    const tok = await mrToken(cfg);
    const r = await req(mrBase(cfg) + '/payments/form', { headers: { Authorization: 'Bearer ' + tok }, body: {
      description: desc(c), type: 400, lang: c.lang === 'en' ? 'en' : 'he', currency: d.currency === 'USD' ? 'USD' : 'ILS', vatType: 1, amount: perCharge(d), maxPayments: d.monthly ? 1 : (d.installments || 1), pluginId: S(cfg.pluginId), group: 100,
      client: { name: d.name || 'תורם', emails: d.email ? [d.email] : [], phone: d.phone || undefined, add: false }, successUrl: urls.ret, failureUrl: urls.cancel, notifyUrl: urls.notify, custom: 'gx-d-' + d.id } });
    if (!r.json?.url) throw new Error('Morning: ' + (r.json?.errorMessage || 'יצירת דף תשלום נכשלה'));
    return { mode: 'redirect', url: r.json.url };
  },
  // Morning has no simple lookup by our id: the notify call is accepted only with our id + matching amount, and counted as "לא אומת" for the owner to confirm
  async verify({ donation: d, input }) {
    if (!input.custom && !input.payment) return { state: 'pending' };
    if (S(input.custom) && S(input.custom) !== 'gx-d-' + d.id) return { state: 'pending', note: 'Morning: מזהה לא תואם' };
    const amt = +(input.amount || input.payment?.[0]?.price || 0);
    return amt ? { state: 'paid', amount: amt, ref: S(input.id || input.transactionId || ''), verified: false, note: 'Morning: התקבל אישור – לא אומת מול השרת' } : { state: 'pending' };
  },
  async ping(cfg) { await mrToken(cfg); return { ok: true, msg: 'Morning אישרה את מפתחות ה-API.' }; }
};

// ---------------- Tranzila ----------------
G.tranzila = {
  label: 'טרנזילה (Tranzila)',
  fields: [{ k: 'terminal', l: 'שם מסוף (supplier)', required: true }, { k: 'pw', l: 'סיסמת TranzilaPW (לאימות סכום – מומלץ)', secret: true }],
  async start({ donation: d, campaign: c, cfg, urls }) {
    const term = S(cfg.terminal).replace(/[^\w-]/g, ''); const sum = perCharge(d);
    const p = new URLSearchParams({ sum: String(sum), currency: d.currency === 'USD' ? '2' : '1', cred_type: (d.installments > 1 && !d.monthly) ? '8' : '1', maxpay: String(d.monthly ? 1 : (d.installments || 1)), tranmode: 'A',
      lang: c.lang === 'en' ? 'us' : 'il', contact: d.name || '', email: d.email || '', phone: d.phone || '', pdesc: desc(c), gxid: 'gx-d-' + d.id,
      success_url_address: urls.ret, fail_url_address: urls.cancel, notify_url_address: urls.notify, nologo: '1' });
    if (W(cfg).bit) p.set('bit_pay', '1'); if (W(cfg).googlepay) p.set('google_pay', '1'); if (W(cfg).paypal) p.set('ppnewwin', '2');
    if (cfg.pw) { // handshake: Tranzila will refuse a payment page whose sum was changed in the browser
      const h = await req(`https://secure5.tranzila.com/cgi-bin/tranzila71dt.cgi`, { form: { supplier: term, sum: String(sum), TranzilaPW: S(cfg.pw), op: '1' } });
      const m = /thtk=([^&\s]+)/.exec(h.text || ''); if (m) p.set('thtk', m[1]);
    }
    return { mode: 'redirect', url: `https://direct.tranzila.com/${term}/iframenew.php?` + p.toString() };
  },
  async verify({ donation: d, input }) {
    if (!input.Response) return { state: 'pending' };
    if (S(input.Response) !== '000') return { state: 'failed', note: 'טרנזילה: קוד ' + input.Response };
    if (input.gxid && input.gxid !== 'gx-d-' + d.id) return { state: 'pending', note: 'טרנזילה: מזהה לא תואם' };
    return { state: 'paid', amount: input.sum, ref: S(input.index || input.ConfirmationCode), verified: false, note: 'טרנזילה: התקבל אישור – לא אומת מול השרת', meta: { confirmation: input.ConfirmationCode } };
  },
  async ping(cfg) { if (!cfg.pw) return { ok: true, msg: 'שם המסוף נשמר. בלי TranzilaPW אי אפשר לבדוק מראש – בצעו תרומת בדיקה.' }; const h = await req('https://secure5.tranzila.com/cgi-bin/tranzila71dt.cgi', { form: { supplier: S(cfg.terminal), sum: '1', TranzilaPW: S(cfg.pw), op: '1' } }); return /thtk=/.test(h.text || '') ? { ok: true, msg: 'טרנזילה אישרה את המסוף והסיסמה.' } : { ok: false, msg: 'טרנזילה: ' + S(h.text).slice(0, 100) }; }
};

// ---------------- Kesher (קשר) ----------------
// Hosted payment page + ConnectToKesher lookup. The donor goes to Kesher's page; Kesher returns him to
// `successurl` with the transaction number, and we then read that transaction back from Kesher's server
// (GetTranData) before the donation is counted. Donors who close the tab are picked up by the reconcile
// loop, which finds the transaction by the `gx-d-<id>` comment we send with every payment (GetTrans).
const KESHER_PAY = 'https://ultra.kesherhk.info/external/paymentPage/';
const KESHER_API = /^https:\/\//.test(process.env.KESHER_API_URL || '') ? process.env.KESHER_API_URL : 'https://kesherhk.info/ConnectToKesher/ConnectToKesher';
const kDay = n => { const d = new Date(Date.now() - n * 864e5); return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`; };
// Kesher's docs show the call two ways – a flat body, and the same fields wrapped in "Json" – so we try
// the flat one first and fall back, and we keep the raw answer when neither parses, to show it in the test.
const kJson = v => { if (typeof v === 'string') { try { return kJson(JSON.parse(v)); } catch { return null; } } if (v && typeof v.d === 'string') return kJson(v.d); return v && typeof v === 'object' ? v : null; };
async function kApi(cfg, func, extra = {}) {
  // Probed against their endpoint: a JSON body with the fields at the top level is what reaches the backend
  // (an unknown user answers {"status":"error","error":"SOAP Fault …"}); a form post is refused as "invalid json".
  // A valid call with nothing to return answers 200 with an empty body, so empty is "no rows", not a failure.
  const inner = { func, format: 'json', userName: S(cfg.userName), password: S(cfg.password), ...extra };
  // a dropped connection or a slow answer is retried once: a transient here would otherwise leave a real gift waiting
  let r, err;
  for (let i = 0; i < 2 && !r; i++) { try { r = await req(KESHER_API, { body: inner, timeout: 25000 }); } catch (e) { err = e; if (!i) await new Promise(s => setTimeout(s, 1200)); } }
  if (!r) { console.log('kesher api', JSON.stringify({ func, net: String(err && err.message).slice(0, 80) })); return { __raw: err && err.message, __status: 0, __empty: false }; }
  const j = kJson(r.json || r.text), txt = S(r.text);
  // shape of the answer only – row count and field names, never the rows themselves
  try { const rows = j ? kTrans(j) : []; console.log('kesher api', JSON.stringify({ func, http: r.status, len: txt.length, rows: rows.length, top: j && !Array.isArray(j) ? Object.keys(j).slice(0, 8) : (Array.isArray(j) ? 'array:' + j.length : null), fields: rows[0] ? Object.keys(rows[0]).slice(0, 40) : undefined, err: j && j.status === 'error' ? S(j.error).slice(0, 80) : undefined })); } catch { }
  if (j) return j;
  if (r.status >= 200 && r.status < 300 && !txt) return { __none: true };
  return { __raw: txt.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160), __status: r.status, __empty: !txt };
}
// Kesher wraps the rows differently per function; pull out anything that looks like a transaction.
function kTrans(j) {
  const out = [], seen = new Set();
  (function walk(v) {
    if (!v || typeof v !== 'object' || seen.has(v)) return; seen.add(v);
    if (Array.isArray(v)) return v.forEach(walk);
    if (v.Total !== undefined && (v.Id !== undefined || v.OKNum !== undefined || v.TranDate !== undefined || v.Status !== undefined)) out.push(v);
    for (const k of Object.keys(v)) walk(v[k]);
  })(j);
  return out;
}
const kErr = j => {
  if (!j) return 'אין תשובה'; if (j.__none) return '';
  if (j.status === 'error') return /SOAP Fault|404/.test(S(j.error)) ? 'שם המשתמש או הסיסמה אינם מוכרים לקשר (' + S(j.error).slice(0, 60) + ')' : S(j.error).slice(0, 120) || 'שגיאה';
  if (j.__raw !== undefined) return `השרת של קשר החזיר ${j.__status || 'שגיאת רשת'}${j.__raw ? ' · ' + j.__raw : ' בלי תוכן'}`;
  return S(j.Message) || (j.RequestResult && j.RequestResult.Status === false && S(j.RequestResult.Description)) || '';
};
const K_FAIL = /נכשל|בוטל|שגוי|שגויים|נדחה|חזר|לא עבר|לא יסלק|הוסרה/;
// a card payment Kesher approved waits for the nightly transmission: "ממתין לשליחה / לסליקה" is a paid gift
const K_WAIT = /ממתין לאישור המשלם|בבירור/;
const K_APPROVED = /הצלח|אושר|עבר|שולם|ממתין לשליחה|ממתין לסליקה|אישור חלקי/;
const K_OK = /הצלח|אושר|עבר|שולם/;
G.kesher = {
  label: 'קשר (Kesher)',
  fields: [
    { k: 'pageId', l: 'מספר דף התשלום', h: 'המספר שבסוף הקישור של דף התשלום בקשר. המדריך למטה מראה איפה', required: true },
    { k: 'userName', l: 'שם משתמש', h: 'בקשר: מפתחים ← API למפתחים ← "פרטי גישה מאובטחים לסליקה"', required: true },
    { k: 'password', l: 'סיסמה', h: 'מאותו מסך. בלעדיה אי אפשר לאמת תרומות מול קשר', secret: true, required: true },
    { k: 'moked', l: 'מוקד', h: 'לא חובה — לדוחות של קשר' },
    { k: 'group', l: 'קבוצה', h: 'לא חובה — לדוחות של קשר' },
  ],
  async start({ donation: d, campaign: c, cfg, urls, method }) {
    const id = S(cfg.pageId).replace(/[^\w-]/g, ''); if (!id) throw new Error('קשר: חסר מזהה דף תשלום');
    const nm = S(d.name).split(/\s+/);
    const credittype = d.monthly ? 3 : (d.installments > 1 ? 2 : (method === 'bit' ? 6 : 1));
    const q = {
      total: perCharge(d), currency: d.currency === 'USD' ? 2 : 1, credittype,
      numpayment: d.monthly || d.installments > 1 ? d.installments : '',
      firstname: nm[0] || '', lastname: nm.slice(1).join(' '), name: S(d.name),
      tel: S(d.phone).replace(/\D/g, ''), mail: S(d.email), // the id number is deliberately not put in the address bar – the donor types it on Kesher's own page when the receipt needs it
      comment: 'gx-d-' + d.id, adddata: 'gx-d-' + d.id, addactiondata: 'gx-d-' + d.id,
      receiptfor: desc(c).slice(0, 45), receiptname: S(d.name),
      successurl: urls.ret + '?gxok=1', failedurl: urls.ret + '?gxfail=1', // our own marker, so the outcome never depends on which parameter names Kesher appends
      lang: c.lang === 'en' ? 'English' : 'Hebrew',
      moked: S(cfg.moked), group: S(cfg.group),
    };
    const qs = Object.entries(q).filter(([, v]) => v !== '' && v != null).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    return { mode: 'redirect', url: `${KESHER_PAY}${id}?${qs}` };
  },
  async verify({ cfg, donation: d, input }) {
    const tag = 'gx-d-' + d.id, per = perCharge(d);
    // a return address that already has "?gxok=1" may get Kesher's own parameters glued on with a second "?":
    // unfold "gxok=1?transactionNumber=5&total=…" back into separate parameters
    input = { ...input };
    for (const k of ['gxok', 'gxfail']) { const v = S(input[k]); const i = v.indexOf('?'); if (i > 0) { input[k] = v.slice(0, i); try { for (const [a, b] of new URLSearchParams(v.slice(i + 1))) if (input[a] === undefined && !/^gx(hook|strict)$/i.test(a)) input[a] = b; } catch { } } } // our own markers never come from a URL
    const pick = re => { const k = Object.keys(input).find(x => re.test(x)); return k ? S(input[k]) : ''; };
    // Kesher's API answers in agorot and its webhook in shekels, and a payment in instalments may be
    // reported as one instalment. A reading that matches what the donor asked to give is that sum; when
    // none matches, the amount is converted to shekels and returned as it is - a real difference between
    // what we recorded and what was charged has to reach the nonprofit as a number, not as a guess.
    const inst = Math.max(1, +d.installments || 1);
    const fit = (n, k) => near(n, per) || (inst > 1 && (near(n * inst, per) || near(n / inst, per))) ? per : k;
    const amtApi = v => { const n = +S(v); if (!n) return undefined; const g = Math.round(n) / 100;
      return fit(g, fit(n, Math.round(g * 100) / 100)); };            // agorot, unless the raw number is the sum
    const amtHook = v => { const n = +S(v); if (!n) return undefined; return fit(n, Math.round(n * 100) / 100); };
    const amt = amtApi;
    const eTxt = pick(/^errorText$/i), eCode = pick(/^errorCode$/i);
    if (S(input.gxfail) || eCode || eTxt) return { state: 'failed', note: 'קשר: ' + (eTxt || (eCode ? 'קוד ' + eCode : 'התשלום לא הושלם')) };
    const tn = pick(/^transaction(Number|Num)$|^numTransaction$/i) || S(d.ref);
    // Kesher sent the donor back to our success address: the money was charged, so the donation is counted even
    // when the lookup below cannot confirm it – flagged "לא אומת" rather than left pending and lost.
    // gxstrict: the call did not come from the donor's own return address (the company webhook is a public
    // address anyone can post to), so nothing is counted unless Kesher's own server confirms the transaction.
    const came = !!(tn || S(input.gxok)), strict = !!S(input.gxstrict);
    // On the donor's own return the reported amount is advisory: a sum we cannot reconcile is written into the
    // note for the nonprofit to check against Kesher's report, but the gift Kesher approved is still counted.
    // gxhook: Kesher's own server calling the account's private webhook address. Its status decides.
    const hook = !!S(input.gxhook);
    const onRedirect = (why) => {
      if (hook) {
        const hc = S(input.hcode), hs = S(input.hstatus);
        if (/credit|זיכוי/i.test(S(input.htype))) return { state: 'pending', note: 'קשר: הודעה על זיכוי – לא נספר' };
        if (/^(2|5|6|7|9|14|15|16|23)$/.test(hc) || K_FAIL.test(hs)) return { state: 'failed', ref: tn, note: 'קשר: ' + (hs || 'העסקה לא עברה') };
        if (/^(10|21)$/.test(hc) || K_WAIT.test(hs)) return { state: 'pending', ref: tn, note: 'קשר: ' + (hs || 'בבירור') + ' – ייספר כשקשר תאשר' };
        if (!/^(1|4|8|11|22)$/.test(hc) && !K_APPROVED.test(hs)) return { state: 'pending', note: 'קשר: ' + (hs || 'ממתין לאישור') };
        const a = amtHook(input.total), odd = a !== undefined && !near(a, per);
        return { state: 'paid', amount: a, ref: tn, verified: false, note: (odd ? `⚠ קשר חייבה ${a} ולא ${per} שנרשם כאן – הסכום תוקן לפי קשר. ` : '') + 'אושר לפי הודעת השרת של קשר (Webhook).', meta: { hook: 1, reported: S(input.total), ...(/^(1|8)$/.test(hc) || /ממתין לשליחה|ממתין לסליקה/.test(hs) ? { kwait: 1 } : {}) } };
      }
      if (!came || strict) return { state: 'pending', note: why };
      const rep = pick(/^total$/i), a = amt(rep), odd = a !== undefined && !near(a, per);
      return { state: 'paid', amount: odd ? undefined : a, ref: tn, verified: false, note: odd ? `⚠ קשר דיווחה סכום ${rep} מול ${per} שנרשם כאן – התרומה נספרה, בדקו את הסכום בדוח של קשר. ${why}` : why, meta: { approval: pick(/^ref$/i), receipt: pick(/^receiptLink$/i), doc: pick(/^docNumber$/i), reported: rep } }; };
    if (!S(cfg.userName) || !S(cfg.password)) return onRedirect('נספר לפי ההחזרה מדף התשלום בלבד – בלי שם משתמש וסיסמת API אין אימות מול השרת של קשר');
    let t = null, lookup = '';
    if (tn) { const j = await kApi(cfg, 'GetTranData', { transactionNum: tn }); t = kTrans(j)[0] || null; if (!t) lookup = kErr(j) || 'לא נמצאה עסקה במספר שהוחזר'; }
    if (!t) { // the donor closed the tab, or we are reconciling: find our own comment in the last few days
      const j = await kApi(cfg, 'GetTrans', { fromDate: kDay(3), toDate: kDay(-1) });
      const rows = kTrans(j); t = rows.find(x => [x.Comment, x.Comment1, x.Comment2, x.Comment3, x.Comment4, x.Details, x.Uniq, x.ClientReference].some(v => S(v) === tag)) || null;
      if (!t && !rows.length) lookup = lookup || kErr(j) || 'דוח העסקאות של קשר חזר ריק';
    }
    // Not found on Kesher's server. The return address and even the webhook can be typed by hand, so with API details
    // nothing is counted until Kesher's own server shows the transaction; the recheck loop keeps looking for two days.
    if (!t) {
      if (hook) { const h = onRedirect(''); if (h.state !== 'paid') return h; }
      return { state: 'pending', ref: tn || undefined, note: came || hook
        ? `קשר החזירה את התורם כמי ששילם, אבל העסקה עוד לא מופיעה בשרת של קשר (${lookup || 'לא נמצאה'}) – לא נספרה. נבדוק שוב אוטומטית כל 15 דקות.`
        : `עוד לא נמצאה עסקה תואמת אצל קשר (${lookup || 'לא נמצאה'}) – התרומה ממתינה ותיבדק שוב אוטומטית.` };
    }
    const tags = [t.Comment, t.Comment1, t.Comment2, t.Comment3, t.Comment4, t.Details, t.Uniq, t.ClientReference].map(S).filter(Boolean);
    if (tags.some(v => /^gx-d-\d+$/.test(v)) && !tags.includes(tag)) return { state: 'pending', note: '⚠ מספר העסקה שהוחזר שייך לתרומה אחרת במערכת – לא נספר.' };
    if (!tags.includes(tag) && amt(t.Total) !== undefined && !near(amt(t.Total), per)) return { state: 'pending', note: `⚠ העסקה שהוחזרה (${S(t.Total)}) לא תואמת את התרומה (${per}) ואינה נושאת את הסימון שלנו – לא נספרה. בדקו בקשר.` };
    const st = S(t.Status) + ' ' + S(t.KesherStatus && (t.KesherStatus.Code ?? t.KesherStatus));
    const ref = S(tn || t.NumTransaction || t.Id || t.OKNum), meta = { approval: S(t.OKNum), doc: S(t.DocNumber), receipt: S(t.OriginalDoc) || pick(/^receiptLink$/i) };
    if (K_FAIL.test(st) || /\b(2|5|6|7|9|14|15|16|23)\b/.test(S(t.KesherStatus && (t.KesherStatus.Code ?? t.KesherStatus)))) return { state: 'failed', ref, note: 'קשר: ' + (S(t.Status) || 'העסקה לא עברה') };
    const kc = S(t.KesherStatus && (t.KesherStatus.Code ?? t.KesherStatus)), back = came && !strict; // back: Kesher itself sent the donor to our success address
    if (K_WAIT.test(st) || /^(10|21)$/.test(kc)) return { state: 'pending', ref, note: 'קשר: ' + (S(t.Status) || 'בבירור') + ' – ייספר כשקשר תאשר' };
    // approved but not yet transmitted to the card company: counted now, and re-read until Kesher's final word
    if (/^(1|8)$/.test(kc) || /ממתין לשליחה|ממתין לסליקה/.test(S(t.Status))) meta.kwait = 1;
    if (!back && !K_APPROVED.test(S(t.Status)) && !/^(1|4|8|11|22)$/.test(kc)) return { state: 'pending', note: 'קשר: סטטוס ' + (S(t.Status) || '—') };
    return { state: 'paid', amount: amt(t.Total), ref, verified: true, meta };
  },
  async ping(cfg) {
    const id = S(cfg.pageId).replace(/[^\w-]/g, ''); if (!id) return { ok: false, msg: 'חסר מזהה דף תשלום (Page ID)' };
    const r = await req(KESHER_PAY + id + '?total=1', { method: 'GET' });
    if (r.status >= 400) return { ok: false, msg: `קשר החזירה ${r.status} על מזהה דף התשלום – בדקו את המספר בסוף הקישור של דף התשלום.` };
    if (!S(cfg.userName) || !S(cfg.password)) return { ok: true, msg: 'דף התשלום של קשר נפתח. בלי שם משתמש וסיסמת API לא נוכל לאמת תרומות מול השרת של קשר, והן ייספרו לפי ההחזרה מהדף ויסומנו "לא אומת".' };
    const j = await kApi(cfg, 'GetTrans', { fromDate: kDay(2), toDate: kDay(-1) });
    const e = kErr(j); if (e) return { ok: false, msg: 'קשר: ' + e };
    const n = kTrans(j).length;
    return { ok: true, msg: n ? `דף התשלום נפתח, וקשר החזירה ${n} עסקאות מהימים האחרונים – החיבור ל-API עובד. כל תרומה תיקרא בחזרה מהשרת של קשר לפני שתיספר.` : 'דף התשלום נפתח וקשר קיבלה את שם המשתמש והסיסמה, אבל לא החזירה אף עסקה מהימים האחרונים. אם היו תרומות דרך קשר ביומיים האחרונים – שלחו לנו את ההודעה הזו.' };
  },
};

for (const k of Object.keys(G)) { G[k].gateway = true; G[k].noMonthly = true; }
G.kesher.noMonthly = false; // Kesher's page handles a standing order (credittype 3) and instalments (2)
// Extra payment methods per provider, from each provider's documentation (Dec 2026):
// Cardcom v11: Bit and PayPal get their own link (UrlToBit / UrlToPayPal); Apple/Google Pay show on the page.
// PayPlus generateLink: charge_default opens the bit / apple-pay / google-pay / paypal tab.
// HYP: bit, Apple Pay, Google Pay show on the page once enabled in the terminal (bit up to ₪5,000, shekels, one payment).
// PayMe generate-sale: sale_payment_method bit / apple-pay / google-pay.
// Tranzila iframe: bit_pay=1, google_pay=1, ppnewwin=2 (PayPal); Apple Pay once registered with Tranzila.
// iCredit: Apple Pay, Google Pay, Bit enabled in the iCredit portal; DisplayPayPalButton on GetUrl.
// Z-Credit WebCheckout, Pelecard, Morning: the methods enabled at the provider show on its page.
// Kesher: credittype 6 opens Bit. PayBox appears only in Grow's documentation.
G.cardcom.wallets = ['bit', 'applepay', 'googlepay', 'paypal']; G.cardcom.direct = ['bit', 'paypal'];
G.payplus.wallets = ['bit', 'applepay', 'googlepay', 'paypal']; G.payplus.direct = ['bit', 'applepay', 'googlepay', 'paypal'];
G.hyp.wallets = ['bit', 'applepay', 'googlepay'];
G.pelecard.wallets = ['bit', 'applepay', 'googlepay'];
G.icredit.wallets = ['bit', 'applepay', 'googlepay', 'paypal'];
G.payme.wallets = ['bit', 'applepay', 'googlepay']; G.payme.direct = ['bit', 'applepay', 'googlepay'];
G.zcredit.wallets = ['bit', 'applepay', 'googlepay'];
G.morning.wallets = ['bit', 'applepay', 'googlepay'];
G.tranzila.wallets = ['bit', 'applepay', 'googlepay', 'paypal'];
G.kesher.wallets = ['bit']; G.kesher.direct = ['bit'];
module.exports = { G, perCharge, near };
