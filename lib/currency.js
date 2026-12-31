// Donation currencies: the list a campaign can choose from, their symbols and names.
// Which ones a campaign can really take depends on its payment provider (providers[x].currencies).
const LIST = [
  ['ILS', 'שקל'], ['USD', 'דולר אמריקאי'], ['EUR', 'יורו'], ['GBP', 'לירה שטרלינג'], ['CAD', 'דולר קנדי'], ['AUD', 'דולר אוסטרלי'],
  ['CHF', 'פרנק שווייצרי'], ['ZAR', 'ראנד דרום אפריקאי'], ['MXN', 'פסו מקסיקני'], ['BRL', 'ריאל ברזילאי'], ['ARS', 'פסו ארגנטינאי'],
  ['NZD', 'דולר ניו זילנדי'], ['HKD', 'דולר הונג קונג'], ['SGD', 'דולר סינגפורי'], ['JPY', 'ין יפני'], ['CNY', 'יואן סיני'], ['INR', 'רופי הודי'],
  ['SEK', 'כתר שוודי'], ['NOK', 'כתר נורווגי'], ['DKK', 'כתר דני'], ['PLN', 'זלוטי פולני'], ['CZK', 'כתר צ׳כי'], ['HUF', 'פורינט הונגרי'],
  ['RON', 'לאו רומני'], ['TRY', 'לירה טורקית'], ['UAH', 'גריבנה אוקראינית'], ['AED', 'דירהם אמירותי'], ['THB', 'באט תאילנדי'],
  ['MYR', 'רינגיט מלזי'], ['PHP', 'פסו פיליפיני'], ['TWD', 'דולר טייוואני'], ['KRW', 'וון דרום קוריאני'],
];
const CODES = LIST.map(x => x[0]);
const NAME = Object.fromEntries(LIST);
// PayPal's own list of the currencies it takes for payments (developer.paypal.com, "Currency codes")
const PAYPAL = ['AUD', 'BRL', 'CAD', 'CNY', 'CZK', 'DKK', 'EUR', 'HKD', 'HUF', 'ILS', 'JPY', 'MYR', 'MXN', 'TWD', 'NZD', 'NOK', 'PHP', 'PLN', 'GBP', 'SGD', 'SEK', 'CHF', 'THB', 'USD'];
const SYMS = { ILS: '₪', USD: '$', EUR: '€', GBP: '£' };
function sym(c) { c = String(c || 'ILS').toUpperCase(); if (SYMS[c]) return SYMS[c];
  try { return new Intl.NumberFormat('en', { style: 'currency', currency: c, currencyDisplay: 'symbol' }).formatToParts(1).find(p => p.type === 'currency').value; } catch { return c; } }
const ok = c => CODES.includes(String(c || '').toUpperCase());
module.exports = { LIST, CODES, NAME, PAYPAL, sym, ok };
