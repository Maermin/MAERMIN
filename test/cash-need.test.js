// "I need 20,000 €" (MaerminCashNeed): the sales that raise an amount after
// tax, checked against the real tax report. Run: node test/cash-need.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, info) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (info !== undefined ? ' -> ' + JSON.stringify(info).slice(0, 500) : ''))); }
const near = (a, b, e) => Math.abs(a - b) < (e || 0.02);

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const GT = require('../tax-calculation-engine.js').GermanTax;
const REPORT = require('../tax-report-builder.js');
const CN = require('../cash-need.js');
const RATE = 0.25 * 1.055;

const opts = (extra) => Object.assign({ baseCurrency: 'EUR', exchangeRate: 1, germanTax: GT, dividendEvents: [],
  taxSettings: { abgeltungRate: 0.25, soli: true, kirchensteuer: 0, freistellungsauftrag: 0, cryptoExemption: true },
  sparerpauschbetrag: 1000, taxOverrides: {}, vapRecords: {}, fundTypes: {}, lossCarryState: { version: 1, opening: {} }, isFund: () => false }, extra || {});
const buy = (symbol, quantity, price, date, category, extra) => Object.assign({ type: 'buy', category: category || 'stocks', symbol, quantity, price, currency: 'EUR', date }, extra);
const run = (txs, amount, date, prices, more, extra) => CN.plan(txs, Object.assign({ amount, date, today: '2026-06-01', prices }, more), opts(extra), { build: REPORT.build });
const qty = (way, symbol, date) => way.sales.filter((s) => s.symbol === symbol && (!date || s.date === date)).reduce((n, s) => n + s.quantity, 0);

console.log('cash-need:');
ok('"20.000", "20,000", "20 000 €" and "20000" are twenty thousand', ['20.000', '20,000', '20 000 €', '20000'].every((x) => CN.parseAmount(x) === 20000));
ok('"1.234.567" and "1.500,50" and "99,5" are read too', CN.parseAmount('1.234.567') === 1234567 && CN.parseAmount('1.500,50') === 1500.5 && CN.parseAmount('99,5') === 99.5);
ok('text is no amount', isNaN(CN.parseAmount('abc')) && isNaN(CN.parseAmount('')));

// GAIN doubled, FLAT did not move, COIN is tax-free after a year
const book = [buy('GAIN', 100, 100, '2024-01-10'), buy('FLAT', 100, 100, '2024-01-10'), buy('COIN', 1, 5000, '2024-01-10', 'crypto')];
const px = { GAIN: 200, FLAT: 100, COIN: 20000 };
let r = run(book, 10000, '2026-06-01', px);
ok('least tax: what costs no tax goes first', near(r.leastTax.tax, 0) && qty(r.leastTax, 'GAIN') === 0 && near(r.leastTax.net, 10000), r.leastTax);
ok('same mix: the same share of every holding', near(qty(r.sameMix, 'GAIN') / 100, qty(r.sameMix, 'COIN'), 0.011) && near(qty(r.sameMix, 'FLAT') / 100, qty(r.sameMix, 'COIN'), 0.011), r.sameMix);
ok('both leave at least the amount, and not a share more than needed', r.sameMix.net >= 10000 - 0.01 && r.sameMix.net < 10200, r.sameMix.net);
ok('the least-tax way is never dearer than the same mix', r.leastTax.tax <= r.sameMix.tax + 0.01);

// the tax shown is the report's
const only = [buy('GAIN', 1000, 100, '2024-01-10')];
r = run(only, 30000, '2026-06-01', px);
const sold = qty(r.leastTax, 'GAIN');
ok('one holding at a gain: tax on the gain above the allowance, by hand', near(r.leastTax.tax, (sold * 100 - 1000) * RATE) && near(r.leastTax.net, sold * 200 - r.leastTax.tax), r.leastTax);
ok('one share less would not be enough', (sold - 1) * 200 - ((sold - 1) * 100 - 1000) * RATE < 30000 && r.leastTax.net >= 30000 - 0.01, sold);
ok('whole shares stay whole', sold === Math.round(sold));

// turn of the year
r = run(only, 5000, '2027-01-15', px, { today: '2026-12-20' });
ok('needed in January: 2,600 of gain less two allowances of 1,000', qty(r.leastTax, 'GAIN') === 26 && near(r.leastTax.tax, 600 * RATE) && near(r.leastTax.net, 5200 - 600 * RATE), r.leastTax);
const both = run(only, 4000, '2027-01-15', px, { today: '2026-12-20' }).leastTax;
ok('2,000 of gain: 1,000 in each year', near(both.tax, 0) && qty(both, 'GAIN', '2026-12-20') === 10 && qty(both, 'GAIN', '2027-01-15') === 10, both);
ok('in one year the same amount costs tax', run(only, 4000, '2026-12-20', px, { today: '2026-12-20' }).leastTax.tax > 200);
const young = [buy('COIN', 1, 5000, '2026-01-05', 'crypto')];
r = run(young, 10000, '2027-01-15', px, { today: '2026-12-20' });
ok('a coin that turns tax-free before the date is sold on the date', near(r.leastTax.tax, 0) && qty(r.leastTax, 'COIN', '2026-12-20') === 0, r.leastTax);
ok('sold today it would be taxed', run(young, 10000, '2026-12-20', px, { today: '2026-12-20' }).leastTax.tax > 1000);

// FIFO inside one holding: the cheap lot is behind a dear one
const lots = [buy('MIX', 10, 100, '2020-01-10'), buy('MIX', 90, 200, '2024-01-10'), buy('MID', 100, 150, '2024-01-10')];
r = run(lots, 20000, '2026-06-01', { MIX: 200, MID: 200 }, {}, { sparerpauschbetrag: 0 });
ok('an old lot at a gain is worth passing to reach the flat ones behind it', qty(r.leastTax, 'MIX') === 100 && qty(r.leastTax, 'MID') === 2 && near(r.leastTax.tax, 1100 * RATE), r.leastTax);

// short-term coins: under the 1,000 Freigrenze they cost nothing
r = run([buy('COIN', 6, 700, '2026-03-05', 'crypto'), buy('GAIN', 100, 100, '2024-01-10')], 4000, '2026-06-01', { COIN: 1000, GAIN: 200 });
ok('short-term coins up to the Freigrenze plus shares within the allowance', near(r.leastTax.tax, 0) && qty(r.leastTax, 'COIN') * 300 < 1000 && qty(r.leastTax, 'COIN') > 1.9 && qty(r.leastTax, 'GAIN') <= 10 && r.leastTax.sales.length === 2, r.leastTax);

// losses: shown, never counted as money received
const loss = [buy('DOWN', 100, 300, '2024-01-10'), { type: 'interest', category: 'cash', symbol: 'Bank', amount: 5000, currency: 'EUR', date: '2026-03-01' }];
r = run(loss, 5000, '2026-06-01', { DOWN: 100 });
ok('a tax saving is not counted as money received', r.leastTax.tax <= 0 && r.leastTax.net === r.leastTax.proceeds, r.leastTax);

// what is left out
r = run(book, 10000, '2026-06-01', px, { exclude: ['stocks|FLAT', 'crypto|COIN'] });
ok('a holding left out is not sold', r.leastTax.sales.every((s) => s.symbol === 'GAIN') && r.sameMix.sales.every((s) => s.symbol === 'GAIN'));
r = run(book, 10000, '2026-06-01', { GAIN: 200, COIN: 20000 });
ok('a holding without a price is named, not guessed', r.noPrice.join() === 'FLAT' && qty(r.leastTax, 'FLAT') === 0);
r = run(book, 1000, '2026-06-01', px, { isPriced: (s) => s !== 'FLAT' });
ok('a price that is only the purchase price does not count', r.noPrice.join() === 'FLAT' && qty(r.leastTax, 'FLAT') === 0);
r = run([buy('KNIFE', 1, 100, '2024-01-01', 'skins')], 50, '2026-06-01', { KNIFE: 100 });
ok('skins are not offered', r.error === 'nothing');

// limits
r = run(book, 1e6, '2026-06-01', px);
ok('not enough: says how much there would be after tax', r.error === 'short' && r.most > 45000 && r.most < 50000, r);
ok('no amount, a date in the past, a date after next year', run(book, 0, '2026-06-01', px).error === 'invalid' && run(book, 5, '2026-05-01', px).error === 'invalid' && run(book, 5, '2028-01-01', px).error === 'tooFar');

// separate depots: each its own FIFO pool
const dep = [buy('GAIN', 10, 50, '2020-01-10', 'stocks', { portfolioId: 'a' }), buy('GAIN', 10, 200, '2025-01-10', 'stocks', { portfolioId: 'b' })];
r = run(dep, 2000, '2026-06-01', px, {}, { separateDepots: ['b'], sparerpauschbetrag: 0 });
ok('a separate depot is sold on its own: the flat shares there cost no tax', near(r.leastTax.tax, 0) && r.leastTax.sales.length === 1 && r.leastTax.sales[0].portfolioId === 'b', r.leastTax);

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
