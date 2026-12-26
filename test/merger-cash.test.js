// Cash received in a merger is not a booking of its own: corporate-actions.js
// adds it to the rows. Every figure about money received has to see it, and the
// return per holding has to follow a merged or renamed holding.
// Run: node test/merger-cash.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail) : ''))); }
const near = (a, b, e) => Math.abs(a - b) < (e || 0.005);
const store = {};
globalThis.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
globalThis.window = { localStorage };
const CA = globalThis.window.MaerminCorporateActions = require('../corporate-actions.js');
const RF = require('../return-figures.js'), HR = require('../holding-returns.js'), DH = require('../dividend-history.js');
const YR = require('../year-review.js'), AR = require('../annual-report.js'), ST = require('../statements.js');

// 100 OLD for 1000, 150 NEW and 1.50 per old share on 2025-01-10, now worth 1200
const TX = [
  { id: '1', type: 'buy', category: 'stocks', symbol: 'OLD', quantity: 100, price: 10, fees: 0, currency: 'EUR', date: '2024-01-10' },
  { id: '2', type: 'dividend', category: 'stocks', symbol: 'OLD', quantity: 100, price: 0.2, fees: 0, currency: 'EUR', date: '2024-06-10' }
];
const MERGER = { kind: 'merger', category: 'stocks', symbol: 'OLD', newSymbol: 'NEW', date: '2025-01-10', num: 3, den: 2, cashPerShare: 1.5, currency: 'EUR' };
const events = (list) => { store.maermin_corporate_events = JSON.stringify({ version: 1, events: list }); };
const opts = { securitiesValueEUR: 1200, exchangeRate: 1, today: '2026-01-10' };

events([]);
const before = RF.compute(TX, opts);
ok('without an event nothing changes', near(before.dividendsGross, 20) && near(before.netReturn, 220) && CA.withCash(TX) === TX && CA.asHoldings(TX) === TX, before);

events([MERGER]);
let f = RF.compute(TX, opts);
ok('dividends received include the cash', near(f.dividendsGross, 170) && near(f.dividendsNet, 170), f.dividendsGross);
ok('proceeds and net return include it', near(f.proceeds, 170) && near(f.netReturn, 370), [f.proceeds, f.netReturn]);
ok('XIRR counts it on its day', f.xirr > before.xirr && f.xirrFlows.some((x) => x.date === '2025-01-10' && near(x.amount, 150)), f.xirrFlows);
f = RF.compute(TX, { ...opts, today: '2024-12-31' });
ok('not before the day of the merger', near(f.dividendsGross, 20), f.dividendsGross);
const hand = TX.concat(CA.adjust(TX).filter((t) => t.caEventId));
ok('rows that already have the cash do not get it twice', near(RF.compute(hand, opts).dividendsGross, 170) && CA.withCash(hand) === hand);
const two = TX.map((t) => ({ ...t, portfolioId: 'a' })).concat(TX.map((t) => ({ ...t, id: t.id + 'b', portfolioId: 'b' })));
ok('each portfolio gets its own', near(RF.compute(two, opts).dividendsGross, 340));

const m = DH.matrix(TX, { today: '2026-01-10' });
ok('dividends per year', near(m.totals[2025], 150) && near(m.grand, 170), m.totals);
ok('it is no regular dividend: growth does not see it', !DH.growth(TX, { today: '2026-01-10' }).payments.some((p) => p.date === '2025-01-10'));

const figures = (txs, asOf) => RF.compute(txs, { securitiesValueEUR: 0, exchangeRate: 1, today: asOf });
const yr = (y) => YR.review({ year: y, transactions: TX, today: '2026-01-10', figures });
ok('year in review: in its year only', near(yr(2025).flows.dividendsNet, 150) && near(yr(2024).flows.dividendsNet, 20) && yr(2025).counts.income === 1, [yr(2025), yr(2024)]);
const ar = AR.build({ year: 2025, today: '2026-01-10', transactions: TX, figures, exchangeRate: 1 });
ok('annual report: listed as income of the new share', near(ar.incomeNet, 150) && ar.income.length === 1 && ar.income[0].symbol === 'NEW', ar.income);
const d = ST.datevRows(TX, { year: 2025, exchangeRate: 1 });
ok('bookings export has the payment', d.length === 1 && near(d[0].amount, 150) && d[0].date === '1001', d);

const irr = (tx) => HR.irr(tx, { today: '2026-01-10', valueOf: (k) => (k === 'stocks|NEW' ? 1200 : 0) });
let h = irr(TX);
ok('return per holding: one holding under its new symbol, with cost, payouts and cash', h.length === 1 && h[0].symbol === 'NEW' && near(h[0].invested, 1000) && near(h[0].returned, 170) && h[0].irr > 0.1, h);
const g = HR.irrBy(TX, { today: '2026-01-10', valueOf: (k) => (k === 'stocks|NEW' ? 1200 : 0) }).classes;
ok('return per class agrees', g.length === 1 && g[0].holdings === 1 && near(g[0].irr, h[0].irr, 1e-9), g);
events([{ kind: 'symbol_change', category: 'stocks', symbol: 'OLD', newSymbol: 'NEW', date: '2025-01-10' }]);
h = irr(TX);
ok('the same for a new symbol', h.length === 1 && h[0].symbol === 'NEW' && near(h[0].invested, 1000) && near(h[0].returned, 20), h);

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
