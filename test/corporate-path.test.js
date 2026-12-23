// Mergers, symbol changes and spin-offs in the daily value path, the value
// attribution and the close history that is fetched for them.
// Run: node test/corporate-path.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, info) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.error('  ✗ ' + name + (info !== undefined ? ' -- ' + JSON.stringify(info) : '')); }
}
const near = (a, b, e) => a !== null && a !== undefined && Math.abs(a - b) <= (e || 1e-9);
const CA = require('../corporate-actions.js'), VP = require('../value-path.js'), VA = require('../value-attribution.js');
const CH = require('../close-history.js');
const tx = (id, type, symbol, date, quantity, price, x) => Object.assign({ id, type, category: 'stocks', symbol, quantity, price, fees: 0, currency: 'EUR', date, portfolioId: 'p1' }, x || {});
const closes = (o) => ({ closes: Object.keys(o).sort().map((d) => [d, o[d]]), cur: 'EUR' });
const T = '2025-05-02';
const run = (txs, series, events, x) => VP.build(txs, series, Object.assign({ today: T, exchangeRate: 0.9, events: { events } }, x || {}));
const at = (p, d) => { const x = p.points.filter((y) => y.d <= d).pop(); return x && x.v; };
console.log('corporate-path:');

const merger = { kind: 'merger', category: 'stocks', symbol: 'OLD', newSymbol: 'NEW', date: '2025-03-03', num: 1, den: 2 };
const OLD = closes({ '2025-01-02': 100, '2025-02-03': 110, '2025-02-28': 110 });
const NEW = closes({ '2025-01-02': 150, '2025-02-28': 220, '2025-03-03': 220, '2025-04-01': 260, '2025-05-02': 300 });
const buy = [tx(1, 'buy', 'OLD', '2025-01-02', 10, 100)];

// 10 OLD at 100 become 5 NEW at 300: 1,000 -> 1,500
let p = run(buy, { 'stocks|OLD': OLD, 'stocks|NEW': NEW }, [merger]);
ok('merger: +50 % by hand, 1,500 at the end', near(p.twr, 0.5) && near(at(p, T), 1500), [p.twr, at(p, T)]);
ok('before the merger the old share counts at its own price', near(at(p, '2025-02-03'), 1100), at(p, '2025-02-03'));
ok('no holding is reported missing or carried', p.missing.length === 0 && p.carried.length === 0, p);
p = run(buy, { 'stocks|NEW': NEW }, [merger]);
ok('without closes of the old share: cost until the merger, named as carried, same total', near(p.twr, 0.5) && near(at(p, '2025-02-28'), 1000) && p.carried.length === 1, [p.twr, p.points, p.carried]);
p = run(buy, { 'stocks|OLD': OLD }, [merger]);
ok('without closes of the new share the holding is named as missing, not frozen', p.twr === null && p.missing.some((m) => m.symbol === 'NEW'), p);
p = run(buy, { 'stocks|OLD': OLD, 'stocks|NEW': NEW }, [Object.assign({ cashPerShare: 10 }, merger)]);
ok('cash from the merger counts as income: 1100 -> 1100 + 100, then 1500', near(p.twr, 1.1 * (1200 / 1100) * (1500 / 1100) - 1), p.twr);
p = run(buy.concat(tx(2, 'sell', 'NEW', '2025-04-01', 2, 260)), { 'stocks|OLD': OLD, 'stocks|NEW': NEW }, [merger]);
ok('a sale after the merger takes the new shares', near(at(p, T), 900) && near(p.twr, 0.5), [at(p, T), p.twr]);

// symbol change, then a 2:1 split of the new symbol (its closes are split-adjusted)
const ren = { kind: 'symbol_change', category: 'stocks', symbol: 'OLD', newSymbol: 'NEW', date: '2025-03-03' };
const splits = { version: 1, actions: [{ kind: 'split', category: 'stocks', symbol: 'NEW', date: '2025-04-01', num: 2, den: 1 }] };
const NEWs = closes({ '2025-03-03': 60, '2025-04-01': 65, '2025-05-02': 70 });
p = run(buy, { 'stocks|OLD': OLD, 'stocks|NEW': NEWs }, [ren], { events: { events: [ren], actions: splits.actions }, splits: { 'stocks|NEW': [{ date: '2025-04-01', num: 2, den: 1 }] } });
ok('symbol change and a later split: 1,000 -> 1,100 -> 1,400, split counted once', near(at(p, '2025-02-03'), 1100) && near(at(p, T), 1400) && near(p.twr, 0.4), [at(p, '2025-02-03'), at(p, T), p.twr]);
p = run(buy, { 'stocks|NEW': closes({ '2025-01-02': 100, '2025-02-03': 110, '2025-05-02': 120 }) }, [ren]);
ok('symbol change: the source files the old days under the new symbol', near(at(p, '2025-02-03'), 1100) && near(p.twr, 0.2) && !p.carried.length, [at(p, '2025-02-03'), p.twr]);

// spin-off: 1 child per 2, 20 % of the value. Parent 110 -> 88, child 44
const spin = { kind: 'spinoff', category: 'stocks', symbol: 'PAR', newSymbol: 'KID', date: '2025-03-03', num: 1, den: 2, costShare: 0.2 };
const PAR = closes({ '2025-01-02': 100, '2025-02-03': 110, '2025-03-03': 88, '2025-05-02': 96 });
const KID = closes({ '2025-03-03': 44, '2025-05-02': 48 });
const par = [tx(1, 'buy', 'PAR', '2025-01-02', 10, 100), tx(2, 'sell', 'PAR', '2025-02-03', 4, 110)];
p = run(par.slice(0, 1), { 'stocks|PAR': PAR, 'stocks|KID': KID }, [spin]);
ok('spin-off: no jump on the day, 1,000 -> 1,100 -> 1,100 -> 1,200', near(at(p, '2025-02-03'), 1100) && near(at(p, '2025-03-03'), 1100) && near(at(p, T), 1200) && near(p.twr, 0.2), p.points);
p = run(par, { 'stocks|PAR': PAR, 'stocks|KID': KID }, [spin]);
ok('spin-off after a partial sale: flows and value stay whole', near(at(p, '2025-01-31'), 1000) && near(at(p, T), 720) && near(p.twr, 0.2), p.points);
p = run(par.slice(0, 1), { 'stocks|PAR': PAR }, [spin]);
ok('spin-off without closes of the child: named as missing, no loss booked', p.missing.some((m) => m.symbol === 'KID') && near(p.twr, 0.2), [p.twr, p.missing]);

// clearing account: cash 0 after the buy
const L = require('../ledger.js');
const cash = [tx(9, 'deposit', '', '2025-01-02', 0, 0, { category: 'cashflow', amount: 1000 })].concat(buy);
p = run(cash, { 'stocks|OLD': OLD, 'stocks|NEW': NEW }, [merger], { clearing: L.clearingBalance(cash, 'p1', {}) });
ok('with a clearing account: same return', near(p.twr, 0.5) && near(at(p, T), 1500), [p.twr, p.points]);

// ... and with cash from the merger on that account
const paid = Object.assign({ cashPerShare: 10 }, merger);
const withCash = CA.adjust(cash, { actions: [] }, { events: [paid] }).filter((t) => t.caEventId && t.type === 'dividend');
const acct = L.clearingBalance(cash.concat(withCash), 'p1', {});
p = run(cash, { 'stocks|OLD': OLD, 'stocks|NEW': NEW }, [paid], { clearing: acct });
ok('cash from the merger is in the value: 1,500 + 100', near(at(p, T), 1600) && near(p.twr, 0.6), [at(p, T), p.twr]);

// one holding: only the rows that end up in it
p = run(par.slice(0, 1).concat(buy), { 'stocks|PAR': PAR, 'stocks|KID': KID, 'stocks|OLD': OLD, 'stocks|NEW': NEW }, [merger, spin], { only: 'stocks|NEW' });
ok('only: the path of one holding, with its days as the old share', near(at(p, T), 1500) && near(p.twr, 0.5), p.points);

// attribution
let a = VA.compute(buy, { 'stocks|OLD': OLD, 'stocks|NEW': NEW }, { today: T, exchangeRate: 0.9, events: { events: [merger] } });
ok('attribution: 1,000 in, +500 unrealised, nothing unexplained', a && near(a.endValue, 1500) && near(a.parts.moneyIn, 1000) && near(a.parts.unrealized, 500) && near(a.parts.residual, 0) && !a.missing.length, a);

// no events: untouched
const plain = run(buy, { 'stocks|OLD': OLD }, []);
ok('without events nothing changes', JSON.stringify(plain) === JSON.stringify(VP.build(buy, { 'stocks|OLD': OLD }, { today: T, exchangeRate: 0.9 })));

// the history of the new share is fetched back to the first purchase
const need = CH.need(CA.withSuccessors(buy, { actions: [] }, { events: [merger] }));
ok('close history: both symbols are asked for, the new one from the first purchase', need['stocks|OLD'] && need['stocks|NEW'] && need['stocks|NEW'].first === '2025-01-02', need);
ok('without events the same list comes back', CA.withSuccessors(buy, { actions: [] }, { events: [] }) === buy);

console.log('\n  ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
