// Austria: what coins received for nothing cost (§ 27b (2) EStG). Staking
// rewards and airdrops are not taxed on receipt, their cost is 0; mining and
// lending are income on receipt, there the value is the cost.
// Run: node test/at-crypto-cost.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, d) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (d !== undefined ? '  — ' + JSON.stringify(d) : ''))); }
const near = (a, b) => Math.abs(a - b) < 0.005;
const AT = require('../at-tax.js'), IM = require('../import-mapping.js'), M = require('../metrics.js');
const HEAD = '"Type","Buy","Cur.","Value in EUR","Sell","Cur.","Value in EUR","Fee","Cur.","Value in EUR","Exchange","Comment","Date"';
const got = (type, date) => IM.parseCoinTracking([HEAD, `"${type}","2","ETH","4000","","","","0","","0","X","","${date} 10:00"`].join('\n'), {}).transactions;
const sell = (sym, o) => Object.assign({ id: 's', type: 'sell', category: 'crypto', symbol: sym, quantity: 2, price: 3000, currency: 'EUR', date: '2025-06-10' }, o);
const gain = (type, date) => { const t = got(type, date); return AT.compute(t.concat(sell(t[0].symbol)), { year: 2025, exchangeRate: 1 }); };

let a = gain('Staking', '2024-03-10');
ok('staking rewards cost nothing: the whole sale is a gain', near(a.gains, 6000) && near(a.tax, 1650), a);
ok('the report says how many receipts have cost 0', a.zeroCost === 1 && AT.reportRows(a, String).some((r) => /1 .*staking/i.test(r[0])), a.zeroCost);
ok('airdrops cost nothing', near(gain('Airdrop', '2024-03-10').gains, 6000));
['Mining', 'Lending Income', 'Masternode', 'Reward / Bonus', 'Income'].forEach((k) => { a = gain(k, '2024-03-10'); ok(k + ' keeps its value as cost', near(a.gains, 2000) && !a.zeroCost, a); });
ok('received before the rule (1 March 2022): unchanged', near(gain('Staking', '2022-02-28').gains, 2000));
ok('received on its first day: cost 0', near(gain('Staking', '2022-03-01').gains, 6000));

const eth = got('Staking', '2024-03-10');
const bought = { id: 'b', type: 'buy', category: 'crypto', symbol: eth[0].symbol, quantity: 2, price: 1000, currency: 'EUR', date: '2024-01-10' };
a = AT.compute([bought].concat(eth, sell(eth[0].symbol)), { year: 2025, exchangeRate: 1 });
ok('they lower the average cost of bought coins: 2 of 4 cost 1,000', near(a.gains, 5000), a);
a = AT.compute(eth.concat(sell(eth[0].symbol, { portfolioId: 'default' }), { id: 'c', type: 'buy', category: 'crypto', symbol: 'btc', quantity: 1, price: 2, currency: eth[0].symbol, date: '2025-06-10' },
  { id: 'd', type: 'sell', category: 'crypto', symbol: 'btc', quantity: 1, price: 7000, currency: 'EUR', date: '2025-07-10' }), { year: 2025, exchangeRate: 1 });
ok('a swap carries the 0 over', near(a.gains, 7000), a);
ok('a note that only mentions staking does not count', near(AT.compute([Object.assign({}, bought, { notes: 'for staking' }), sell(bought.symbol)], { year: 2025, exchangeRate: 1 }).gains, 4000));

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
