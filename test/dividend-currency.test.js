// Dividends in the unit Yahoo reports them in. A London listing is quoted in
// pence (GBp) while its dividend is given in pounds; the app read the pounds as
// pence and showed a hundredth of the income.
// Run: node test/dividend-currency.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, info) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (info !== undefined ? ' -> ' + JSON.stringify(info) : ''))); }
const near = (a, b, e) => typeof a === 'number' && Math.abs(a - b) < (e || 1e-6);

const _store = {};
globalThis.localStorage = { getItem: (k) => (k in _store ? _store[k] : null), setItem: (k, v) => { _store[k] = String(v); }, removeItem: (k) => { delete _store[k]; } };
globalThis.window = { React: null };
window.MaerminFxHistory = require('../fx-history.js');
window.MaerminUtils = require('../utils.js');
require('../dividend-data-service.js');
const DS = window.DividendDataService;
const YOC = require('../dividend-yoc.js');
const answer = (d) => { globalThis.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve(d) }); window.MaerminUtils.sharedFetch = globalThis.fetch; };

(async function () {
  console.log('dividend currency:');
  // AstraZeneca as Yahoo sends it: price in pence, dividend per year in pounds.
  answer({ symbol: 'AZN.L', currency: 'GBp', price: 13000, dividendRate: 2.4, dividendYield: 0.0185, lastDividendValue: 1.6, exDividendDate: '2026-08-06' });
  const azn = await DS.fetchDividendFromWorker('AZN.L', 'https://worker.example');
  ok('a London share: 2.40 pounds a year, not 2.40 pence', azn && azn.currency === 'GBP' && near(azn.annualDividend, 2.4), azn);
  const sched = DS.buildPaymentSchedule({ stocks: [{ symbol: 'AZN.L', amount: 100 }] }, { months: 12, back: 0, now: '2026-12-23' });
  ok('calendar: 100 shares pay 240 pounds a year', near(sched.reduce((s, r) => s + r.amount, 0), 240, 0.02) && sched.every((r) => r.currency === 'GBP'), sched);

  const norm = (d) => (DS.dividendInMajor ? DS.dividendInMajor(d) : {});
  const n = (o) => norm(Object.assign({ currency: 'GBp', price: 1000 }, o));
  ok('a dividend that really is in pence (yield fits the pence price) becomes pounds', near(n({ dividendRate: 40, dividendYield: 0.04, lastDividendValue: 20 }).annual, 0.4) && near(n({ dividendRate: 40, dividendYield: 0.04, lastDividendValue: 20 }).last, 0.2));
  ok('annual in pounds, last payment in pence: both in pounds', near(n({ dividendRate: 0.4, dividendYield: 0.04, lastDividendValue: 20 }).annual, 0.4) && near(n({ dividendRate: 0.4, dividendYield: 0.04, lastDividendValue: 20 }).last, 0.2));
  ok('no yield to compare with: pounds, as Yahoo sends them', near(n({ dividendRate: 0.4 }).annual, 0.4) && n({ dividendRate: 0.4 }).currency === 'GBP');
  const usd = norm({ currency: 'USD', price: 200, dividendRate: 1, dividendYield: 0.005, lastDividendValue: 0.25 });
  ok('USD is left as it is', usd.annual === 1 && usd.last === 0.25 && usd.currency === 'USD', usd);

  _store.maermin_dividend_cache = _store.maermin_dividend_cache || '{}';
  DS.saveToCache('OLD.L', { symbol: 'OLD.L', annualDividend: 2.4, currency: 'GBp', fromWorker: true });
  ok('a cached record from before the fix is fetched again', DS.getFromCache('OLD.L') === null);

  console.log('yield on cost:');
  const eur = YOC.dpsEUR || (() => null);
  const rates = { EUR: 0.9, CHF: 0.8, GBP: 0.75 };
  window.MaerminFxHistory.quoteToEUR = ((f) => (p, c, u) => f(p, c, u, rates))(window.MaerminFxHistory.quoteToEUR);
  ok('CHF payer at the CHF rate: 3.10 CHF = 3.4875 €', near(eur({ annualDividend: 3.1, currency: 'CHF' }, 0.9), 3.4875), eur({ annualDividend: 3.1, currency: 'CHF' }, 0.9));
  ok('GBP payer at the GBP rate: 2.40 = 2.88 €', near(eur({ annualDividend: 2.4, currency: 'GBP' }, 0.9), 2.88));
  ok('EUR and USD as before', near(eur({ annualDividend: 2, currency: 'EUR' }, 0.9), 2) && near(eur({ annualDividend: 2, currency: 'USD' }, 0.9), 1.8));

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
