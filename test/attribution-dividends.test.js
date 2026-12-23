// The dividends on the Attribution page are the ones every other page shows:
// each payment in EUR at the rate of its own day (or the rate stored with the
// booking), a payment booked as an amount only included.
// Run: node test/attribution-dividends.test.js
'use strict';

let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.error('  ✗ ' + name + (detail ? '  — ' + detail : '')); }
}

const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
globalThis.React = React;
globalThis.window = { React };
globalThis.localStorage = { getItem() { return null; }, setItem() {}, removeItem() {} };
window.MaerminI18n = require('../i18n.js');
window.MaerminUtils = require('../utils.js');
window.MaerminFxHistory = require('../fx-history.js');
window.MaerminDividendHistory = require('../dividend-history.js');
window.MaerminAttribution = require('../attribution.js');
window.MaerminComponents = require('../renderer-components.js').Components;
require('../features7.js');
const RF = require('../return-figures.js');

const fxAt = (d) => (d < '2025-01-01' ? 0.80 : 0.95);
const rate = 0.90;
const txs = [
  { id: 'b', type: 'buy', category: 'stocks', symbol: 'AAA', quantity: 10, price: 100, currency: 'EUR', date: '2023-01-02' },
  { id: 'd1', type: 'dividend', category: 'stocks', symbol: 'AAA', quantity: 10, price: 10, currency: 'USD', date: '2024-06-03' }, // 80
  { id: 'd2', type: 'dividend', category: 'stocks', symbol: 'AAA', quantity: 10, price: 10, currency: 'USD', date: '2025-06-03', withholdingTax: 15 }, // 95, gross
  { id: 'd3', type: 'dividend', category: 'stocks', symbol: 'AAA', amount: 12, currency: 'EUR', date: '2025-07-01' }, // 12
  { id: 'd4', type: 'dividend', category: 'stocks', symbol: 'AAA', quantity: 1, price: 100, currency: 'USD', date: '2025-08-01', fx: { EUR: { rate: 0.5, source: 'manual' } } } // stored rate
];
const shown = (list) => {
  const html = renderToStaticMarkup(React.createElement(window.MaerminFeatures7.PerformanceAttribution, {
    portfolio: { stocks: [{ symbol: 'AAA', amount: 10, totalCostEUR: 1000 }] }, prices: { AAA: 120 }, transactions: list, exchangeRate: rate, fxAt,
    theme: {}, formatPrice: (v) => v.toFixed(2), getCurrencySymbol: () => '€' }));
  const row = html.split('data-attr="div"')[1] || '';
  return parseFloat((row.split('</li>')[0].match(/([\d.]+) €/) || [])[1]);
};
const figures = (list) => RF.compute(list, { exchangeRate: rate, fxAt, securitiesValueEUR: 1200, today: '2025-12-01' }).dividendsGross;

ok('a payment in USD counts at the rate of its own day', shown(txs.slice(0, 3)) === 175, String(shown(txs.slice(0, 3))));
ok('a payment booked as an amount only counts', shown([txs[0], txs[3]]) === 12, String(shown([txs[0], txs[3]])));
ok('the total equals the gross dividends of the Overview, stored rates included', Math.abs(shown(txs) - figures(txs)) < 0.005, shown(txs) + ' vs ' + figures(txs));

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
