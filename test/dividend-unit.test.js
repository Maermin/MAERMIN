// Dividends auto-booked before 2026-12-23 carry pounds under the label "pence":
// 100 AZN at 2.40 pounds a year were booked as 2.40 pence. The Data check finds
// them and corrects the unit. Run: node test/dividend-unit.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, info) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (info !== undefined ? ' -> ' + JSON.stringify(info) : ''))); }
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 1e-9;

const store = {};
globalThis.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
globalThis.window = {};
window.MaerminFxHistory = require('../fx-history.js');
const EX = require('../dividend-executor.js');
const DC = require('../data-check.js');
const DU = require('../dividend-unit.js');
const RATES = { EUR: 0.9, GBP: 0.75, ZAR: 18 };
const toEUR = (amount, tx) => window.MaerminFxHistory.txAmountToEUR(amount, tx, 0.9, null, RATES).value;
const find = (txs) => DU.find(txs, { exchangeRate: 0.9, rates: RATES });

// A booking exactly as the app wrote it.
const booked = (id, symbol, perShare, currency, date, shares) => Object.assign(
  EX.buildTransaction({ symbol, date: date || '2026-09-14', shares: shares || 100, perShare, amount: (shares || 100) * perShare, currency }, 'default'), { id });
const buy = (symbol, price, currency, date) => ({ id: 'b-' + symbol + date, type: 'buy', category: 'stocks', symbol, quantity: 100, price, currency, date: date || '2025-01-10', portfolioId: 'default' });

console.log('found:');
{
  const f = find([booked('d1', 'AZN.L', 1.2, 'GBp')]);
  ok('a booking of pounds labelled pence', f.length === 1 && f[0].id === 'd1' && f[0].symbol === 'AZN.L' && f[0].date === '2026-09-14', f);
  ok('old and new amount in pounds: 1.20 and 120.00', f[0] && near(f[0].was, 1.2) && near(f[0].now, 120) && f[0].currency === 'GBP', f);
  ok('with the purchase price in pence', find([buy('AZN.L', 11000, 'GBp'), booked('d1', 'AZN.L', 1.2, 'GBp')]).length === 1);
  ok('with the purchase price in pounds', find([buy('AZN.L', 110, 'GBP'), booked('d1', 'AZN.L', 1.2, 'GBp')]).length === 1);
  ok('with the purchase price in euros', find([buy('AZN.L', 132, 'EUR'), booked('d1', 'AZN.L', 1.2, 'GBp')]).length === 1);
  ok('without an exchange rate for the comparison', DU.find([buy('AZN.L', 132, 'EUR'), booked('d1', 'AZN.L', 1.2, 'GBp')], { exchangeRate: null, rates: {} }).length === 1);
  ok('a high single payment: 9 % of the price once a year', find([buy('HY.L', 100, 'GBp'), booked('d1', 'HY.L', 0.09, 'GBp')]).length === 1);
  ok('a booking moved to the main portfolio', find([Object.assign(booked('d1', 'AZN.L', 1.2, 'GBp'), { source: 'dividend-auto-moved' })]).length === 1);
  ok('other markets quoted in hundredths (South Africa)', (find([booked('d1', 'NPN.JO', 12, 'ZAc')])[0] || {}).currency === 'ZAR');
}

console.log('left alone:');
{
  ok('pounds under pounds (booked since the fix)', find([booked('d1', 'AZN.L', 1.2, 'GBP')]).length === 0);
  ok('euros and dollars', find([booked('d1', 'ALV.DE', 15, 'EUR'), booked('d2', 'KO', 0.5, 'USD')]).length === 0);
  ok('typed in or imported by the user', find([Object.assign(booked('d1', 'AZN.L', 1.2, 'GBp'), { source: undefined })]).length === 0);
  ok('the amount already corrected by hand to pence', find([Object.assign(booked('d1', 'AZN.L', 1.2, 'GBp'), { price: 120 })]).length === 0);
  ok('the same with a purchase price to compare', find([buy('AZN.L', 11000, 'GBp'), Object.assign(booked('d1', 'AZN.L', 1.2, 'GBp'), { price: 120 })]).length === 0);
  ok('an answer that really was in pence: 1.1 % of the price', find([buy('AZN.L', 11000, 'GBp'), booked('d1', 'AZN.L', 120, 'GBp')]).length === 0);
  ok('an edited booking without anything to compare it with', find([Object.assign(booked('d1', 'AZN.L', 1.2, 'GBp'), { notes: 'checked' })]).length === 0);
  ok('another share\'s price is no evidence', find([buy('VOD.L', 80, 'GBp'), booked('d1', 'AZN.L', 1.2, 'GBp')]).length === 1);
  ok('no amount, empty and broken rows', find([booked('d1', 'AZN.L', 1.2, 'GBp'), null, {}].map((x) => (x && x.id ? Object.assign(x, { price: 0 }) : x))).length === 0 && DU.find(null).length === 0);
}

console.log('corrected:');
{
  const rows = [buy('AZN.L', 11000, 'GBp'), booked('d1', 'AZN.L', 1.2, 'GBp', '2026-03-24'), booked('d2', 'AZN.L', 1.2, 'GBp'), booked('k', 'KO', 0.5, 'USD')];
  const before = JSON.stringify(rows);
  const r = DU.fix(rows, find(rows));
  const d1 = r.transactions[1];
  ok('two bookings changed, the others are the same objects', r.changed === 2 && r.transactions[0] === rows[0] && r.transactions[3] === rows[3], r.changed);
  ok('the unit is pounds; quantity, price, date and id stay', d1.currency === 'GBP' && d1.price === 1.2 && d1.quantity === 100 && d1.date === '2026-03-24' && d1.id === 'd1', d1);
  ok('in euros a hundred times as much', near(toEUR(d1.price, d1), 100 * toEUR(rows[1].price, rows[1])));
  ok('the note names pounds', /100 × 1\.2 GBP$/.test(d1.notes), d1.notes);
  ok('the originals are untouched', JSON.stringify(rows) === before);
  ok('nothing is found afterwards', find(r.transactions).length === 0);
  ok('the app does not book the payouts again', EX.pending([{ symbol: 'AZN.L', date: '2026-03-24', amount: 120, past: true }], r.transactions, 'default').length === 0);
  const withFee = Object.assign(booked('d1', 'AZN.L', 1.2, 'GBp'), { fees: 500, withholdingTax: 200, notes: 'x' });
  const c = DU.fix([withFee], [{ id: 'd1' }]).transactions[0];
  ok('fees and tax typed in pence keep their value', near(c.fees, 5) && near(c.withholdingTax, 2) && c.notes === 'x', c);
  ok('a row changed meanwhile to pounds is not touched again', DU.fix(r.transactions, find(rows)).changed === 0);
  const back = DU.restore(r.transactions.concat(buy('X', 1, 'EUR')), r.before);
  ok('undo brings the old rows back and keeps later ones', back.length === 5 && back[1] === rows[1] && back[2] === rows[2], back);
  const edited = r.transactions.map((x) => (x.id === 'd1' ? Object.assign({}, x, { price: 1.3 }) : x));
  ok('undo leaves a row alone that was edited after the correction', DU.restore(edited, r.before)[1].price === 1.3);
}

console.log('code:');
ok('DQ-DIV-UNIT, used by no other finding', DU.CODE === 'DQ-DIV-UNIT' && Object.values(DC.CODES).indexOf(DU.CODE) === -1);

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
