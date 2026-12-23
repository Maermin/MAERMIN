// Plan PR 8: an exchange rate is never made up, and three return figures.
// N-10 the last known USD rate instead of a fixed 0.91, none if there is none;
// N-08 accrued interest of bond trades; N-11 gross mode adds back only what was
// taken off; N-12 a short XIRR is marked. Run: node test/missing-rate.test.js
'use strict';
const fs = require('fs'), path = require('path');
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail) : '')); }
}
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 1e-6;
const FX = require('../fx-history.js'), D = require('../discovery.js'), RF = require('../return-figures.js');
const R = require('../returns-engine.js'), H = require('../holding-returns.js'), VP = require('../value-path.js'), VA = require('../value-attribution.js'), L = require('../ledger.js');

console.log('N-10: the USD rate');
const known = FX.lastKnownRate || (() => undefined);
ok('the newest stored daily rate, with its date', JSON.stringify(known({ '2026-12-01': 0.93, '2026-12-20': 0.934, '2026-12-21': 0 }, {})) === '{"rate":0.934,"date":"2026-12-20"}');
ok('no daily rate: the last rate table, date unknown', JSON.stringify(known({}, { EUR: 0.92 })) === '{"rate":0.92,"date":null}');
ok('nothing stored: no rate', known({}, {}) === null);
const root = path.join(__dirname, '..');
const bad = fs.readdirSync(root).filter((f) => /\.js$/.test(f) && !/^(demo|translations|dividend-data-service)/.test(f))
  .filter((f) => /(\|\||useState\(|\?|:|=)\s*0\.9\d*\b(?=\s*[;,)])/.test(fs.readFileSync(path.join(root, f), 'utf8').split('\n').filter((l) => /rate|usd/i.test(l)).join('\n')));
ok('no module falls back to a fixed rate', bad.length === 0, bad);
const usd = { symbol: 'KO', price: 60, currency: 'USD', marketCap: 100 };
ok('Discovery: a USD price without a rate has no EUR value', D.toEURRow(usd, null).priceEUR === null && D.toEURRow(usd, null).marketCapEUR === null, D.toEURRow(usd, null));
ok('Discovery: with a rate as before, EUR needs none', near(D.toEURRow(usd, 0.9).priceEUR, 54) && D.toEURRow({ price: 5, currency: 'EUR', marketCap: null }, null).priceEUR === 5);

console.log('N-08: accrued interest of bonds');
const bond = [
  { id: '1', type: 'buy', category: 'bonds', symbol: 'DE1', quantity: 10000, price: 1, accruedInterest: 150, currency: 'EUR', date: '2025-01-02', portfolioId: 'p' },
  { id: '2', type: 'interest', category: 'bonds', symbol: 'DE1', amount: 200, currency: 'EUR', date: '2025-03-01', portfolioId: 'p' }];
const opts = { securitiesValueEUR: 10000, exchangeRate: 0.9, today: '2026-01-02' };
const f = RF.compute(bond, opts);
ok('net return 50 €: coupon 200 € less 150 € accrued interest paid', near(f.netReturn, 50), f.netReturn);
const clr = L.clearingBalance(bond.concat([{ id: 'd', type: 'deposit', category: 'cashflow', amount: 10150, currency: 'EUR', date: '2025-01-02', portfolioId: 'p' }]), 'p', {});
ok('the clearing account says the same', near(10000 + clr.balanceEUR - 10150, 50), clr.balanceEUR);
ok('a sale receives it', near(R.buildCashflows([Object.assign({}, bond[0], { type: 'sell' })], { rate: 1 })[0].amount, 10150));
ok('per holding', near(H.flowsOf(bond, {})['bonds|DE1'].flows[0].amount, -10150));
const series = { 'bonds|DE1': { closes: [['2025-01-02', 1], ['2025-03-01', 1], ['2025-06-01', 1]], splits: [], cur: 'EUR' } };
const vp = VP.build(bond, series, { today: '2025-06-01', exchangeRate: 1 });
ok('TWR of the value path: (1 - 150/10,150) x (1 + 200/10,000) - 1', near(vp.twr, (1 - 150 / 10150) * 1.02 - 1), vp.twr);
ok('gross keeps it: accrued interest is no fee', near(VP.build(bond, series, { today: '2025-06-01', exchangeRate: 1, gross: true }).twr, vp.twr));
ok('deposits of the snapshot return', near(VP.flowsOf(bond, {})[0].amount, 10150));
const at = VA.compute(bond, series, { start: '2024-12-31', end: '2025-06-01', today: '2025-06-01', exchangeRate: 1 });
ok('attribution: income 50 €, money in 10,150 €, nothing unexplained', at && near(at.parts.income, 50) && near(at.parts.moneyIn, 10150) && near(at.parts.residual, 0), at && at.parts);

console.log('N-11: gross adds back only what was taken off');
const share = (o) => Object.assign({ category: 'stocks', symbol: 'SAP', currency: 'EUR', date: '2025-01-02', portfolioId: 'p' }, o);
const gross = (txs, v) => RF.compute(txs, { securitiesValueEUR: v, exchangeRate: 0.9, today: '2026-01-02', gross: true });
const opt = [share({ type: 'buy', quantity: 1, price: 100 }), share({ type: 'buy', category: 'options', quantity: 1, price: 5, fees: 50 })];
ok('option fees do not raise the gross return', near(gross(opt, 100).netReturn, 0), gross(opt, 100).netReturn);
ok('trade fees still come back', near(gross([share({ type: 'buy', quantity: 1, price: 100, fees: 3 })], 100).netReturn, 0));
const pay = [share({ type: 'buy', quantity: 1, price: 100 }), share({ type: 'dividend', quantity: 1, price: 10, withholdingTax: 2, fees: 1, date: '2025-05-02' })];
ok('a fee on a payout lowers the net return', near(RF.compute(pay, { securitiesValueEUR: 100, exchangeRate: 1, today: '2026-01-02' }).netReturn, 7));
ok('and comes back in gross', near(gross(pay, 100).netReturn, 10));
const int = [bond[0], Object.assign({}, bond[1], { withholdingTax: 50 })];
ok('tax withheld on interest comes back in gross', near(gross(int, 10000).netReturn, 50), gross(int, 10000).netReturn);

console.log('N-12: short periods');
const day = [share({ type: 'buy', quantity: 1, price: 100, date: '2026-01-01' })];
ok('one day is marked as scaled up', RF.compute(day, { securitiesValueEUR: 101, exchangeRate: 1, today: '2026-01-02' }).xirrShortDays === 1);
ok('a year is not', RF.compute(pay, { securitiesValueEUR: 100, exchangeRate: 1, today: '2026-01-02' }).xirrShortDays === null);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
