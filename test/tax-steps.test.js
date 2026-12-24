// "Tax year in steps" checklist of the Tax view.
// Run: node test/tax-steps.test.js
'use strict';
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail ? '  — ' + JSON.stringify(detail) : ''))); }

const noop = () => {};
globalThis.React = React;
globalThis.window = globalThis.window || {};
globalThis.window.React = React;
globalThis.document = globalThis.document || { addEventListener: noop, removeEventListener: noop, documentElement: { getAttribute: () => 'dark' } };
globalThis.window.matchMedia = () => ({ matches: false, addEventListener: noop, removeEventListener: noop });
globalThis.window.MaerminI18n = require('../i18n.js');
globalThis.window.MaerminUtils = require('../utils.js');
globalThis.window.MaerminUI = require('../ui-store.js');
require('../renderer-components.js');
const TS = require('../tax-steps.js');

const base = { year: 2026, today: '2026-12-24', dataIssues: 0, funds: { total: 2, untyped: [] },
  allowance: { total: 1000, left: 400, plan: 'ok' },
  vap: { year: 2026, deemedOn: '2027-01-04', funds: 2, cashNeeded: 12, cashMax: 30, missing: 0 },
  certificates: { count: 0, differing: 0, unchecked: 0, domestic: true } };
const st = (o) => { const r = {}; TS.steps(Object.assign({}, base, o)).forEach((x) => { r[x.id] = x; }); return r; };

console.log('the running year in December:');
let r = st();
ok('six steps in a fixed order', TS.steps(base).map((x) => x.id).join() === 'data,funds,allowance,cash,certificate,documents');
ok('clean data and typed funds are done', r.data.status === 'done' && r.funds.status === 'done');
ok('the rest of the allowance and the January cash are open', r.allowance.status === 'open' && r.allowance.left === 400 && r.cash.status === 'open' && r.cash.max === 30);
ok('certificate and documents wait for the end of the year', r.certificate.status === 'later' && r.documents.status === 'later');
ok('data findings are open', st({ dataIssues: 3 }).data.status === 'open');
ok('a fund without a type is open; no funds: not needed', st({ funds: { total: 2, untyped: ['VWCE.DE'] } }).funds.status === 'open' && st({ funds: { total: 0, untyped: [] } }).funds.status === 'none');
ok('allowance used up: done; no lot at a gain or no allowance: not needed',
  st({ allowance: { total: 1000, left: 0 } }).allowance.status === 'done' && st({ allowance: { total: 1000, left: 400, plan: 'nothing' } }).allowance.status === 'none' && st({ allowance: { total: 0, left: 0 } }).allowance.status === 'none');
ok('a forecast with gaps is open, never "nothing to pay"', st({ vap: Object.assign({}, base.vap, { cashMax: 0, missing: 1 }) }).cash.reason === 'missing');
ok('no Vorabpauschale: not needed', st({ vap: Object.assign({}, base.vap, { cashMax: 0 }) }).cash.status === 'none');

ok('covered by the allowance: nothing to keep ready', st({ vap: Object.assign({}, base.vap, { cashNeeded: 0 }) }).cash.status === 'none');

console.log('other times:');
r = st({ today: '2026-06-10' });
ok('June: allowance and cash come later', r.allowance.status === 'later' && r.cash.status === 'later');
r = st({ today: '2027-01-02' });
ok('2 January: the cash step stays open until the day, the allowance is gone', r.cash.status === 'open' && r.allowance.status === 'none');
ok('after the day it is over', st({ today: '2027-01-05' }).cash.status === 'none');
r = st({ today: '2027-03-01', vap: { year: 2027, deemedOn: '2028-01-03', funds: 2, cashNeeded: 0, cashMax: 30, missing: 0 } });
ok('March: certificate and documents of the past year are open, its cash date has passed', r.certificate.status === 'open' && r.documents.status === 'open' && r.cash.status === 'none');

console.log('certificates:');
const cert = (o) => st({ today: '2027-03-01', certificates: Object.assign({ count: 1, differing: 0, unchecked: 0, domestic: true }, o) }).certificate.status;
ok('a match is done; a difference or nothing to compare is open', cert({}) === 'done' && cert({ differing: 1 }) === 'open' && cert({ unchecked: 1 }) === 'open');
ok('only brokers without German withholding: not needed', cert({ count: 0, domestic: false }) === 'none');
const c = [{ values: { capitalIncome: 100 } }, { values: { capitalIncome: 200 } }, { values: {} }, { values: { capitalIncome: 1 }, bad: true }];
const figs = (x) => { if (x.bad) throw new Error('x'); return { capitalIncome: 100 }; };
ok('certificates() counts matches, differences and those without figures', JSON.stringify(TS.certificates(c, figs)) === JSON.stringify({ count: 4, differing: 1, unchecked: 2 }), TS.certificates(c, figs));

console.log('the card:');
const m = renderToStaticMarkup(React.createElement(TS.Card, { steps: TS.steps(base), year: 2026, years: [2026, 2025], onYear: noop, onOpen: noop, formatMoney: (v) => v + ' EUR' }));
ok('every step says its status in words and has a button', (m.match(/data-status="/g) || []).length === 6 && (m.match(/data-step-open="/g) || []).length === 6 && /Done/.test(m) && /Open/.test(m) && /Later/.test(m));
ok('it counts the open steps and offers the year', /2 steps open/.test(m) && /data-testid="tax-steps-year"/.test(m));
ok('it does not promise a correct return', /not that the return is correct/.test(m));
let texts = true;
[base, { today: '2027-03-01', year: 2026 }, { today: '2026-05-01' }, { year: 2024 }, { vap: Object.assign({}, base.vap, { cashNeeded: 0 }) }, { funds: { total: 1, untyped: ['A', 'B', 'C', 'D'] }, dataIssues: 1 }].forEach((o) => {
  const x = renderToStaticMarkup(React.createElement(TS.Card, { steps: TS.steps(Object.assign({}, base, o)), year: 2026, years: [], onOpen: noop }));
  if (/undefined|NaN|\{\w+[}:]/.test(x)) texts = false;
});
ok('no unfilled slots in any text', texts);

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
