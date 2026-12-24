// Annual report (F-06). Run: node test/annual-report.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail) : ''))); }
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 1e-6;
const AR = require('../annual-report.js');
const VP = require('../value-path.js');
const RF = require('../return-figures.js');
const L = require('../ledger.js');
const HD = require('../heatmap-drilldown.js');

const T = (o) => Object.assign({ category: 'stocks', currency: 'EUR', portfolioId: 'default', fees: 0 }, o);
const txs = [
  T({ id: 'a', type: 'buy', symbol: 'AAA', symbolName: 'Alpha AG', quantity: 10, price: 100, date: '2025-03-03' }),
  T({ id: 'b', type: 'buy', symbol: 'BBB', quantity: 10, price: 50, date: '2025-03-03' }),
  T({ id: 'o', type: 'buy', symbol: 'OLD', quantity: 1, price: 10, date: '2025-03-03' }),
  T({ id: 'p', type: 'sell', symbol: 'OLD', quantity: 1, price: 12, date: '2025-06-02' }),
  T({ id: 'c', type: 'buy', symbol: 'AAA', quantity: 5, price: 120, date: '2026-02-02', fees: 2 }),
  T({ id: 'd', type: 'dividend', symbol: 'AAA', quantity: 15, price: 2, withholdingTax: 3, date: '2026-05-04' }),
  T({ id: 'e', type: 'sell', symbol: 'BBB', quantity: 4, price: 60, date: '2026-06-01', fees: 1 }),
  T({ id: 'f', type: 'buy', symbol: 'NOPX', quantity: 1, price: 40, date: '2026-06-01' }),
  T({ id: 'g', type: 'interest', symbol: 'BBB', quantity: 0, price: 0, amount: 7, date: '2026-07-01' }),
  T({ id: 'h', type: 'interest', category: 'cash', source: 'interest-accrual', symbol: 'Bank', amount: 99, date: '2026-07-01' })
];
const series = {
  'stocks|AAA': { closes: [['2025-03-03', 100], ['2025-12-30', 110], ['2026-02-02', 120], ['2026-05-04', 125], ['2026-06-01', 125], ['2026-12-30', 130]] },
  'stocks|BBB': { closes: [['2025-03-03', 50], ['2025-12-30', 55], ['2026-02-02', 55], ['2026-06-01', 60], ['2026-07-01', 60], ['2026-12-30', 50]] },
  'stocks|OLD': { closes: [['2025-03-03', 10], ['2025-06-02', 12]] }
};
const today = '2027-01-15';
const figures = (list, asOf) => RF.compute(list, { securitiesValueEUR: 0, exchangeRate: 0.9, today: asOf });
const path = (list, o) => VP.build(list, series, Object.assign({ today, exchangeRate: 0.9 }, o));
const input = (year, list, o) => Object.assign({ year, today, transactions: list, figures, exchangeRate: 0.9, path: path(list), pathOf: (only) => path(list, { only }) }, o);

console.log('a full year, by hand:');
const r = AR.build(input(2026, txs));
// start 10 × 110 + 10 × 55; end 15 × 130 + 6 × 50
ok('value at the start and the end', near(r.value.start, 1650) && near(r.value.end, 2250), r.value);
// + 602 bought − 27 dividend − 239 sold − 7 interest
ok('money added: purchases less sales and payouts', near(r.value.netFlow, 602 - 27 - 239 - 7), r.value);
ok('gain = end − start − money added', near(r.value.gain, 2250 - 1650 - 329), r.value);
const h = (s) => r.holdings.find((x) => x.symbol === s);
ok('gain per holding: AAA', near(h('AAA').gain, 1950 - 1100 - 602 + 27), h('AAA'));
ok('gain per holding: BBB', near(h('BBB').gain, 300 - 550 + 239 + 7), h('BBB'));
ok('the holdings add up to the total, no rest row', near(r.holdings.reduce((s, x) => s + x.gain, 0), r.value.gain) && r.other === null, r.other);
ok('shares add up to 100 %, largest first', near(r.holdings.reduce((s, x) => s + x.weight, 0), 1) && r.holdings[0].symbol === 'AAA');
ok('a holding sold the year before is not listed', !h('OLD'));
ok('the return equals the year cell of the returns heatmap', near(r.value.ret, HD.detail(path(txs).points, txs, HD.periodOf('y', 2026)).ret));
ok('the months compound to the return of the year', near(r.months.reduce((g, m) => g * (1 + m.ret), 1) - 1, r.value.ret), r.months);
ok('the chart starts at the old year-end and ends in the year', r.points[0].d === '2025-12-31' && near(r.points[0].v, 1650) && r.points[r.points.length - 1].d === '2026-12-30');
ok('sales: proceeds after fees, FIFO cost, gain', r.sales.length === 1 && near(r.sales[0].proceeds, 239) && near(r.sales[0].cost, 200) && near(r.sales[0].realized, 39) && near(r.flows.realized, 39), r.sales);
ok('income per payer, before and after withholding', r.income.length === 2 && near(r.income[0].gross, 30) && near(r.income[0].net, 27) && r.income[1].kind === 'interest' && near(r.income[1].net, 7) && near(r.incomeNet, 34), r.income);
ok('interest of a bank account outside the portfolio stays out', !r.income.some((x) => x.symbol === 'BANK'));
ok('a holding without a price history is named, not estimated', r.missing.join() === 'NOPX' && !h('NOPX'), r.missing);
ok('names of the holdings', h('AAA').name === 'Alpha AG' && h('BBB').name === '');

console.log('other years:');
const first = AR.build(input(2025, txs));
ok('first year: starts with nothing', first.value.startsInside && first.value.start === 0 && near(first.value.end, 1650), first.value);
ok('first year: a later holding without prices is not named', first.missing.length === 0, first.missing);
const now = AR.build(input(2026, txs, { today: '2026-06-01', path: path(txs, { today: '2026-06-01' }), pathOf: (only) => path(txs, { today: '2026-06-01', only }) }));
ok('a running year stops today', now.partial && now.asOf === '2026-06-01' && now.months.map((m) => m.month).join() === '1,4,5' && now.income.length === 1 && near(now.value.end, 15 * 125 + 6 * 60), now.value);

console.log('without a value history:');
const bare = AR.build(input(2026, txs, { path: null }));
ok('no value, no return, the bookings stay', bare.value === null && bare.months.length === 0 && bare.holdings.length === 0 && bare.sales.length === 1 && near(bare.flows.invested, r.flows.invested));
ok('every holding of the year is named as missing', bare.missing.slice().sort().join() === 'AAA,BBB,NOPX', bare.missing);
ok('no transactions: no report without a year', AR.build({ year: null, transactions: [], figures }) === null);

console.log('with cash:');
const ct = txs.filter((t) => t.id !== 'f').concat([T({ id: 'x', type: 'deposit', category: 'cashflow', amount: 5000, date: '2025-03-03' }), T({ id: 'y', type: 'fee', category: 'cashflow', amount: 20, date: '2026-03-02' })]);
const clearing = L.clearingBalance(ct, 'default', { exchangeRate: 0.9 });
const c = AR.build(input(2026, ct, { path: path(ct, { clearing }) }));
ok('cash is part of the value', near(c.value.end - c.value.start, 600 + clearing.balanceEUR - L.clearingBalance(ct.filter((t) => t.date < '2026'), 'default', { exchangeRate: 0.9 }).balanceEUR), c.value);
ok('an account fee has its own row, so the table still adds up', near(c.other, -20) && near(c.holdings.reduce((s, x) => s + x.gain, 0) + c.other, c.value.gain), c.other);

console.log('PDF letters:');
ok('minus sign and narrow spaces become signs the font has', AR._latin('\u22125\u202f%') === '-5\u00a0%');
ok('a name the font cannot show is left out', AR._latin('任天堂') === '' && AR._latin('Münchener Rück €') === 'Münchener Rück €');
ok('a symbol keeps the signs the font has', AR._plain('★ KARAMBIT | FADE') === 'KARAMBIT | FADE' && AR._plain('任') === '?');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
