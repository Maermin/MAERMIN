// Add / edit transaction dialog (MaerminTransactionDialog): which fields it
// shows, what it flags, and that a changed form asks before it closes.
// Run: node test/transaction-dialog.test.js
'use strict';
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail).slice(0, 300) : ''))); }

const noop = () => {};
const w = globalThis.window = {};
globalThis.React = w.React = React;
globalThis.document = { addEventListener: noop, removeEventListener: noop, documentElement: { getAttribute: () => 'dark' } };
w.matchMedia = () => ({ matches: false, addEventListener: noop, removeEventListener: noop });
w.MaerminI18n = require('../i18n.js');
w.MaerminUtils = require('../utils.js');
w.MaerminUI = require('../ui-store.js');
require('../renderer-components.js');
w.MaerminLedger = require('../ledger.js');
w.MaerminFxHistory = require('../fx-history.js');
w.MaerminUI.Overlay = (p) => React.createElement('div', null, p.children);
let asked = [], answer = true;
w.MaerminUI.confirm = (q) => { asked.push(q); return Promise.resolve(answer); };
const { Dialog } = require('../transaction-dialog.js');

const FORM = { type: 'buy', category: 'other', symbol: '', quantity: '', price: '', date: '2026-03-02', fees: '', notes: '', currency: 'EUR' };
function props(form, extra) {
  return Object.assign({
    newTransaction: Object.assign({}, FORM, form), setNewTransaction: noop, isEditing: false, txMissing: [], initial: null, onClose: noop, onSave: noop,
    portfolios: [{ id: 'p1', name: 'Depot' }, { id: 'p2', name: 'Second' }], writePortfolioId: 'p1', transactions: [], prices: {}, equityState: null,
    currency: 'EUR', exchangeRate: 0.9, fxAt: () => 0.9, marketWorker: '', t: {}, theme: {}, categoryName: (c) => 'cat-' + c,
    formatPrice: (v) => v.toFixed(2), getCurrencySymbol: () => '€'
  }, extra);
}
const html = (form, extra) => renderToStaticMarkup(React.createElement(Dialog, props(form, extra)));
function find(el, test) {
  if (!el || typeof el !== 'object') return null;
  if (Array.isArray(el)) { for (const c of el) { const r = find(c, test); if (r) return r; } return null; }
  if (el.props && test(el.props)) return el;
  return el.props ? find(el.props.children, test) : null;
}
const part = (p, test) => find(Dialog(p), test).props;

(async function run() {
  console.log('transaction-dialog:');
  let h = html();
  ok('a trade has quantity, price, date, fees and notes', ['quantity', 'price', 'date', 'fees', 'notes'].every((f) => h.includes('id="tx-' + f + '"')));
  ok('new: "Add Transaction" and "Add Buy"; edit: "Edit Transaction" and "Save Changes"', /Add Transaction/.test(h) && /Add Buy/.test(h) && /Edit Transaction/.test(html({}, { isEditing: true })) && /Save Changes/.test(html({}, { isEditing: true })));
  h = html({ type: 'deposit' });
  ok('a cash booking has an amount instead of quantity and price', h.includes('id="tx-amount"') && !h.includes('id="tx-quantity"') && !h.includes('id="tx-price"') && /Add booking/.test(h));
  h = html({ type: 'transfer_out' });
  ok('a transfer asks for the other portfolio, not the own one', /id="tx-cash-counter".*?<\/select>/.exec(h)[0].includes('Second') && !/id="tx-cash-counter".*?<\/select>/.exec(h)[0].includes('Depot'));
  ok('with a single portfolio it says why there is none', /Create a second portfolio first/.test(html({ type: 'transfer_out' }, { portfolios: [{ id: 'p1', name: 'Depot' }] })));
  h = html({ category: 'bonds' });
  ok('a bond is entered as nominal value and percent', /Nominal value/.test(h) && /Price in % of nominal/.test(h));
  h = html({ category: 'options' });
  ok('an option asks for underlying, strike, expiry and size', ['Underlying symbol', 'Strike price', 'Expiry date', 'Contract size'].every((x) => h.includes(x)));
  ok('withholding tax only on a dividend', html({ type: 'dividend' }).includes('id="tx-wht"') && !html().includes('id="tx-wht"'));
  ok('the total reads a decimal comma', /<b class="num">15\.00 EUR<\/b>/.test(html({ quantity: '1,5', price: '10' })), html({ quantity: '1,5', price: '10' }).match(/ui-tx-total.*?<\/div>/));

  h = html({ symbol: 'X' }, { txMissing: ['symbol', 'quantity', 'price'] });
  ok('after a failed save the fields still empty are named and marked, the filled one is not', /Please fill in: Quantity, Price per Unit</.test(h) && (h.match(/aria-invalid="true"/g) || []).length === 2, h.match(/Please fill in[^<]*/));

  let closed = 0, saved = 0;
  const on = { onClose: () => closed++, onSave: () => saved++ };
  const cancel = (p) => part(p, (x) => x.children === 'Cancel').onClick();
  const tick = () => new Promise((r) => setTimeout(r, 0));
  cancel(props({}, Object.assign({ initial: Object.assign({}, FORM) }, on))); await tick();
  ok('an unchanged form closes at once', closed === 1 && asked.length === 0);
  answer = false; cancel(props({ quantity: '2' }, Object.assign({ initial: Object.assign({}, FORM) }, on))); await tick();
  ok('a changed form asks, and "Keep editing" keeps it', closed === 1 && asked.length === 1);
  answer = true; cancel(props({ quantity: '2' }, Object.assign({ initial: Object.assign({}, FORM) }, on))); await tick();
  ok('"Discard" closes it', closed === 2);
  part(props({}, on), (x) => x['data-tx-save']).onClick({ type: 'click' });
  ok('the save button saves', saved === 1);

  let next = null;
  part(props({}, { setNewTransaction: (f) => { next = f(FORM); } }), (x) => x['data-tx-mode'] === 'cash').onClick();
  ok('"Cash" switches to a deposit', next.type === 'deposit' && next.amount === '');

  w.MaerminEquity = {};
  let got = null;
  w.MaerminEquityMatch = { forfeitPreview: (s, tx, o) => { got = o; return { units: 3 }; } };
  h = html({ type: 'sell', symbol: 'emp', quantity: '4' }, { equityState: { plans: [{ ticker: 'EMP' }] }, prices: { EMP: 10 } });
  ok('selling employer shares names the match shares it forfeits', /forfeits 3 unvested match shares \(≈ 30\.00 €\)/.test(h) && got.quantity === 4 && got.portfolioId === 'p1', got);

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
