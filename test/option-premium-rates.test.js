// Option premiums and fees in a foreign currency are fixed on the day of the
// trade: each one counts in EUR at the rate of its own day (or the rate stored
// with the booking), in the Options card and in the tax report. Only the strike
// is compared at today's rate.
// Run: node test/option-premium-rates.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, detail) { if (cond) { passed++; console.log('  ✓ ' + name); } else { failed++; console.error('  ✗ ' + name + (detail ? '  — ' + detail : '')); } }
const near = (a, b) => Math.abs(a - b) < 1e-6;

const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const TR = require('../tax-report-builder.js');
const TE = require('../tax-calculation-engine.js');
const TS = require('../tax-settings.js');
const OE = require('../options-engine.js');

const fxAt = (d) => (d < '2025-04-01' ? 0.80 : 0.95);
const contract = { category: 'options', underlying: 'AAPL', optionType: 'call', strike: 200, expiry: '2025-12-19', contractSize: 100, currency: 'USD', symbol: 'AAPL 2025-12-19 C 200' };
const buy = Object.assign({ id: 'o1', type: 'buy', quantity: 1, price: 5, fees: 10, date: '2025-03-01' }, contract);   // 400 + 8 EUR
const sell = Object.assign({ id: 'o2', type: 'sell', quantity: 1, price: 8, fees: 10, date: '2025-05-01' }, contract); // 760 - 9.50 EUR
const book = (txs, rate) => OE.buildOptionPositions(txs, { exchangeRate: rate, fxAt })[0];

const pos = book([buy, sell], 0.90);
ok('premiums and fees at the rate of their day', near(pos.premiumPaidEUR, 400) && near(pos.premiumReceivedEUR, 760) && near(pos.feesEUR, 17.5), JSON.stringify([pos.premiumPaidEUR, pos.premiumReceivedEUR, pos.feesEUR]));
ok('another rate today does not change them', near(book([buy, sell], 1.10).netPremiumEUR, 342.5), String(book([buy, sell], 1.10).netPremiumEUR));
ok('a rate stored with the booking wins', near(book([Object.assign({}, buy, { fees: 0, fx: { EUR: { rate: 0.7, source: 'manual' } } })], 0.90).premiumPaidEUR, 350));
ok('the strike is compared at today\'s rate', near(OE.positionMetrics(book([buy], 0.90), 200, { exchangeRate: 0.90, now: '2025-06-01T00:00:00Z' }).strikeEUR, 180));

// The strike is in the currency of the booking, whatever that is.
const FX = require('../fx-history.js');
FX.setUsdRates({ EUR: 0.92, GBP: 0.80, CHF: 0.88 }); // 1 GBP = 1.15 EUR
const at = (cur, price) => OE.positionMetrics(book([Object.assign({}, buy, { currency: cur, strike: 100 })], 0.92), price, { exchangeRate: 0.92, now: '2025-06-01T00:00:00Z' });
ok('a strike of 100 GBP is 115 EUR', near(at('GBP', 120).strikeEUR, 115), String(at('GBP', 120).strikeEUR));
ok('its intrinsic value follows: (120 - 115) x 100', near(at('GBP', 120).intrinsicValueEUR, 500) && at('GBP', 110).moneyness === 'OTM', String(at('GBP', 120).intrinsicValueEUR));
ok('a strike in CHF, USD and EUR', near(at('CHF', 1).strikeEUR, 100 * 0.92 / 0.88) && near(at('USD', 1).strikeEUR, 92) && near(at('EUR', 1).strikeEUR, 100) && near(at(undefined, 1).strikeEUR, 100));

const report = TR.build([buy, sell], { year: 2025, jurisdiction: 'de', exchangeRate: 0.90, fxAt, germanTax: TE.GermanTax, taxSettings: TS.sanitize({}), taxSettingsModule: TS,
  fundTypes: {}, vapRecords: {}, taxOverrides: {}, dividendEvents: [] });
ok('the tax report shows the same gain: 342.50', near(report.summary.netRealized, 342.5), String(report.summary.netRealized));

globalThis.React = React;
globalThis.window = { React, MaerminI18n: require('../i18n.js'), MaerminUtils: require('../utils.js'), MaerminFxHistory: require('../fx-history.js') };
window.MaerminComponents = require('../renderer-components.js').Components;
const html = renderToStaticMarkup(React.createElement(OE.Panel, { transactions: [buy, sell], prices: {}, exchangeRate: 0.90, fxAt, formatPrice: (v) => v.toFixed(2), getCurrencySymbol: () => '€' }));
ok('the Options card shows it too', html.includes('+342.50 €'), (html.match(/[+−][\d.]+ €/g) || []).join(' '));

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
