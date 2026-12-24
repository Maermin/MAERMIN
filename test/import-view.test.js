// The quick import and the import runs (C-02: moved out of renderer.js).
// Run: node test/import-view.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail ? '  — ' + detail : ''))); }

const mem = new Map();
globalThis.window = globalThis;
globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
globalThis.React = require('react');
window.MaerminI18n = require('../i18n.js');
window.MaerminUtils = require('../utils.js');
window.MaerminImportRuns = require('../import-runs.js');
window.MaerminImportMapping = require('../import-mapping.js');
window.MaerminSync = require('../sync-engine.js');
window.MaerminRestoreDialog = { kind: (o) => (o && o.metadata ? 'full' : null) };
const IV = require('../import-view.js');

const HELD = [{ id: 'a', symbol: 'AAPL', type: 'buy', quantity: 1, price: 1 }];
function paste(text) {
  const r = { tx: HELD.slice(), history: { x: 1 }, toasts: [], restore: null, done: 0, closed: 0 };
  IV.importPasted(text, {
    transactions: HELD, setTransactions: (f) => { r.tx = f(r.tx); }, setPriceHistory: (f) => { r.history = f(r.history); },
    setRestoreDlg: (x) => { r.restore = x; }, addToast: (m, kind) => r.toasts.push(kind), t: {}, currency: 'EUR', writePortfolioId: 'p1',
    onDone: () => r.done++, onClose: () => r.closed++
  });
  r.added = r.tx.slice(HELD.length);
  return r;
}

console.log('quick import:');
let r = paste('[{"symbol":"MSFT","quantity":"2","price":"3"},{"asset":"BTC","amount":1,"portfolioId":"q","currency":"USD"}]');
ok('a list of bookings is added after the ones held', r.tx[0] === HELD[0] && r.added.length === 2 && r.done === 1);
ok('gaps are filled from the app: portfolio and currency', r.added[0].portfolioId === 'p1' && r.added[0].currency === 'EUR' && r.added[1].portfolioId === 'q' && r.added[1].currency === 'USD');
ok('all rows of one import share its run id', r.added[0].importId && r.added[0].importId === r.added[1].importId);

r = paste('type,category,symbol,quantity,price,date,fees\nbuy,crypto,bitcoin,0.5,45000,2024-01-15,10');
ok('CSV is read', r.added.length === 1 && r.added[0].quantity === 0.5 && r.added[0].price === 45000 && r.added[0].portfolioId === 'p1' && r.done === 1);

r = paste('{"transactions":[{"id":"a","symbol":"Y"},{"symbol":"Z"}]}');
const ids = r.tx.map((x) => x.id);
ok('a booking without an id, or with one in use, gets its own', ids.every(Boolean) && new Set(ids).size === 3, ids.join());

r = paste('{"metadata":{},"transactions":[{"symbol":"Y"}]}');
ok('a full backup goes to the restore dialog and books nothing', r.restore && r.added.length === 0 && r.closed === 1 && r.done === 0);

r = paste('{"portfolio":{"crypto":[{"symbol":"btc","amount":2,"purchasePrice":5}],"skins":[{"name":"AK","floatValue":0.1}]},"priceHistory":{"b":2}}');
ok('an old backup becomes purchases, with skin details and price history', r.added.length === 2 && r.added[0].quantity === 2 && r.added[1].floatValue === 0.1 && r.history.b === 2 && r.history.x === 1);

const realError = console.error; console.error = () => {};
for (const [name, text] of [['nothing pasted', '  '], ['an unknown format', '{"a":1}'], ['CSV without a usable row', 'type,symbol,quantity,price,date\nbuy,AAPL,x,1,nodate'], ['broken content', 'null']]) {
  r = paste(text);
  const good = r.added.length === 0 && r.done === 0 && r.closed === 0 && r.toasts.join() === 'error';
  console.error = realError; ok(name + ': an error, and the text stays', good, JSON.stringify(r)); console.error = () => {};
}
console.error = realError;

console.log('undo an import:');
const rows = IV.stampImport([{ symbol: 'N1' }, { symbol: 'N2' }], 'broker', HELD);
let left = HELD.concat(rows), trashed = null;
window.MaerminTrash = { put: (kind, label, what) => { trashed = { kind, what }; }, toastUndo: () => {} };
IV.undoImport(window.MaerminImportRuns.load()[0], { transactions: left, setTransactions: (f) => { left = f(left); }, addToast: () => {} });
ok('its rows leave, the others stay', left.length === 1 && left[0] === HELD[0]);
ok('they are in the Trash as one entry', trashed && trashed.kind === 'transaction' && trashed.what.length === 2);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
