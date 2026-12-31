// Standing orders at every payment provider, behind one shape. GiveIL's admin card, the API for outside systems and
// the nightly check all call this; none of them knows which provider is behind a donation.
//
//   REC.of(d, cfg)  -> the adapter for a donation's standing order, or null when it has none
//   adapter: { he, caps, ready(cfg), need, id(d, m), info?, act, edit? }
//     caps:  cancel / pause / resume / amount / left / next / read - what the provider's documented API can do
//     info({cfg, id, d, m}) -> { status: 1 active | 2 paused | 3 ended or cancelled, amount, left, success, charged, next (dd/MM/yyyy) }
//            a field the provider does not give is undefined - never guessed
//     act({cfg, id, d, m, act: 'delete' | 'freeze' | 'resume'}) -> { ok, next? }
//     edit({cfg, id, d, m, amount, left, next (dd/MM/yyyy)}) -> { ok }
// Each adapter follows the provider's own documentation (read Dec 2026); the notes say where a document is thin.
const { req } = require('./gateways');
const S = v => String(v ?? '').trim();
const J = s => { try { return typeof s === 'string' ? JSON.parse(s || '{}') : (s || {}); } catch { return {}; } };
const dmy = v => { const s = S(v); let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[3]}/${m[2]}/${m[1]}`; m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/); return m ? `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3].length === 2 ? '20' + m[3] : m[3]}` : ''; };
const ymd = v => { const s = dmy(v); return s ? s.split('/').reverse().join('-') : ''; };
const num = v => (v === undefined || v === null || v === '' || isNaN(+v) ? undefined : +v);
const fail = (who, msg) => { throw new Error(`${who}: ${S(msg).slice(0, 200) || 'הפעולה נדחתה'}`); };

module.exports = function (providers) {
  const A = {};

  // ---- Nedarim Plus: everything (GetKevaId, DeleteKeva / DisableKeva / EnableKevaNew, UpdateKevaNew)
  A.nedarim = { he: 'נדרים פלוס', caps: { cancel: 1, pause: 1, resume: 1, amount: 1, left: 1, next: 1, read: 1 },
    ready: cfg => !!cfg.apiPassword, need: 'מפתח API של נדרים (ApiPassword) בהגדרות הסליקה של הקמפיין',
    id: d => (/^HK(\d+)$/.exec(S(d.ref)) || [])[1] || null,
    info: ({ cfg, id }) => providers.nedarim.kevaInfo({ cfg, kevaId: id }),
    act: ({ cfg, id, act }) => providers.nedarim.kevaAct({ cfg, kevaId: id, act }),
    edit: ({ cfg, id, amount, left, next }) => providers.nedarim.kevaEdit({ cfg, kevaId: id, amount, left, next }) };

  // ---- Cardcom: RecurringPayment.aspx (Name=Value) to change, API v11 GetRecurringPayment to read.
  // Cardcom has no delete: an order with IsActive=false is not charged, so cancelling and freezing are the same call there.
  // Sending TotalNumOfBills resets Cardcom's count of charges made, so "months left" is sent as the new total.
  const ccForm = async (cfg, f) => { const r = await req('https://secure.cardcom.solutions/Interface/RecurringPayment.aspx', { form: { TerminalNumber: S(cfg.terminal), UserName: S(cfg.apiName), codepage: '65001', ...f } });
    const o = Object.fromEntries(new URLSearchParams(S(r.text))); if (S(o.ResponseCode) !== '0') fail('קארדקום', o.Description || r.text); return o; };
  A.cardcom = { he: 'קארדקום', caps: { cancel: 1, pause: 1, resume: 1, amount: 1, left: 1, next: 1, read: 1 },
    ready: cfg => !!S(cfg.apiName) && !!S(cfg.apiPassword), need: 'סיסמת API של קארדקום (ApiPassword) בהגדרות הסליקה של הקמפיין',
    id: (d, m) => S(m.rec && m.rec.id) || null,
    async info({ cfg, id, m }) { const r = await req('https://secure.cardcom.solutions/api/v11/RecuringPayments/GetRecurringPayment', { body: { apiUserName: S(cfg.apiName), apiPassword: S(cfg.apiPassword), AccountId: +S(m.rec.account) || undefined, RecurringId: +id } });
      const j = r.json || {}; if (+j.ResponseCode !== 0) fail('קארדקום', j.Description); const x = (j.UpdateList || [])[0]; if (!x) fail('קארדקום', 'ההוראה לא נמצאה');
      const done = num(x.NumOfPaymentsAlreadyCharged), total = num(x.TotalNumOfBills), price = num(x.FlexItem && x.FlexItem.Price);
      return { status: x.IsActive ? 1 : 2, amount: price, success: done, left: total !== undefined && done !== undefined && total < 99999 ? Math.max(0, total - done) : undefined,
        charged: done !== undefined && price !== undefined ? done * price : undefined, next: dmy(x.NextDateToBill) }; },
    async act({ cfg, id, act }) { await ccForm(cfg, { Operation: 'Update', 'RecurringPayments.RecurringId': id, 'RecurringPayments.IsActive': act === 'resume' ? 'true' : 'false' }); return { ok: true }; },
    async edit({ cfg, id, amount, left, next }) { const f = { Operation: 'Update', 'RecurringPayments.RecurringId': id };
      if (amount !== undefined) f['RecurringPayments.FlexItem.Price'] = String(amount); if (left !== undefined) f['RecurringPayments.TotalNumOfBills'] = String(left); if (next) f['RecurringPayments.NextDateToBill'] = next;
      await ccForm(cfg, f); return { ok: true }; } };

  // ---- PayPlus: RecurringPayments (View / Valid / DeleteRecurring). The View answer's fields are not published: read with care.
  const ppB = cfg => (String(cfg.sandbox) === 'true' ? 'https://restapidev.payplus.co.il/api/v1.0' : 'https://restapi.payplus.co.il/api/v1.0');
  const ppH = cfg => ({ 'api-key': S(cfg.apiKey), 'secret-key': S(cfg.secretKey) });
  const ppOk = (j, what) => { const r = (j && (j.results || j.result)) || {}; if (S(r.status) !== 'success') fail('PayPlus', r.description || what); return j.data || {}; };
  const ppView = async (cfg, id) => { const r = await req(`${ppB(cfg)}/RecurringPayments/${encodeURIComponent(id)}/ViewRecurring?terminal_uid=${encodeURIComponent(S(cfg.terminalUid))}`, { method: 'GET', headers: ppH(cfg) }); const x = ppOk(r.json, 'ההוראה לא נמצאה'); return Array.isArray(x) ? x[0] || {} : x.recurring || x; };
  // PayPlus does not publish how many charges an order made, so a new sum could not be counted right here: not offered.
  A.payplus = { he: 'PayPlus', caps: { cancel: 1, pause: 1, resume: 1, read: 1 },
    ready: cfg => !!S(cfg.terminalUid), need: 'מזהה המסוף של PayPlus (terminal_uid) בהגדרות הסליקה של הקמפיין',
    id: (d, m) => S(m.rec && m.rec.id) || null,
    async info({ cfg, id }) { const x = await ppView(cfg, id), it = (x.items || [])[0] || {};
      const valid = x.valid ?? x.is_valid, del = x.deleted ?? x.is_deleted, total = num(x.number_of_charges), done = num(x.number_of_charges_made ?? x.charges_made ?? x.successful_charges);
      return { status: del ? 3 : valid === false || valid === 0 ? 2 : valid === true || valid === 1 ? 1 : 0, amount: num(it.price ?? x.amount), success: done,
        left: total && done !== undefined ? Math.max(0, total - done) : undefined, charged: undefined, next: dmy(x.next_charge_date || x.next_payment_date) }; },
    async act({ cfg, id, act }) { const r = act === 'delete' ? await req(`${ppB(cfg)}/RecurringPayments/DeleteRecurring/${encodeURIComponent(id)}`, { headers: ppH(cfg), body: { terminal_uid: S(cfg.terminalUid) } })
        : await req(`${ppB(cfg)}/RecurringPayments/${encodeURIComponent(id)}/Valid`, { headers: ppH(cfg), body: { terminal_uid: S(cfg.terminalUid), valid: act === 'resume' } });
      ppOk(r.json, 'הפעולה נדחתה'); return { ok: true }; } };

  // ---- PayMe subscriptions: pause / resume / set-price / cancel / get-subscriptions. A paused one is resumed before it is cancelled.
  const pmB = cfg => (String(cfg.sandbox) === 'true' ? 'https://sandbox.payme.io/api' : 'https://live.payme.io/api');
  const pmOk = j => { if (!j || +j.status_code !== 0) fail('PayMe', (j && (j.status_error_details || j.sub_error_text)) || 'הפעולה נדחתה'); return j; };
  A.payme = { he: 'PayMe', caps: { cancel: 1, pause: 1, resume: 1, amount: 1, read: 1 },
    ready: () => true, need: '',
    id: (d, m) => S(m.rec && m.rec.id) || (/^SUB/.test(S(d.ref)) ? S(d.ref) : null),
    async info({ cfg, id }) { const r = await req(pmB(cfg) + '/get-subscriptions', { body: { seller_payme_id: S(cfg.sellerId), sub_payme_id: id } }); const x = (pmOk(r.json).items || [])[0]; if (!x) fail('PayMe', 'ההוראה לא נמצאה');
      const st = +x.sub_status, done = num(x.sub_iterations_completed), left = num(x.sub_iterations_left), price = num(x.sub_price);
      return { status: st === 3 ? 2 : st === 5 || st === 6 ? 3 : 1, amount: price !== undefined ? price / 100 : undefined, success: done, left: left !== undefined && left >= 0 ? left : undefined,
        charged: done !== undefined && price !== undefined ? done * price / 100 : undefined, next: dmy(x.sub_next_date), ended: st === 6 }; },
    async act({ cfg, id, act }) { const b = { seller_payme_id: S(cfg.sellerId), sub_payme_id: id };
      if (act === 'resume') { pmOk((await req(`${pmB(cfg)}/subscriptions/${encodeURIComponent(id)}/resume`, { method: 'PATCH', body: { seller_payme_id: S(cfg.sellerId) } })).json); return { ok: true }; }
      if (act === 'freeze') { pmOk((await req(pmB(cfg) + '/pause-subscription', { body: b })).json); return { ok: true }; }
      let r = (await req(pmB(cfg) + '/cancel-subscription', { body: b })).json;
      if (r && +r.status_code !== 0 && +r.status_error_code === 305) { pmOk((await req(`${pmB(cfg)}/subscriptions/${encodeURIComponent(id)}/resume`, { method: 'PATCH', body: { seller_payme_id: S(cfg.sellerId) } })).json); r = (await req(pmB(cfg) + '/cancel-subscription', { body: b })).json; }
      pmOk(r); return { ok: true }; },
    async edit({ cfg, id, amount }) { pmOk((await req(`${pmB(cfg)}/subscriptions/${encodeURIComponent(id)}/set-price`, { method: 'PATCH', body: { seller_payme_id: S(cfg.sellerId), sub_price: Math.round(amount * 100) } })).json); return { ok: true }; } };

  // ---- iCredit (Rivhit): RecurringSaleDetails / RecurringSaleUpdate (IsActive) / RecurringSaleUpdateItems / RecurringSaleCancel
  const icB = cfg => (String(cfg.sandbox) === 'true' ? 'https://testicredit.rivhit.co.il' : 'https://icredit.rivhit.co.il') + '/API/PaymentPageRequest.svc';
  const icOk = j => { if (!j || (j.Status !== undefined && +j.Status !== 0)) fail('iCredit', (j && (j.client_message || j.DebugMessage || j.debug_message)) || 'הפעולה נדחתה'); return j; };
  A.icredit = { he: 'iCredit', caps: { cancel: 1, pause: 1, resume: 1, amount: 1, read: 1 },
    ready: () => true, need: '',
    id: (d, m) => S(m.rec && m.rec.id) || null,
    async info({ cfg, id }) { const x = icOk((await req(icB(cfg) + '/RecurringSaleDetails', { body: { RecurringSaleId: id } })).json);
      const done = num(x.ChargeCount), total = num(x.RecurringSaleCount), amt = num(x.Amount);
      return { status: x.IsActive === false ? 2 : 1, amount: amt, success: done, left: total && done !== undefined ? Math.max(0, total - done) : undefined, charged: done !== undefined && amt !== undefined ? done * amt : undefined, next: dmy(x.ChargeDate) }; },
    async act({ cfg, id, act }) { if (act === 'delete') icOk((await req(icB(cfg) + '/RecurringSaleCancel', { body: { RecurringSaleId: id } })).json);
      else icOk((await req(icB(cfg) + '/RecurringSaleUpdate', { body: { RecurringSaleId: id, IsActive: act === 'resume' } })).json); return { ok: true }; },
    async edit({ cfg, id, d, amount }) { icOk((await req(icB(cfg) + '/RecurringSaleUpdateItems', { body: { RecurringSaleId: id, items: [{ Name: 'תרומה חודשית', Quantity: 1, UnitPrice: amount }] } })).json); return { ok: true }; } };

  // ---- Hyp: HKStatus terminates (1) or turns back on (2) an agreement. Hyp has no API to read or change one.
  A.hyp = { he: 'Hyp', caps: { cancel: 1, pause: 1, resume: 1 },
    ready: cfg => !!S(cfg.passp), need: 'סיסמת API של Hyp (PassP)',
    id: (d, m) => S(m.rec && m.rec.id) || null,
    async act({ cfg, id, act }) { const r = await req('https://pay.hyp.co.il/p/?' + new URLSearchParams({ action: 'HKStatus', Masof: S(cfg.masof), PassP: S(cfg.passp), HKId: id, NewStat: act === 'resume' ? '2' : '1' }), { method: 'GET' });
      const o = Object.fromEntries(new URLSearchParams(S(r.text))); if (S(o.CCode) !== '0') fail('Hyp', 'קוד ' + (o.CCode || S(r.text).slice(0, 40))); return { ok: true }; } };

  // ---- Tranzila My Billing (API v2, signed headers): sto/update active|inactive, stos/get to read. No delete: inactive = not charged.
  const tzHead = cfg => { const c = require('crypto'), t = String(Math.floor(Date.now() / 1000)), n = c.randomBytes(40).toString('hex');
    return { 'X-tranzila-api-app-key': S(cfg.appKey), 'X-tranzila-api-request-time': t, 'X-tranzila-api-nonce': n, 'X-tranzila-api-access-token': c.createHmac('sha256', S(cfg.appSecret) + t + n).update(S(cfg.appKey)).digest('hex') }; };
  const tzOk = j => { if (!j || +j.error_code !== 0) fail('טרנזילה', (j && j.message) || 'הפעולה נדחתה'); return j; };
  A.tranzila = { he: 'טרנזילה', caps: { cancel: 1, pause: 1, resume: 1, read: 1 },
    ready: cfg => !!S(cfg.appKey) && !!S(cfg.appSecret) && !!S(cfg.stoTerminal), need: 'מפתחות ה-API של טרנזילה (App key ו-Secret) ומסוף הוראות הקבע (My Billing)',
    id: (d, m) => S(m.rec && m.rec.id) || null,
    async info({ cfg, id }) { const ask = async st => (tzOk((await req('https://api.tranzila.com/v1/stos/get', { headers: tzHead(cfg), body: { terminal_name: S(cfg.stoTerminal), sto_id: +id, ...(st ? { sto_status: st } : {}) } })).json).stos || [])[0];
      const on = await ask('active'), x = on || await ask(''); if (!x) fail('טרנזילה', 'ההוראה לא נמצאה');
      return { status: on ? 1 : 2, amount: num(x.charge_amount ?? (x.item && x.item.unit_price)), success: undefined, left: undefined, charged: undefined, next: dmy(x.next_charge_date_time) }; },
    async act({ cfg, id, act }) { tzOk((await req('https://api.tranzila.com/v2/sto/update', { headers: tzHead(cfg), body: { terminal_name: S(cfg.stoTerminal), sto_id: +id, sto_status: act === 'resume' ? 'active' : 'inactive', updated_by_user: 'GiveIL' } })).json); return { ok: true }; } };

  // ---- Grow: updateDirectDebit (changeStatus 2 = cancelled, sum, paymentNum). Grow has no read and no documented freeze.
  const grB = cfg => (String(cfg.sandbox) === 'true' ? 'https://sandbox.meshulam.co.il' : 'https://secure.meshulam.co.il') + '/api/light/server/1.0/updateDirectDebit';
  const grIds = m => { const x = (m && m.data) || m || {}; return { transactionId: S(x.transactionId), transactionToken: S(x.transactionToken), asmachta: S(x.asmachta) }; };
  const grDo = async (cfg, m, f) => { const r = await req(grB(cfg), { form: { userId: S(cfg.userId), ...grIds(m), ...f } }); const j = r.json || {}; if (+j.status !== 1) fail('Grow', (j.err && j.err.message) || r.text); return { ok: true }; };
  A.meshulam = { he: 'Grow', caps: { cancel: 1 },
    ready: cfg => !!S(cfg.userId), need: 'User ID של Grow',
    id: (d, m) => { const x = grIds(m); return x.transactionId && x.transactionToken ? x.transactionId : null; },
    act: ({ cfg, m, act }) => act === 'delete' ? grDo(cfg, m, { changeStatus: 2 }) : fail('Grow', 'הקפאה לא קיימת בממשק של Grow') };

  // ---- SUMIT: recurring/cancel and recurring/listforcustomer. Its update call is not published, so no freeze or change.
  const SU = { 0: 1, 1: 3, 3: 1, 9: 3, 11: 1, 12: 1, 13: 3, 14: 1 };
  A.sumit = { he: 'SUMIT', caps: { cancel: 1, read: 1 },
    ready: () => true, need: '',
    id: (d, m) => /^\d+$/.test(S(m.sumitRecurring)) && m.sumit && m.sumit.customer ? S(m.sumitRecurring) : null,
    async info({ cfg, id, m }) { const sumit = require('./sumit'); const r = await sumit.call('/billing/recurring/listforcustomer/', { Credentials: { CompanyID: +S(cfg.companyId).replace(/\D/g, ''), APIKey: S(cfg.apiKey) }, Customer: { ID: +m.sumit.customer, SearchMode: 1 }, IncludeInactive: true });
      const x = (r.RecurringItems || []).find(i => S(i.ID) === id); if (!x) fail('SUMIT', 'ההוראה לא נמצאה');
      return { status: SU[+x.Status] || 1, amount: undefined, success: undefined, left: undefined, charged: undefined, next: +x.Status === 1 || +x.Status === 13 ? '' : dmy(x.Date_NextBilling), ended: +x.Status === 9 }; },
    async act({ cfg, id, m, act }) { if (act !== 'delete') fail('SUMIT', 'הקפאה לא קיימת בממשק של SUMIT'); await require('./sumit').cancelRecurring(cfg, m.sumit.customer, id); return { ok: true }; } };

  // ---- Kesher, new REST API (new.kesherhk.info/api/v1, Bearer key with obligations:read/write and transactions:read).
  // An order is known by its asmachta. Our gifts come from Kesher's payment page, so the asmachta is found from the
  // transaction: GET /transactions?q=<transaction number> -> obligationUniqueRef. A key that needs a manager's approval
  // answers 202 pending_approval: nothing changed yet, and the change arrives here once Kesher's manager approves it.
  const ksB = 'https://new.kesherhk.info/api/v1';
  const ksDo = async (cfg, path, o = {}) => { const r = await req(ksB + path, { method: o.method || 'GET', headers: { Authorization: 'Bearer ' + S(cfg.apiKey) }, ...(o.body ? { body: o.body } : {}) });
    const j = r.json || {}; if (r.status === 202 && j.status === 'pending_approval') { const e = new Error('הפעולה ממתינה לאישור מנהל החברה באתר קשר' + (j.summary ? ` (${S(j.summary).slice(0, 80)})` : '')); e.pending = true; throw e; }
    if (r.status >= 400 || j.error) fail('קשר', (j.error && j.error.message) || ('HTTP ' + r.status)); if (j.success === false) fail('קשר', j.errorMessage || (j.initFailure && j.initFailure.reason) || 'הפעולה נדחתה'); return j; };
  const KS = { active: 1, paused: 2, cancelled: 3, cancelledBankAuth: 3, cancelledChargeOption: 3, finished: 3 };
  A.kesher = { he: 'קשר', caps: { cancel: 1, pause: 1, resume: 1, amount: 1, left: 1, read: 1 },
    ready: cfg => /^sk_(live|test)_/.test(S(cfg.apiKey)), need: 'מפתח API חדש של קשר (sk_live_…, עם הרשאות obligations:read, obligations:write ו-transactions:read) בהגדרות הסליקה של הקמפיין',
    id: (d, m) => S(m.rec && m.rec.id) || null,
    // the order a payment-page transaction opened
    async findId({ cfg, d }) { const tn = S(d.ref).replace(/\D/g, ''); if (!tn) return null;
      const j = await ksDo(cfg, '/transactions?q=' + encodeURIComponent(tn) + '&pageSize=20'); const x = (j.data || []).find(t => S(t.transactionNumber) === tn);
      return x && S(x.obligationUniqueRef) ? S(x.obligationUniqueRef) : null; },
    async info({ cfg, id }) { const x = await ksDo(cfg, '/obligations/' + encodeURIComponent(id)), total = num(x.numPayments), done = num(x.numPaymentsPassed), amt = num(x.amountMinor);
      return { status: KS[x.status] || 0, ended: x.status === 'finished', amount: amt !== undefined ? amt / 100 : undefined, success: done,
        left: total !== undefined && total < 9999 && done !== undefined ? Math.max(0, total - done) : undefined, charged: undefined, next: '', raw: x.status }; },
    async act({ cfg, id, act }) { await ksDo(cfg, `/obligations/${encodeURIComponent(id)}/status`, { method: 'PATCH', body: act === 'delete' ? { status: 'cancelled', reason: 'בוטל דרך GiveIL' } : { status: act === 'freeze' ? 'paused' : 'active' } }); return { ok: true }; },
    // Kesher counts the whole order (numPayments): months left are sent as what was charged + what is left
    async edit({ cfg, id, amount, left }) { const b = {}; if (amount !== undefined) b.amountMinor = Math.round(amount * 100);
      if (left !== undefined) { const x = await ksDo(cfg, '/obligations/' + encodeURIComponent(id)); b.numPayments = (+x.numPaymentsPassed || 0) + left; }
      await ksDo(cfg, '/obligations/' + encodeURIComponent(id), { method: 'PATCH', body: b }); return { ok: true }; } };

  // ---- PayPal subscriptions (lib/paypal.js): read, suspend, activate, cancel. A new sum needs the donor's approval at PayPal.
  A.paypal = require('./paypal').adapter;

  // Z-Credit, Pelecard, Morning: no published API that manages a standing order. Nothing to offer.
  for (const [k, a] of Object.entries(A)) a.key = k;
  const of = d => { const a = A[d && d.provider]; if (!a || !d.monthly) return null; const m = J(d.meta), id = a.id(d, m); return id ? { ...a, id, m } : null; };
  // what an outside system may ask for this donation (shown in the API and on the admin card)
  const can = r => r ? { cancel: !!r.caps.cancel, pause: !!r.caps.pause, resume: !!r.caps.resume, change: { per_month: !!r.caps.amount, months_left: !!r.caps.left, next_charge: !!r.caps.next } } : null;
  return { A, of, can, dmy, ymd };
};
