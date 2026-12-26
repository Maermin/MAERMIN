// Accrued interest of a bond is paid on top of the price and received on top of
// a sale. The money moved per month and the bookings export have to have it.
// Run: node test/accrued-interest.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail) : ''))); }
const near = (a, b) => Math.abs(a - b) < 0.005;
const HR = require('../holding-returns.js'), IT = require('../investment-timeline.js'), ST = require('../statements.js');

const TX = [
  { id: 'b', type: 'buy', category: 'bonds', symbol: 'BUND', quantity: 10000, price: 0.98, fees: 5, accruedInterest: 120, currency: 'EUR', date: '2025-02-10' },
  { id: 's', type: 'sell', category: 'bonds', symbol: 'BUND', quantity: 5000, price: 1, fees: 5, accruedInterest: 40, currency: 'EUR', date: '2025-05-12' },
  { id: 'k', type: 'buy', category: 'stocks', symbol: 'KO', quantity: 10, price: 60, fees: 1, accruedInterest: 99, currency: 'EUR', date: '2025-05-20' }
];
const month = (ym) => HR.capitalFlow(TX, { today: '2025-06-01' }).months.find((m) => m.ym === ym);
ok('money per month: a bond buy costs price, fees and accrued interest', near(month('2025-02').buys, 9925), month('2025-02'));
ok('a sale brings price and accrued interest less fees', near(month('2025-05').sells, 5035), month('2025-05'));
ok('only bonds have it', near(month('2025-05').buys, 601));
ok('the investment calendar shows the same', near(IT.calendar(TX, { today: '2025-06-01' }).years[0].total, 10526));

const acc = { bank: '1200', securities: '1500', interest: '2650', fees: '4970' };
const rows = ST.datevRows(TX, { year: 2025, exchangeRate: 1, accounts: acc });
const bank = (id) => rows.filter((r) => r.beleg === id).reduce((s, r) => s + (r.konto === '1200' ? r.amount : -r.amount), 0);
ok('export: the bank moves by the full amount of the buy', near(bank('b'), -9925), rows);
ok('export: and of the sale', near(bank('s'), 5035), rows);
ok('export: accrued interest goes to the interest account, not into the cost of the bond',
  rows.some((r) => r.beleg === 'b' && r.konto === '2650' && r.gegenkonto === '1200' && near(r.amount, 120)) && rows.some((r) => r.beleg === 's' && r.konto === '1200' && r.gegenkonto === '2650' && near(r.amount, 40)) &&
  rows.some((r) => r.beleg === 'b' && r.konto === '1500' && near(r.amount, 9805)), rows);
ok('export: a share has one row', rows.filter((r) => r.beleg === 'k').length === 1);
ok('export: the interest account is asked for when it is missing', ST.datevRows(TX, { year: 2025, exchangeRate: 1, accounts: {} }).missingAccounts.includes('interest'));

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
