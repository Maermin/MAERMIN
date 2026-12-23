// Quality audit 2026-12-23, import (B-14, B-15, B-18, B-23): exponents, signs,
// the number format of the quick Import dialog, impossible dates.
// Run: node test/quality-import-numbers.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail) : ''))); }
const near = (a, b) => Math.abs(a - b) <= 1e-12 + Math.abs(b) * 1e-9;
const IM = require('../import-mapping.js');

console.log('numbers with an exponent:');
ok('"1.5E-05" → 0.000015', near(IM.parseNumber('1.5E-05'), 0.000015), IM.parseNumber('1.5E-05'));
ok('"1,5E-05" → 0.000015', near(IM.parseNumber('1,5E-05'), 0.000015));
ok('"1.234E-05" with a German file → 0.00001234', near(IM.parseNumber('1.234E-05', 'de'), 0.00001234));
ok('"1E3" → 1000', near(IM.parseNumber('1E3'), 1000));
ok('"-2e-8" → -0.00000002', near(IM.parseNumber('-2e-8'), -2e-8));
ok('a currency code is still noise: "12.50 EUR" → 12.5', near(IM.parseNumber('12.50 EUR'), 12.5));
ok('"EUR 12.50" → 12.5', near(IM.parseNumber('EUR 12.50'), 12.5));

console.log('signs:');
ok('"1.234,56-" → -1234.56', near(IM.parseNumber('1.234,56-'), -1234.56));
ok('typographic minus "−5,00" → -5', near(IM.parseNumber('−5,00'), -5));
ok('minus after a currency sign "€ -5,00" → -5', near(IM.parseNumber('€ -5,00'), -5));

console.log('impossible dates are refused:');
ok('31.02.2026 → null', IM.parseDate('31.02.2026') === null, IM.parseDate('31.02.2026'));
ok('2026-02-30 → null', IM.parseDate('2026-02-30') === null);
ok('2026-13-01 → null', IM.parseDate('2026-13-01') === null);
ok('an Excel day number is not a year: 46022 → null', IM.parseDate('46022') === null, IM.parseDate('46022'));
ok('29.02.2024 stays', IM.parseDate('29.02.2024') === '2024-02-29');

console.log('the quick Import dialog reads the file format like the wizard:');
const de = 'date;type;symbol;quantity;price;currency;category\n01.02.2026;buy;BTC;12,345;1.500;EUR;crypto\n02.02.2026;buy;BTC;1,5;99,50;EUR;crypto';
const q = IM.quickCSV(de, { currency: 'EUR' }).transactions, w = IM.preview(de, {}).transactions;
ok('"12,345" → 12.345 and "1.500" → 1500', q.length === 2 && near(q[0].quantity, 12.345) && near(q[0].price, 1500), q[0]);
ok('same quantities and prices as the wizard', q.every((t, i) => near(t.quantity, w[i].quantity) && near(t.price, w[i].price)));
const us = IM.quickCSV('date,type,symbol,quantity,price,currency,category\n2026-02-01,buy,BTC,"1,234",1.50,USD,crypto', {}).transactions[0];
ok('a US file keeps its thousands comma', near(us.quantity, 1234) && near(us.price, 1.5), us);

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
