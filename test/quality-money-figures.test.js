// Quality audit 2026-12-23, money figures (B-01, B-02, B-05, B-06, B-08, B-09).
// Run: node test/quality-money-figures.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail) : ''))); }
const near = (a, b, eps) => a != null && Math.abs(a - b) <= (eps || 1e-6);

globalThis.window = globalThis;
globalThis.localStorage = { _d: {}, getItem(k) { return this._d[k] || null; }, setItem(k, v) { this._d[k] = String(v); }, removeItem(k) { delete this._d[k]; } };
globalThis.React = { useState: (v) => [v, () => {}], useMemo: (f) => f(), useEffect() {}, useCallback: (f) => f, useRef: (v) => ({ current: v }), createElement: () => null, Fragment: 'f' };
require('../utils.js'); require('../i18n.js');
window.MaerminFxHistory = require('../fx-history.js');
window.MaerminLedger = require('../ledger.js');
window.MaerminReturns = require('../returns-engine.js');
const RF = require('../return-figures.js');
const VP = require('../value-path.js');
const VA = require('../value-attribution.js');
const RS = require('../research.js');
const ST = require('../statements.js');
const CE = require('../chart-engine.js');

const RATE = 0.9; // today's EUR per USD; the bookings below store their own rate
const vest = { id: 'v', type: 'buy', category: 'stocks', symbol: 'MSFT', quantity: 10, price: 100, fees: 0, currency: 'USD', date: '2024-01-10', portfolioId: 'a', fx: { EUR: { rate: 0.8, date: '2024-01-10', source: 'event' } } };
const div = { id: 'd', type: 'dividend', category: 'stocks', symbol: 'MSFT', quantity: 10, price: 1, currency: 'USD', date: '2024-06-10', portfolioId: 'a', fx: { EUR: { rate: 0.8 } } };

console.log('B-01: the exchange rate stored on a booking counts in every return figure:');
{
  const f = RF.compute([vest], { exchangeRate: RATE, securitiesValueEUR: 1000, today: '2024-12-31' });
  ok('invested = 800 EUR (stored rate), not 900', near(f.invested, 800), f.invested);
  ok('net return = 200 EUR', near(f.netReturn, 200), f.netReturn);
  ok('XIRR flows use the stored rate', near(window.MaerminReturns.buildCashflows([vest], { rate: RATE })[0].amount, -800));
  const path = VP.build([vest], { 'stocks|MSFT': { closes: [['2024-01-10', 80], ['2024-01-11', 80]] } }, { exchangeRate: RATE, today: '2024-01-11' });
  ok('a purchase at the close is neither gain nor loss (TWR 0)', near(path.twr, 0), path.twr);
  ok('external flows of the value path use it too', near(VP.flowsOf([vest], { exchangeRate: RATE })[0].amount, 800));
  const va = VA.compute([vest], { 'stocks|MSFT': { closes: [['2024-01-10', 80], ['2024-01-11', 80]] } }, { exchangeRate: RATE, today: '2024-01-11' });
  ok('profit by source: money in = 800 EUR', !!va && near(va.parts.moneyIn, 800), va && va.parts);
  ok('research: dividends of the own position', near(RS.ownPosition([vest, div], 'MSFT', { exchangeRate: RATE }).dividendsEUR, 8));
}

console.log('B-02: lots never move between portfolios:');
const pf = (id, type, q, p, date, portfolioId) => ({ id, type, category: 'stocks', symbol: 'KO', quantity: q, price: p, fees: 0, currency: 'EUR', date, portfolioId });
// 10 bought at 10 in A, 10 at 50 in B, then B sells its 10 at 60: a gain of 100, not 500.
const two = [pf('1', 'buy', 10, 10, '2024-01-10', 'a'), pf('2', 'buy', 10, 50, '2024-02-10', 'b'), pf('3', 'sell', 10, 60, '2024-03-10', 'b')];
{
  const pos = RS.ownPosition(two, 'KO', { exchangeRate: 1 });
  ok('research: realised 100, open cost 100', near(pos.realizedEUR, 100) && near(pos.costEUR, 100), pos);
  const line = CE.avgCostLine(two, 'KO', { exchangeRate: 1 });
  ok('chart: average cost after the sale is 10', near(line[line.length - 1].avgEUR, 10), line);
  const rf = ST.rollForward(two, { year: 2024, exchangeRate: 1 });
  ok('cost roll-forward: one row per symbol, realised 100, closing cost 100', rf.rows.length === 1 && near(rf.rows[0].realized, 100) && near(rf.rows[0].closingCost, 100) && rf.ok, rf.rows);

  require('../features4.js');
  const separate = [{ id: 'a', separateDepot: true }, { id: 'b', separateDepot: true }];
  const fifo = window.MaerminFeatures4.calcFIFO(two, { exchangeRate: 1, depots: window.MaerminLedger.depotsOf(separate) });
  const rows = Object.values(fifo);
  ok('FIFO tab, separate depots: one row, realised 100', rows.length === 1 && near(rows[0].totalRealizedPnL, 100) && near(rows[0].unrealizedCost, 100), rows);
  const pooled = Object.values(window.MaerminFeatures4.calcFIFO(two, { exchangeRate: 1 }));
  ok('FIFO tab, nothing marked: one tax pool as before (realised 500)', near(pooled[0].totalRealizedPnL, 500));

  const M = require('../metrics.js');
  // At 30 EUR only the 50-EUR lot of depot B is under water; it is what B still holds here.
  const loss = M.computeTaxLossHarvest({ stocks: [{ symbol: 'KO', amount: 5, purchasePrice: 50 }] }, { ko: 30 },
    [pf('1', 'buy', 5, 50, '2024-01-10', 'b'), pf('2', 'buy', 5, 10, '2024-02-10', 'a'), pf('3', 'sell', 5, 12, '2024-03-10', 'a')],
    { jurisdiction: 'de', exchangeRate: 1, depots: ['a', 'b'] });
  ok('tax-loss harvesting finds the lots of a separate depot', loss.totalSavings >= 25, loss); // pooled FIFO had sold B's lot: 0
}

console.log('B-05: the advisor converts USD:');
{
  window.MaerminMetrics = require('../metrics.js');
  const calls = {};
  const real = window.MaerminMetrics.computeExpectedAnnualDividends;
  window.MaerminMetrics.computeExpectedAnnualDividends = function (p, pr, o) { calls.rate = o && o.exchangeRate; return real.apply(this, arguments); };
  const Advisor = require('../advisor.js');
  Advisor.gatherBundle({ stocks: [] }, {}, [], {}, { exchangeRate: RATE });
  window.MaerminMetrics.computeExpectedAnnualDividends = real;
  ok('expected dividends get the exchange rate', calls.rate === RATE, calls);
}

console.log('B-06: the Health text names the largest asset class:');
{
  require('../portfolio-health.js');
  const T = { healthRecOneClass: 'Almost everything sits in {cls}.' };
  const h = window.PortfolioHealth.computeHealth({ crypto: [{ symbol: 'BTC', amount: 1, purchasePrice: 5 }], stocks: [{ symbol: 'KO', amount: 1, purchasePrice: 95 }] }, { btc: 5, ko: 95 }, T, {});
  const text = (h.recommendations || h.recs || []).join(' ');
  ok('95 % stocks → names stocks, not crypto', /Almost everything sits in (Stocks|stocks|Aktien)/.test(text), text);
}

console.log('B-08: monthly payments keep their day at the end of the month:');
{
  require('../dividend-data-service.js');
  localStorage.setItem('maermin_dividend_cache', JSON.stringify({ O: { symbol: 'O', annualDividend: 3, frequency: 'monthly', exDate: '2026-12-17', currency: 'USD', cachedAt: new Date().toISOString() } }));
  const d = window.DividendDataService.buildPaymentSchedule({ stocks: [{ symbol: 'O', amount: 1 }] }, { now: '2026-12-23T10:00:00Z', months: 6, back: 1 }).map((r) => r.date);
  ok('31 Dec, 31 Jan, 28 Feb, 31 Mar, 30 Apr', ['2026-12-31', '2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30'].every((x) => d.includes(x)), d);
}

console.log('B-09: drawdown status:');
{
  const P = require('../performance-cards.js');
  const s = P.drawdownStats([{ d: '2026-01-01', v: 100 }, { d: '2026-01-02', v: 80 }, { d: '2026-01-03', v: 110 }, { d: '2026-01-04', v: 108 }]);
  ok('the worst drawdown is recovered, but the portfolio is below its high now', s.recovered === true && s.atHigh === false, s);
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
