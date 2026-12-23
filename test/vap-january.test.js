// The Vorabpauschale has to be right by the first working day of January:
// boundary prices from the daily closes (never a stale one), the month factor
// after the cap and the distributions, sold funds and quiet years in the
// worksheet, no made-up Basiszins, and the date the BMF names.
// Run: node test/vap-january.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, info) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (info !== undefined ? ' -> ' + JSON.stringify(info).slice(0, 300) : ''))); }
const near = (a, b) => a != null && Math.abs(a - b) < 1e-6;
const run = (name, f) => { try { f(); } catch (e) { ok(name + ' threw', false, e.message); } };

const _store = {};
globalThis.localStorage = { getItem: (k) => (k in _store ? _store[k] : null), setItem: (k, v) => { _store[k] = String(v); }, removeItem: (k) => { delete _store[k]; } };
const GT = require('../tax-calculation-engine.js').GermanTax;
const TV = require('../german-tax-view.js');
const VF = require('../vap-forecast.js');
const CH = require('../close-history.js');

const B = (o) => Object.assign({ type: 'buy', category: 'stocks', symbol: 'WORLD', quantity: 100, price: 80, currency: 'EUR', date: '2024-03-01', portfolioId: 'p1' }, o);
const hist = (pairs) => pairs.map(([d, p]) => ({ timestamp: d, price: p }));
const base = { asOf: '2026-12-10', prices: { WORLD: 104 }, fundTypes: { WORLD: 'aktienfonds' }, vapRecords: {}, freistellungsauftrag: 1000, kirchensteuer: 0, exchangeRate: 1, isFund: () => false };

console.log('month factor (sec. 18 (2) InvStG):');
run('factor', () => {
  // Bought in July: 6/12. Basisertrag 10,000 x 3.2 % x 0.7 = 224, capped at the rise of 100.
  ok('the finished Vorabpauschale is reduced, not the Basisertrag: min(224, 100) x 6/12 = 50', near(GT.computeVorabpauschale({ valueStart: 10000, valueEnd: 10100, basiszins: 0.032, monthsFactor: 0.5 }).vorabpauschale, 50));
  ok('distributions come off before the twelfths: (224 - 100) x 6/12 = 62', near(GT.computeVorabpauschale({ valueStart: 10000, valueEnd: 11000, distributions: 100, basiszins: 0.032, monthsFactor: 0.5 }).vorabpauschale, 62));
});

console.log('boundary prices:');
run('prices', () => {
  const closes = [['2025-12-29', 99], ['2025-12-30', 100], ['2026-01-02', 101], ['2026-12-09', 103]];
  let h = TV.withCloses({ WORLD: hist([['2026-11-01T10:00:00Z', 50]]) }, { 'stocks|WORLD': { closes }, 'crypto|BTC': { closes: [['2026-01-01', 1]] } });
  ok('daily closes fill in what the short refresh history lacks', near(TV.prefillRow([B()], h, 'WORLD', 2026, 1, '2026-12-10').valueStart, 10000), h);
  let f = VF.forecast([B()], Object.assign({}, base, { priceHistory: h }));
  ok('forecast: value on 1 January found, 10,000 x 3.2 % x 0.7 = 224', f.missing === 0 && near(f.rows[0].vorabpauschale, 224), f.rows[0]);
  h = { WORLD: hist([['2025-02-01', 60]]) };
  ok('an 11-month-old price is not a 1 January price', TV.prefillRow([B()], h, 'WORLD', 2026, 1, '2026-12-10').valueStart === null);
  h = { WORLD: hist([['2026-01-02', 101], ['2026-12-09', 103]]) };
  ok('no price before: the first one of the new year', near(TV.prefillRow([B()], h, 'WORLD', 2026, 1, '2026-12-10').valueStart, 10100));
  h = { WORLD: hist([['2025-12-30', 100], ['2026-06-01', 120]]) };
  ok('a June price is not the year-end price of a finished year', TV.prefillRow([B()], h, 'WORLD', 2026, 1, '2027-03-01').valueEnd === null);
  const need = CH.need([B({ date: '2026-07-10' }), B({ symbol: 'SHARE', date: '2026-07-10' })], { yearStart: (cat, sym) => sym === 'WORLD' });
  ok('a fund bought in July: closes are fetched from 1 January on; a share from its first trade', need['stocks|WORLD'].first === '2026-01-01' && need['stocks|SHARE'].first === '2026-07-10', need);
});

console.log('worksheet rows:');
run('rows', () => {
  const txs = [B(), B({ symbol: 'GONE', date: '2023-05-01' }), B({ symbol: 'GONE', type: 'sell', date: '2025-06-01' }), B({ symbol: 'SHARE' })];
  const isFund = (s) => s === 'WORLD' || s === 'GONE';
  const syms = (y, o) => TV.worksheetFunds(txs, Object.assign({ year: y, isFund, fundTypes: {}, records: {}, portfolio: [{ symbol: 'WORLD' }, { symbol: 'SHARE' }] }, o)).map((r) => r.symbol).join();
  ok('a fund sold in 2025 can still be entered for 2024', syms(2024) === 'GONE,WORLD', syms(2024));
  ok('in the year of its sale it is listed too (its type decides the Teilfreistellung)', syms(2025) === 'GONE,WORLD', syms(2025));
  ok('afterwards it is not', syms(2026) === 'WORLD', syms(2026));
  ok('a saved amount keeps the row', syms(2026, { records: { GONE: { 2026: 5 } } }) === 'GONE,WORLD');
  ok('years: every year from the first booking on, also without bookings', TV.taxYears([B({ date: '2022-03-01' }), B({ date: '2024-03-01' })], 2026).join() === '2026,2025,2024,2023,2022', TV.taxYears([B({ date: '2022-03-01' }), B({ date: '2024-03-01' })], 2026));
  ok('years: a mistyped date does not add centuries', TV.taxYears([B({ date: '0202-03-01' }), B({ date: '2025-01-01' })], 2026).join() === '2026,2025');
});

console.log('Basiszins:');
run('rate', () => {
  ok('published year', near(GT.basiszinsInfo(2026).rate, 0.032) && GT.basiszinsInfo(2026).source === 'bmf');
  ok('own value wins', near(GT.basiszinsInfo(2027, { 2027: 0.03 }).rate, 0.03) && GT.basiszinsInfo(2027, { 2027: 0.03 }).source === 'user');
  ok('not published yet: no rate', GT.basiszinsInfo(2027).rate === null && GT.basiszinsInfo(2027).source === 'unknown');
  ok('before 2018 there was no Vorabpauschale: 0', GT.basiszinsInfo(2017).rate === 0);
  const f = VF.forecast([B()], Object.assign({}, base, { asOf: '2027-03-10', priceHistory: { WORLD: hist([['2026-12-30', 100]]) } }));
  ok('the forecast for 2027 says the rate is missing instead of using 3.20 %', f.year === 2027 && f.basiszins === null && f.rows[0].missing === 'rate' && f.rows[0].vorabpauschale === 0, f);
});

console.log('date:');
ok('deemed received on Monday 4 January 2027 (BMF 13.1.2026): 2 January is a Saturday', VF.firstWorkingDay(2027) === '2027-01-04', VF.firstWorkingDay(2027));
ok('2026: Friday 2 January; 2028: Monday 3 January', VF.firstWorkingDay(2026) === '2026-01-02' && VF.firstWorkingDay(2028) === '2028-01-03');

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
