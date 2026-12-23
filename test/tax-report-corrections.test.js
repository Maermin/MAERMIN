// Tax report: options in the year the law puts them, German tax never credited
// as foreign tax, funds stored under their ISIN, the private-sale limit with a
// carried loss, and the option figures of the P&L views.
// Run: node test/tax-report-corrections.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, info) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (info !== undefined ? ' -> ' + JSON.stringify(info).slice(0, 300) : ''))); }
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 0.006;
const TR = require('../tax-report-builder.js'), TE = require('../tax-calculation-engine.js'), TS = require('../tax-settings.js');
const OE = require('../options-engine.js'), TA = require('../tax-advisor.js');

const o = (x) => Object.assign({ category: 'options', underlying: 'AAPL', optionType: 'put', strike: 150, expiry: '2026-01-16', contractSize: 100, currency: 'EUR', symbol: 'AAPL 2026-01-16 P 150' }, x);
const opts = (y, x) => Object.assign({ year: y, today: '2026-12-20', jurisdiction: 'de', exchangeRate: 1, germanTax: TE.GermanTax, taxSettings: TS.sanitize({}), taxSettingsModule: TS, fundTypes: {}, vapRecords: {}, taxOverrides: {}, dividendEvents: [], lossCarry: false }, x);
const net = (txs, y, x) => TR.build(txs, opts(y, x)).summary.netRealized;

console.log('options (sec. 20 (1) No. 11, (2) No. 3 EStG):');
let t = [o({ type: 'sell', quantity: 10, price: 4, date: '2025-11-03' })];
ok('premium received in November 2025, expired in January 2026: 4,000 in 2025, nothing in 2026', near(net(t, 2025), 4000) && near(net(t, 2026), 0), [net(t, 2025), net(t, 2026)]);
t = [o({ type: 'sell', quantity: 10, price: 4, date: '2025-11-03' }), o({ type: 'buy', quantity: 10, price: 1, date: '2026-01-05' })];
ok('bought back in the next year: 4,000 in 2025, -1,000 in 2026', near(net(t, 2025), 4000) && near(net(t, 2026), -1000), [net(t, 2025), net(t, 2026)]);
ok('US report: a written option counts when it is closed (3,000 in 2026)', near(net(t, 2025, { jurisdiction: 'us' }), 0) && near(net(t, 2026, { jurisdiction: 'us' }), 3000));
t = [o({ type: 'buy', quantity: 10, price: 5, date: '2025-02-03', fees: 10 }), o({ type: 'sell', quantity: 5, price: 15, date: '2025-06-03', fees: 5 })];
ok('half of a long position sold: 7,500 - 5 - (2,500 + 5) = 4,990 in 2025', near(net(t, 2025), 4990), net(t, 2025));
ok('the other half expires in 2026: -2,505', near(net(t, 2026), -2505), net(t, 2026));

console.log('withholding tax (sec. 32d (5) EStG):');
const div = (sym, wht, x) => Object.assign({ type: 'dividend', category: 'stocks', symbol: sym, symbolName: sym, quantity: 100, price: 20, withholdingTax: wht, currency: 'EUR', date: '2025-05-05' }, x);
const country = (s) => ({ 'SAP.DE': 'DE', KO: 'US' })[s] || null;
const g = (txs, x) => TR.build(txs, opts(2025, Object.assign({ countryOf: country }, x))).summary.germanDetail;
ok('German tax on a German dividend is no foreign tax: no credit', near(g([div('SAP.DE', 527.5)]).withholdingCredit, 0), g([div('SAP.DE', 527.5)]).withholdingCredit);
ok('a share stored under its German ISIN: no credit either', near(g([div('DE0007164600', 527.5)], { countryOf: undefined }).withholdingCredit, 0));
ok('US dividend: 15 % is still credited (limited to the tax on it: 250)', near(g([div('KO', 300)]).withholdingCredit, 250), g([div('KO', 300)]).withholdingCredit);
ok('a fund payout: nothing to credit (the exemption makes up for it)', near(g([div('IE00B4L5Y983', 300)], { fundTypes: { IE00B4L5Y983: 'aktienfonds' } }).withholdingCredit, 0));

console.log('funds stored under their ISIN:');
{
  const name = 'Vanguard FTSE All-World UCITS ETF';
  const b = (x) => Object.assign({ category: 'stocks', symbol: 'IE00BK5BQT80', symbolName: name, quantity: 10, currency: 'EUR' }, x);
  const d = TR.build([b({ type: 'buy', price: 100, date: '2025-01-10' }), b({ type: 'sell', price: 120, date: '2025-06-10' }), b({ type: 'dividend', price: 1, date: '2025-05-10', symbolName: undefined })],
    opts(2025, { isFund: (s, n) => /ETF/.test(n || '') })).summary.germanDetail;
  ok('known as a fund by its name in Anlage KAP-INV too', d.kapInputs === undefined ? false : d.kapInputs.fundSymbols.IE00BK5BQT80 === true, d.kapInputs && d.kapInputs.fundSymbols);
}

console.log('limit for private sales with a carried loss:');
{
  const report = { realizedGains: [], realizedLosses: [], summary: { germanDetail: { carryIn: { private: 500 }, crypto: { netShortTermGains: 1200 } } } };
  const td = TA.taxDataFromReport(report);
  const a = TA.analyze(Object.assign({ today: '2026-12-01' }, td));
  ok('1,200 of gains exceed the limit of 1,000, whatever loss is carried in', a.summary.cryptoFreigrenze.exceeded === true && near(a.summary.cryptoFreigrenze.used, 1200), a.summary.cryptoFreigrenze);
  const gathered = TA.gather({ transactions: [], prices: {}, taxData: td });
  ok('the panel gets the same figures', TA.analyze(gathered).summary.cryptoFreigrenze.exceeded === true);
}

console.log('options card:');
{
  const p = OE.buildOptionPositions([o({ type: 'buy', optionType: 'call', strike: 200, quantity: 1, price: 5, date: '2025-10-01' })], { exchangeRate: 1 })[0];
  const m = OE.positionMetrics(p, 250, { exchangeRate: 1, now: '2026-03-01' });
  ok('an expired option no longer follows the share price: -500', m.status === 'expired' && near(m.estPnlEUR, -500) && near(m.intrinsicValueEUR, 0), m);
  ok('still open: intrinsic value as before', near(OE.positionMetrics(p, 250, { exchangeRate: 1, now: '2025-12-01' }).estPnlEUR, 4500));
  const L = OE.optionLots ? OE.optionLots([o({ type: 'buy', quantity: 2, price: 5, date: '2025-03-01' }), o({ type: 'sell', quantity: 1, price: 8, date: '2025-04-01' })], { exchangeRate: 1, today: '2025-05-01' }) : [];
  ok('P&L views: one of two contracts sold = 300, the other still open at 500', L.length === 1 && near(L[0].disposals[0].gain, 300) && L[0].open.length === 1 && near(L[0].open[0].costEUR, 500), L);
}
console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
