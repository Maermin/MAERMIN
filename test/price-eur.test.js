// One EUR price for every tool. The app's price map and price history are in
// EUR for every asset (renderer.js quoteEUR converts at ingestion), whatever
// currency the holding was bought in. Before, seven tools took them for the
// trade currency and converted a second time: a USD holding came out ~10 % too
// low, a share quoted in pence ~100 times too low.
// Run: node test/price-eur.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, info) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (info !== undefined ? ' -> ' + JSON.stringify(info).slice(0, 300) : ''))); }
const near = (a, b) => Math.abs(a - b) < 0.01;

const _store = {};
globalThis.localStorage = { getItem: (k) => (k in _store ? _store[k] : null), setItem: (k, v) => { _store[k] = String(v); }, removeItem: (k) => { delete _store[k]; } };
const F = require('../fx-history.js');
F.setUsdRates({ USD: 1, EUR: 0.9, GBP: 0.75, CHF: 0.8 });

const M = require('../metrics.js');
const ST = require('../statements.js');
const CM = require('../cost-methods.js');
const H = require('../harvest-plan.js');
const VF = require('../vap-forecast.js');
const CH = require('../ch-tax.js');
const SS = require('../sell-simulator.js');
const GT = require('../tax-calculation-engine.js').GermanTax;
const REPORT = require('../tax-report-builder.js');
const MCP = require('../mcp/lib/index.js');

// 10 units each, priced 150 EUR; bought in four currencies.
const CURRENCIES = { EURO: 'EUR', USDO: 'USD', PENCE: 'GBp', SWISS: 'CHF' };
const SYMS = Object.keys(CURRENCIES);
const txs = SYMS.map((s) => ({ id: s, type: 'buy', category: 'stocks', symbol: s, quantity: 10, price: CURRENCIES[s] === 'GBp' ? 9000 : 90, currency: CURRENCIES[s], date: '2024-01-10', portfolioId: 'default' }));
const prices = {}; SYMS.forEach((s) => { prices[s] = 150; });
const history = (pairs) => { const h = {}; SYMS.forEach((s) => { h[s] = pairs.map(([d, p]) => ({ timestamp: d + 'T12:00:00Z', price: p })); }); return h; };
const rate = 0.9;

(async function main() {
  console.log('one EUR price:');
  ok('metrics: the price as stored, any spelling of the symbol, null when unknown',
    M.priceEUR({ AAA: 5, bbb: 6, CCC: 0 }, 'AAA') === 5 && M.priceEUR({ bbb: 6 }, 'BBB') === 6 && M.priceEUR({ CCC: 0 }, 'CCC') === null && M.priceEUR(null, 'X') === null);

  const st = ST.assetStatement(txs, { asOf: '2026-10-14', prices, exchangeRate: rate });
  SYMS.forEach((s) => { const h = st.portfolios[0].holdings.find((x) => x.symbol === s); ok('statement of assets, bought in ' + CURRENCIES[s] + ': 1,500 EUR', h && near(h.value, 1500), h); });

  const cm = CM.compare(txs, { year: 2026, prices, exchangeRate: rate });
  SYMS.forEach((s) => { const r = cm.rows.find((x) => x.symbol === s); ok('cost methods, ' + CURRENCIES[s] + ': open cost + open gain = 1,500 EUR', r && near(r.byMethod.fifo.openCost + r.byMethod.fifo.unrealized, 1500), r && r.byMethod.fifo); });

  SYMS.forEach((s) => {
    const own = txs.filter((t) => t.symbol === s);
    const ropts = { jurisdiction: 'de', baseCurrency: 'EUR', exchangeRate: rate, germanTax: GT, dividendEvents: [],
      taxSettings: { abgeltungRate: 0.25, soli: true, kirchensteuer: 0, freistellungsauftrag: 1000, cryptoExemption: true },
      sparerpauschbetrag: 1000, taxOverrides: {}, vapRecords: {}, fundTypes: {}, lossCarryState: { version: 1, opening: {} }, isFund: () => false };
    const r = H.plan(own, { date: '2026-12-10', prices, fee: { fixed: 5, pct: 0 } }, ropts, { build: REPORT.build });
    const cost = require('../ledger.js').build(own, { exchangeRate: rate }).list[0].openCostEUR;
    ok('December plan, ' + CURRENCIES[s] + ': proceeds 1,500 EUR, and the report books the same gain', r.legs.length === 1 && near(r.legs[0].proceeds, 1500) && near(r.allowanceUsed, 1500 - cost - 5) && near(r.taxDelta, 0), { legs: r.legs, used: r.allowanceUsed, cost });
    const h = SS.holdings(own, '2026-12-10')[0];
    const sim = SS.simulate(own, Object.assign({}, h, { price: SS.priceOf(prices, h), date: '2026-12-10' }), ropts, { build: REPORT.build });
    ok('sell simulator, ' + CURRENCIES[s] + ': prefilled price gives proceeds of 1,500 EUR', near(sim.proceeds, 1500), sim.proceeds);
  });

  const fundTypes = {}; SYMS.forEach((s) => { fundTypes[s] = 'aktienfonds'; });
  const vf = VF.forecast(txs, { asOf: '2026-12-10', prices, priceHistory: history([['2025-12-31', 140]]), fundTypes, vapRecords: {}, exchangeRate: rate, isFund: () => true });
  SYMS.forEach((s) => { const r = vf.rows.find((x) => x.symbol === s); ok('Vorabpauschale forecast, ' + CURRENCIES[s] + ': 1,400 EUR on 1 January, 1,500 now', r && near(r.valueStart, 1400) && near(r.valueEnd, 1500), r); });

  const ch = CH.compute(txs, { year: 2025, today: '2026-02-01', exchangeRate: rate, chfPerEur: 0.94, priceHistory: history([['2025-12-30', 150]]), countryOf: () => null });
  const chf = ch.positions.map((p) => p.valueCHF);
  ok('Swiss list: the same EUR price gives the same CHF value in every currency', chf.length === 4 && chf[0] > 0 && chf.every((v) => near(v, chf[0])), chf);
  ok('Swiss list: 1,500 EUR x 0.94 = 1,410 CHF', near(chf[0], 1410), chf);

  const srv = MCP.createServer({ data: { transactions: txs, maermin_portfolios: [{ id: 'default', name: 'Main' }], priceHistory: history([['2026-10-13', 150]]) }, strings: {} }, { usdEur: rate, today: '2026-10-14', amounts: true });
  const pos = (await srv.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'positions', arguments: {} } })).result.structuredContent.positions;
  SYMS.forEach((s) => { const p = pos.find((x) => x.symbol === s); ok('MCP positions, ' + CURRENCIES[s] + ': 1,500 EUR', p && near(p.valueEUR, 1500), p); });

  const G = await import('../scripts/fx-check.mjs');
  ok('guard: finds a private converter in each spelling', G.countIn('function toEUR(a) {}') === 1 && G.countIn('var priceEUR = function (p) {}') === 1 && G.countIn('const eur = (a, b) => a') === 1);
  ok('guard: a call or a plain value is not a definition', G.countIn('M.priceEUR(p, s); var toEUR = opts.toEUR; x = { priceEUR: 5 }') === 0);

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
