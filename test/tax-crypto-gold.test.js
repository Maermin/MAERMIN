// Swaps from CoinTracking (Austria), staking income and Xetra-Gold (Germany).
// Run: node test/tax-crypto-gold.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, info) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.error('  ✗ ' + name + (info !== undefined ? ' -- ' + JSON.stringify(info) : '')); }
}
const near = (a, b) => Math.abs(a - b) < 0.005;
const GT = require('../tax-calculation-engine.js').GermanTax, TR = require('../tax-report-builder.js'), IM = require('../import-mapping.js');
const de = (t, year, o) => TR.build(t, Object.assign({ year, jurisdiction: 'de', germanTax: GT, exchangeRate: 0.85, fundTypes: {}, vapRecords: {}, dividendEvents: [], today: '2026-12-23', sparerpauschbetrag: 0 }, o)).summary;
const at = (t, year) => TR.build(t, { year, jurisdiction: 'at', exchangeRate: 0.85, dividendEvents: [], atFunds: {} }).summary.austrianDetail;
const HEAD = '"Type","Buy","Cur.","Value in EUR","Sell","Cur.","Value in EUR","Fee","Cur.","Value in EUR","Exchange","Comment","Date"';
const ct = (rows) => IM.parseCoinTracking([HEAD].concat(rows).join('\n'), {}).transactions;
const BTC = '"Trade","1","BTC","20000","20000","EUR","20000","0","","0","X","","2023-01-10 10:00"';
const SWAP = '"Trade","10","ETH","50000","1","BTC","50000","0","","0","X","","2025-03-10 10:00"';
console.log('tax: swaps, staking, gold');

// ---- Austria: § 27b (3) Z 2 EStG: coin for coin is no sale, the cost carries over
let t = ct([BTC, SWAP]);
let a = at(t, 2025);
ok('a swap from CoinTracking is not taxed', a.tax === 0 && a.gains === 0 && a.swaps.length === 1, a);
a = at(t.concat({ id: 's', type: 'sell', category: 'crypto', symbol: t[2].symbol, quantity: 10, price: 6000, currency: 'EUR', date: '2025-06-10' }), 2025);
ok('the later sale is taxed on the first cost: 60,000 - 20,000', near(a.gains, 40000) && near(a.tax, 11000), a);
t = ct([BTC, '"Trade","50000","EUR","50000","1","BTC","50000","0","","0","X","","2025-03-10 10:00"', '"Trade","10","ETH","50000","50000","EUR","50000","0","","0","X","","2025-03-10 11:00"']);
ok('a sale to euros and a purchase on the same day stay taxed', near(at(t, 2025).gains, 30000) && !at(t, 2025).possibleSwaps, at(t, 2025));
const old = ct([BTC, SWAP]).map((x) => { const y = Object.assign({}, x); delete y.externalId; return y; });
a = at(old, 2025);
ok('an earlier import without the mark: taxed as before, but named', near(a.gains, 30000) && a.possibleSwaps === 1, a);
const ids = ct([BTC, SWAP]).map((x) => x.externalId).filter(Boolean);
ok('the mark is the same when the file is read again', ids.length === 3 && ids.join() === ct([BTC, SWAP]).map((x) => x.externalId).filter(Boolean).join(), ids);

// ---- Germany: staking is not in the figures, and the report says so
t = ct([BTC, '"Staking","0.4","ETH","1000","","","","0","","0","X","","2025-06-10 10:00"', '"Mining","0.1","ETH","","","","","0","","0","X","","2025-07-10 10:00"', '"Gift/Tip","1","ETH","2500","","","","0","","0","X","","2025-08-10 10:00"']);
let c = de(t, 2025).germanDetail.cryptoIncome;
ok('staking and mining of the year are named with their value, gifts are not', c && c.count === 2 && near(c.value, 1000) && c.noValue === 1, c);
ok('no staking, no notice', !de(ct([BTC]), 2023).germanDetail.cryptoIncome);

// ---- Germany: Xetra-Gold (a claim to physical gold) is a private sale
const gold = (x) => [{ id: '1', type: 'buy', category: 'stocks', symbol: '4GLD.DE', symbolName: 'Xetra-Gold', quantity: 100, price: 60, currency: 'EUR', date: '2025-01-02' },
  Object.assign({ id: '2', type: 'sell', category: 'stocks', symbol: '4GLD.DE', symbolName: 'Xetra-Gold', quantity: 100, price: 80, currency: 'EUR', date: '2026-02-10' }, x)];
let g = de(gold(), 2026).germanDetail;
ok('held for 13 months: tax-free', g.totalTax === 0 && near(g.crypto.exemptLongTermGains, 2000), g);
g = de(gold({ date: '2025-11-10' }), 2025).germanDetail;
ok('held for 10 months: a private sale, not a share gain', near(g.crypto.taxable, 2000) && !(g.shareGains > 0), g);
g = de(gold(), 2026, { taxOverrides: { '4GLD.DE|class': 'capital' } }).germanDetail;
ok('set to capital income by the user: taxed, but not in the share pot', near(g.taxableIncome, 2000) && g.kapInputs.disposals[0].pot === 'other', g.kapInputs.disposals);
g = de(gold().map((x) => Object.assign({}, x, { symbol: 'SAP.DE', symbolName: 'SAP' })), 2026).germanDetail;
ok('a share stays a share', g.kapInputs.disposals[0].pot === 'shares');

console.log('\n  ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
