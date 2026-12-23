// The Vorabpauschale credit on a sale follows each lot's twelfths.
// Run: node test/vap-credit.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, info) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.error('  ✗ ' + name + (info !== undefined ? ' -- ' + JSON.stringify(info) : '')); }
}
const near = (a, b) => Math.abs(a - b) < 0.005;
const TR = require('../tax-report-builder.js');
console.log('tax: Vorabpauschale credit per lot');

// 10 units from 2023 (12/12) and 10 from July 2024 (6/12): 120 = 80 + 40
const buy = (id, date) => ({ id, type: 'buy', category: 'stocks', symbol: 'VWCE', quantity: 10, price: 100, currency: 'EUR', date });
const fund = [buy('1', '2023-01-10'), buy('2', '2024-07-10')];
const credit = (d, rec) => TR.vapCreditForLot(fund, { VWCE: rec }, Object.assign({ symbol: 'VWCE', quantity: 10, disposalDate: '2025-03-01' }, d));
const oldLot = credit({ acquisitionDate: '2023-01-10' }, { 2024: 120 }), newLot = credit({ acquisitionDate: '2024-07-10' }, { 2024: 120 });
ok('the older lot is credited 80 of 120', near(oldLot, 80), oldLot);
ok('the lot bought in July 40', near(newLot, 40), newLot);
ok('together exactly the recorded amount', near(oldLot + newLot, 120));
ok('half a lot gets half', near(credit({ acquisitionDate: '2024-07-10', quantity: 5 }, { 2024: 120 }), 20));
ok('in later years both count the same', near(credit({ acquisitionDate: '2024-07-10', disposalDate: '2026-03-01' }, { 2025: 120 }), 60));

console.log('\n  ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
