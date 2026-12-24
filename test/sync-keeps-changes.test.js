// Sync must not lose what either device changed (review 2026-12, PR 3):
//  - a booking added while a sync uploads must not bring back rows that the
//    other device deleted or edited;
//  - local data is only rewritten when it really differs, and not while a form
//    is being filled in (the app opens again after a rewrite);
//  - an edit made after a sync wins, also when this device's clock is behind;
//  - an entry of a list changed on two devices is reported.
// Run: node test/sync-keeps-changes.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail) : ''))); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

class StorageMock {
  constructor() { this._d = new Map(); }
  getItem(k) { return this._d.has(k) ? this._d.get(k) : null; }
  setItem(k, v) { this._d.set(k, String(v)); }
  removeItem(k) { this._d.delete(k); }
}
globalThis.Storage = StorageMock;
const localStorage = new StorageMock();
globalThis.localStorage = localStorage;
globalThis.window = { localStorage, addEventListener() {} };
if (!globalThis.crypto || !globalThis.crypto.subtle) {
  Object.defineProperty(globalThis, 'crypto', { value: require('node:crypto').webcrypto, configurable: true });
}
const Vault = require('../crypto-vault.js');
globalThis.window.MaerminVault = Vault;
const Storage = require('../storage.js');
globalThis.window.MaerminStorage = Storage;
const Sync = require('../sync-engine.js');

const T = (id, x) => Object.assign({ id: String(id), symbol: 'S' + id, quantity: 1, price: 10 }, x);
const setTx = (list) => localStorage.setItem('transactions', JSON.stringify(list));
const ids = (str) => JSON.parse(str || localStorage.getItem('transactions') || '[]').map((t) => t.id + (t.quantity !== 1 ? '(q' + t.quantity + ')' : '')).join(',');

// The open page: it holds the list in memory, writes the whole list back on
// every change (renderer.js) and reads it again when the sync rewrote it.
let page = null, remounts = 0;
function mount() { const list = JSON.parse(localStorage.getItem('transactions') || '[]'); page = { list, map: Sync.trackTxChanges(null, list, null).map }; }
function pageSet(list) {
  page.list = list; setTx(list);
  const r = Sync.trackTxChanges(page.map, list, localStorage.getItem(Sync.TX_META_KEY));
  page.map = r.map;
  if (r.changed) localStorage.setItem(Sync.TX_META_KEY, JSON.stringify(r.meta));
}
let applied = [];
Sync.onChange((ev) => { if (ev.type === 'applied') { applied.push(ev); if (ev.changed) { remounts++; mount(); } } });

function server() {
  const s = { rev: 0, blob: null, puts: 0, onPut: null, failPut: false };
  s.t = {
    get: async () => (s.blob ? { rev: s.rev, blob: s.blob, protected: true } : null),
    put: async (a, base, blob) => {
      s.puts++;
      if (s.onPut) { const f = s.onPut; s.onPut = null; await f(); }
      if (s.failPut) throw new Error('sync-http-413');
      if (base !== s.rev) return { conflict: true, serverRev: s.rev, blob: s.blob };
      s.rev++; s.blob = blob; return { ok: true, rev: s.rev };
    }
  };
  s.data = async () => (await Vault.decryptJSON(s.blob)).data;
  // what another device uploads: fn edits the data of the current copy
  s.other = async (fn) => { const snap = await Vault.decryptJSON(s.blob); fn(snap.data); snap.updatedAt = Date.now(); snap.device = 'B'; s.blob = await Vault.encryptJSON(snap); s.rev++; };
  return s;
}
async function start(init) {
  ['transactions', 'maermin_tx_meta', 'maermin_sync_base', 'maermin_sync_state', 'maermin_portfolios', 'maermin_networth_accounts', 'maermin_notes', 'priceHistory', 'maermin_active_portfolio'].forEach((k) => localStorage.removeItem(k));
  Object.keys(init).forEach((k) => localStorage.setItem(k, typeof init[k] === 'string' ? init[k] : JSON.stringify(init[k])));
  const s = server(); Sync.configure({ transport: s.t });
  await Sync.sync(); mount(); applied = []; remounts = 0; s.puts = 0;
  return s;
}
// the other device deletes booking 2 and sets booking 1 to 50
const otherEdits = (d) => {
  d.transactions = JSON.stringify(JSON.parse(d.transactions).filter((t) => t.id !== '2').map((t) => (t.id === '1' ? T(1, { quantity: 50 }) : t)));
  const n = Date.now() + 5; d.maermin_tx_meta = JSON.stringify({ deleted: { 2: n }, edited: { 1: n } });
};

(async function run() {
  await Vault.create('made-up password for tests');
  await Storage.enableAtRest();

  console.log('booking added during the upload:');
  let s = await start({ transactions: [T(1), T(2), T(3)] });
  await s.other(otherEdits);
  pageSet(page.list.concat([T(4)]));
  s.onPut = async () => { pageSet(page.list.concat([T(5)])); };
  await Sync.sync();
  ok('the deleted booking stays deleted, the edit and both new bookings are kept', ids() === '1(q50),3,4,5', ids());
  ok('the open page shows the same list', page.list.map((t) => t.id).join() === '1,3,4,5', page.list.map((t) => t.id));
  await Sync.sync();
  ok('the other device gets it too', ids((await s.data()).transactions) === '1(q50),3,4,5', ids((await s.data()).transactions));

  console.log('nothing is rewritten without a reason:');
  s = await start({ transactions: [T(1)], maermin_notes: '{"a":1}' });
  pageSet(page.list.concat([T(2)]));
  let r = await Sync.sync();
  ok('only this device changed: uploaded, the app does not open again', r.ok && s.puts === 1 && remounts === 0 && r.appliedLocal === false, { puts: s.puts, remounts, r });
  r = await Sync.sync();
  ok('a second sync finds nothing to do', r.unchanged === true && s.puts === 1, r);
  await s.other((d) => { d.maermin_notes = '{"a":2}'; });
  r = await Sync.sync();
  ok('a change from the other device is taken over once', r.pulled === true && r.appliedLocal === true && remounts === 1 && localStorage.getItem('maermin_notes') === '{"a":2}', { r, remounts });

  console.log('a form that is being filled in:');
  s = await start({ transactions: [T(1), T(2), T(3)] });
  let busy = true;
  Sync.setApplyGate && Sync.setApplyGate(() => !busy);
  await s.other(otherEdits);
  pageSet(page.list.concat([T(4)]));
  r = await Sync.sync();
  ok('the upload goes through, the local rewrite waits', r.waiting === true && remounts === 0 && ids() === '1,2,3,4' && ids((await s.data()).transactions) === '1(q50),3,4', { r, remounts, l: ids() });
  pageSet(page.list.concat([T(5)])); // the form is saved
  busy = false;
  Sync.applyWaiting && Sync.applyWaiting();
  if (Sync.whenApplied) await Sync.whenApplied();
  ok('after the form is closed the change arrives, the saved form is kept', remounts === 1 && ids() === '1(q50),3,4,5', { remounts, l: ids() });
  await Sync.sync();
  ok('and the saved form reaches the other device', ids((await s.data()).transactions) === '1(q50),3,4,5', ids((await s.data()).transactions));

  busy = true;
  pageSet(page.list.concat([T(6)]));
  r = await Sync.sync();
  ok('nothing to change here: the sync does not wait for the form', !r.waiting && Sync.getState().rev === s.rev && Sync.getState().lastSyncAt > 0, r);
  await s.other((d) => { d.maermin_notes = '{"from":"B"}'; });
  await Sync.sync();
  Sync.dropWaiting && Sync.dropWaiting(); // the vault is locked with the form still open
  busy = false;
  r = await Sync.sync();
  ok('locked while waiting: the next sync brings the change', localStorage.getItem('maermin_notes') === '{"from":"B"}', r);

  console.log('failed upload:');
  s = await start({ transactions: [T(1), T(2), T(3)] });
  await s.other(otherEdits);
  pageSet(page.list.concat([T(4)]));
  s.failPut = true;
  let err = null; await Sync.sync().catch((e) => { err = e; });
  ok('the error is reported and the other device\'s changes still arrive', !!err && ids() === '1(q50),3,4', { e: err && err.message, l: ids() });
  s.failPut = false; await Sync.sync();
  ok('the next sync uploads', ids((await s.data()).transactions) === '1(q50),3,4', ids((await s.data()).transactions));

  console.log('clock behind:');
  const real = Date.now;
  s = await start({ transactions: [T(1), T(2)] });
  await s.other((d) => { d.transactions = JSON.stringify([T(1, { quantity: 5 }), T(2, { quantity: 5 })]); const n = real(); d.maermin_tx_meta = JSON.stringify({ deleted: {}, edited: { 1: n, 2: n } }); });
  await Sync.sync();
  Date.now = () => real() - 3600e3;
  pageSet([T(1, { quantity: 7 })]); // edits booking 1, deletes booking 2
  await Sync.sync();
  Date.now = real;
  ok('a later edit and delete win over the older ones', ids() === '1(q7)', ids());
  const back = Sync.trackTxChanges({}, [T(9)], { deleted: { 9: 9000 }, edited: {} }, 5000);
  ok('a restored booking is newer than its deletion', back.meta.edited['9'] > 9000, back.meta);

  console.log('the same entry of a list changed on two devices:');
  s = await start({ transactions: [T(1)], maermin_portfolios: [{ id: 'default' }], priceHistory: '{}' });
  await s.other((d) => { d.maermin_portfolios = JSON.stringify([{ id: 'default', name: 'b' }]); d.priceHistory = '{"b":1}'; });
  localStorage.setItem('maermin_portfolios', JSON.stringify([{ id: 'default', name: 'a' }]));
  localStorage.setItem('priceHistory', '{"a":1}');
  r = await Sync.sync();
  const L = Sync.lostChanges ? Sync.lostChanges(r.conflicts) : null;
  ok('the sync says which list and whose version was kept', L && L.length === 1 && L[0].key === 'maermin_portfolios' && L[0].resolution === 'local', L);
  ok('one-sided changes are not reported', Sync.lostChanges && Sync.lostChanges([{ key: 'maermin_notes', resolution: 'remote' }]).length === 0);
  ok('the message names the list', Sync.conflictText && /[Pp]ortfolio/.test(Sync.conflictText(L)), Sync.conflictText && Sync.conflictText(L));

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
