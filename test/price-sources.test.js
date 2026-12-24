// Live price sources (MaerminPriceSources): what one refresh asks for and what
// it makes of the answers. Quotes must reach the app in EUR, whatever currency
// the source uses (REVIEW 2026-12 C-03: no Node test noticed a missing
// conversion). Run: node test/price-sources.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, info) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (info !== undefined ? ' -> ' + JSON.stringify(info).slice(0, 300) : ''))); }
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 1e-9;

const PS = require('../price-sources.js');
const FXH = require('../fx-history.js');

const RATE = 0.8;
const TABLE = { USD: 1, EUR: 0.8, GBP: 0.5, CHF: 0.9 };
const quoteEUR = (px, cur) => FXH.quoteToEUR(px, cur, RATE, TABLE);
const W = 'https://w.example/';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// answers: { SYMBOL: { price, currency } | status | 'timeout' | { status, after } }; anything else is a 404
function net(answers) {
  const calls = [];
  const fetch = async (url) => {
    const sym = decodeURIComponent(/symbol=([^&]*)/.exec(url)[1]);
    calls.push(sym);
    let a = answers[sym];
    if (a === undefined) a = 404;
    if (a.after) await wait(a.after);
    if (a === 'timeout' || a.timeout) throw new Error('timeout');
    const status = typeof a === 'number' ? a : a.status || 200;
    return { ok: status === 200, status, json: async () => ({ currency: a.currency, prices: a.price ? [{ price: 1 }, { price: a.price }] : [] }) };
  };
  return { fetch, calls };
}
function marks() { const m = new Set(); return { set: m, has: (s) => m.has(s), mark: (s) => m.add(s) }; }
const S = (...syms) => syms.map((symbol) => ({ symbol }));

(async function run() {
  console.log('price-sources:');
  const warn = console.warn, error = console.error;
  const quiet = async (fn) => { console.warn = console.error = () => {}; try { return await fn(); } finally { console.warn = warn; console.error = error; } };
  const stock = (n, extra) => Object.assign({ fetch: n.fetch, workerBase: W, quoteEUR, isTicker: () => true }, extra);

  // ---- exchange rate
  const fxNet = (body, okFlag) => async () => ({ ok: okFlag !== false, json: async () => body });
  ok('the rate table is returned with its EUR rate', (await PS.usdRates({ fetch: fxNet({ result: 'success', rates: TABLE }) })).EUR === 0.8);
  ok('a refused or empty answer is no rate, not a made-up one',
    await PS.usdRates({ fetch: fxNet({}, false) }) === null && await PS.usdRates({ fetch: fxNet({ result: 'error' }) }) === null && await PS.usdRates({ fetch: fxNet({ result: 'success', rates: { USD: 1 } }) }) === null);

  // ---- stocks: currencies
  let n = net({ AAPL: { price: 200, currency: 'USD' }, 'VWCE.DE': { price: 120, currency: 'EUR' }, 'SHEL.L': { price: 2500, currency: 'GBp' }, 'NESN.SW': { price: 90, currency: 'CHF' }, 'X.TO': { price: 10, currency: 'CAD' }, OLD: { price: 50 } });
  let r = await PS.stocks(S('aapl', 'VWCE.DE', 'SHEL.L', 'NESN.SW', 'X.TO', 'OLD'), stock(n));
  ok('a USD quote is converted to EUR', near(r.prices.AAPL, 160), r.prices);
  ok('a EUR quote stays as it is', near(r.prices['VWCE.DE'], 120));
  ok('pence become pounds, then EUR', near(r.prices['SHEL.L'], 25 / 0.5 * 0.8), r.prices);
  ok('a CHF quote is converted with its own rate', near(r.prices['NESN.SW'], 80));
  ok('a currency without a rate gives no price', !('X.TO' in r.prices));
  ok('a quote without a currency counts as USD', near(r.prices.OLD, 40));
  ok('each price is stored in upper and lower case', r.prices.aapl === r.prices.AAPL && r.prices['shel.l'] === r.prices['SHEL.L']);

  // ---- stocks: finding the listing
  n = net({ 'EUNL.PA': { price: 100, currency: 'EUR' }, 'SAP.DE': { price: 200, currency: 'EUR' }, 'IWDA.AS': { price: 90, currency: 'EUR' } });
  r = await PS.stocks(S('EUNL', 'SAP', 'IWDA'), stock(n, { suffixes: { IWDA: 'IWDA.AS' }, legacy: { SAP: 'SAP.DE' } }));
  ok('an unknown symbol is tried with the exchange suffixes until one answers', near(r.prices.EUNL, 100) && n.calls.includes('EUNL.PA') && !n.calls.includes('EUNL.AS'), n.calls);
  ok('the found listing is returned together with the known ones', JSON.stringify(r.suffixes) === '{"IWDA":"IWDA.AS","EUNL":"EUNL.PA"}', r.suffixes);
  ok('a known listing is asked directly', !n.calls.includes('SAP') && !n.calls.includes('IWDA'));
  r = await PS.stocks(S('IWDA'), stock(n, { suffixes: { IWDA: 'IWDA.AS' } }));
  ok('nothing new found: nothing to save', r.suffixes === null);

  let nl = marks(); n = net({});
  await PS.stocks(S('GONE'), stock(n, { noListing: nl }));
  ok('404 for every listing: remembered as not listed', nl.set.has('GONE') && n.calls.length === 7, n.calls);
  await PS.stocks(S('GONE'), stock(n, { noListing: nl }));
  ok('and not asked again', n.calls.length === 7);
  nl = marks(); n = net({ BUSY: 429 });
  await PS.stocks(S('BUSY'), stock(n, { noListing: nl }));
  ok('a refused request does not count as "not listed"', !nl.set.has('BUSY'));
  nl = marks(); n = net({ 'HALF.L': 429 });
  await PS.stocks(S('HALF'), stock(n, { noListing: nl }));
  ok('nor does one refused while the exchange suffixes are tried', !nl.set.has('HALF') && n.calls.length === 7);
  nl = marks(); n = net({ 'VWCE.DE': { timeout: true, after: 30 }, 'GONE.DE': { status: 404, after: 10 } });
  await PS.stocks(S('VWCE.DE', 'GONE.DE'), stock(n, { noListing: nl }));
  ok('a timeout is not taken for the 404 another symbol got meanwhile', !nl.set.has('VWCE.DE') && nl.set.has('GONE.DE'), [...nl.set]);

  n = net({ A: { price: 1, currency: 'EUR' } });
  r = await PS.stocks(S('A', 'AK-47 | Redline'), stock(n, { isTicker: (s) => !/\|/.test(s) }));
  ok('a name that cannot be a ticker is not sent, but reported', n.calls.join() === 'A' && r.notTickers.join() === 'AK-47 | Redline');
  const many = Array.from({ length: 20 }, (_, i) => 'S' + i);
  let now = 0, most = 0;
  r = await PS.stocks(S(...many), stock({ fetch: async () => { now++; most = Math.max(most, now); await wait(1); now--; return { ok: true, status: 200, json: async () => ({ currency: 'EUR', prices: [{ price: 5 }] }) }; } }));
  ok('all stocks are priced, at most six at a time', many.every((s) => r.prices[s] === 5) && most === 6, most);
  n = net({ A: { price: 1 } });
  r = await PS.stocks(S('A'), stock(n, { workerBase: '' }));
  ok('without a Worker nothing is asked', n.calls.length === 0 && Object.keys(r.prices).length === 0);

  // ---- crypto
  const IDS = { BTC: 'bitcoin', ETH: 'ethereum' };
  const coin = (cg, m, extra) => Object.assign({ coinGecko: cg, fetch: m.fetch, workerBase: W, quoteEUR, usdToEur: RATE, toId: (s) => IDS[s] || s.toLowerCase(), pairOf: (s) => s.toUpperCase() + '-USD' }, extra);
  n = net({ 'ETH-USD': { price: 3000, currency: 'USD' } });
  let asked = null;
  r = await PS.crypto(S('BTC', 'bitcoin', 'ETH'), coin(async (p, q) => { asked = q.ids; return { bitcoin: { eur: 50000, usd: 62000 } }; }, n));
  ok('a coin held under two names is asked once and priced under both', asked === 'bitcoin,ethereum' && r.prices.BTC === 50000 && r.prices.bitcoin === 50000 && r.prices.btc === 50000, asked);
  ok('a coin CoinGecko leaves out comes from the Yahoo pair, in EUR', near(r.prices.ETH, 2400) && near(r.prices.ethereum, 2400), r.prices);
  r = await PS.crypto(S('BTC'), coin(async () => ({ bitcoin: { usd: 60000 } }), net({})));
  ok('a coin with only a USD price is converted to EUR', near(r.prices.BTC, 48000), r.prices);
  r = await PS.crypto(S('BTC'), coin(async () => ({ bitcoin: { usd: 60000 } }), net({}), { usdToEur: null }));
  ok('and has no price without a rate', !('BTC' in r.prices));
  const fail = (props) => async () => { throw Object.assign(new Error('x'), props); };
  r = await quiet(() => PS.crypto(S('BTC'), coin(fail({ rateLimited: true }), net({}))));
  ok('rate limited and still unpriced: reported as busy', r.busy === true && !r.noWorker);
  r = await quiet(() => PS.crypto(S('BTC'), coin(fail({ rateLimited: true }), net({ 'BTC-USD': { price: 100, currency: 'USD' } }))));
  ok('rate limited but priced by the fallback: nothing to report', r.busy === false && near(r.prices.BTC, 80));
  r = await PS.crypto(S('BTC'), coin(fail({ noWorker: true }), net({}), { workerBase: '' }));
  ok('no Worker is reported as such', r.noWorker === true && r.busy === false);
  nl = marks(); n = net({});
  await PS.crypto(S('ZZZ'), coin(async () => ({}), n, { noListing: nl }));
  await PS.crypto(S('ZZZ'), coin(async () => ({}), n, { noListing: nl }));
  ok('a pair Yahoo does not list is asked once', n.calls.length === 1, n.calls);

  // ---- commodities
  n = net({ 'GC=F': { price: 2000, currency: 'USD' }, 'SI=F': 'timeout' });
  r = await quiet(() => PS.commodities(S('gold', 'SILVER'), { fetch: n.fetch, workerBase: W, quoteEUR, symbols: { GOLD: 'GC=F', SILVER: 'SI=F' } }));
  ok('a commodity is asked as its future and converted to EUR', near(r.prices.GOLD, 1600) && near(r.prices.gold, 1600), r.prices);
  ok('one that does not answer gives no price and stops nothing', !('SILVER' in r.prices));

  const metals = Array.from({ length: 11 }, (_, i) => 'M' + i);
  r = await PS.commodities(S(...metals), { fetch: net(Object.fromEntries(metals.map((m) => [m, { price: 5, currency: 'EUR' }]))).fetch, workerBase: W, quoteEUR });
  ok('every commodity is priced, not only the first eight', metals.every((m) => r.prices[m] === 5), Object.keys(r.prices).length / 2);

  // ---- skins
  const usd = { 'AK-47 | Redline': 10 };
  r = await quiet(() => PS.skins(S('AK-47 | Redline', 'Nope'), { priceOf: (x) => usd[x] || 0, quoteEUR }));
  ok('a skin price is converted to EUR and the misses are counted', near(r.prices['AK-47 | Redline'], 8) && near(r.prices['ak-47 | redline'], 8) && r.matched === 1 && r.total === 2, r);
  r = PS.skins(S('AK-47 | Redline'), { priceOf: (x) => usd[x], quoteEUR: () => null });
  ok('without a rate a skin gets no price', Object.keys(r.prices).length === 0 && r.matched === 0);

  // ---- last known price
  r = PS.carryForward(S('A', 'B', 'C', 'D'), { A: 1 }, [{ b: 2 }, { B: 9, C: 3 }]);
  ok('only a position without a price takes the last known one, the newest source first',
    JSON.stringify(r.prices) === '{"B":2,"b":2,"C":3,"c":3}', r.prices);
  r = PS.carryForward(S('ETH'), { eth: 7 }, [{ ETH: 3 }]);
  ok('a price under the lower-case name counts as a price', Object.keys(r.prices).length === 0, r.prices);

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
