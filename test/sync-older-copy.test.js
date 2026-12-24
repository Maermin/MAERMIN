// The copy at the sync destination went back in time: Dropbox or a NAS brought
// back an earlier version, or a new Worker got its data from a device that was
// behind. Taking it as it is would remove newer bookings, so the sync stops and
// the user decides (sync-engine.js, olderCost / resolveOlder).
// Run: node test/sync-older-copy.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail) : ''))); }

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
const KEYS = ['transactions', 'maermin_tx_meta', 'maermin_sync_base', 'maermin_sync_state', 'maermin_portfolios'];
const list = (d) => JSON.parse((d ? d.transactions : localStorage.getItem('transactions')) || '[]').map((t) => t.id + (t.quantity !== 1 ? '(q' + t.quantity + ')' : '')).sort().join(',');
// Change the bookings like the open page does, with the change log.
function edit(next) {
  const map = Sync.trackTxChanges(null, JSON.parse(localStorage.getItem('transactions') || '[]'), null).map;
  localStorage.setItem('transactions', JSON.stringify(next));
  localStorage.setItem(Sync.TX_META_KEY, JSON.stringify(Sync.trackTxChanges(map, next, localStorage.getItem(Sync.TX_META_KEY)).meta));
}
const srv = { rev: 0, blob: null, puts: 0 };
const transport = {
  get: async () => (srv.blob ? { rev: srv.rev, blob: srv.blob, protected: true } : null),
  put: async (a, base, blob) => { srv.puts++; if (base !== srv.rev) return { conflict: true, serverRev: srv.rev, blob: srv.blob }; srv.rev++; srv.blob = blob; return { ok: true, rev: srv.rev }; }
};
const remote = async () => (await Vault.decryptJSON(srv.blob)).data;
// A second device: its own storage, the same vault.
const save = () => Object.fromEntries(KEYS.map((k) => [k, localStorage.getItem(k)]));
const load = (s) => KEYS.forEach((k) => { if (s[k] == null) localStorage.removeItem(k); else localStorage.setItem(k, s[k]); });
const attempt = () => Sync.sync().then((r) => ({ r }), (e) => ({ e }));

// Rev 1: booking 1 to 3 (3 is deleted later). Rev 3: 1 changed, 2, 4, 5 and a new portfolio.
async function rolledBack() {
  KEYS.forEach((k) => localStorage.removeItem(k)); srv.rev = 0; srv.blob = null;
  Sync.configure({ transport });
  edit([T(1), T(2), T(3)]); localStorage.setItem('maermin_portfolios', '["A"]');
  await Sync.sync(); const old = { rev: srv.rev, blob: srv.blob };
  edit([T(1, { quantity: 9 }), T(2), T(4)]); await Sync.sync();
  edit([T(1, { quantity: 9 }), T(2), T(4), T(5)]); localStorage.setItem('maermin_portfolios', '["A","B"]'); await Sync.sync();
  Object.assign(srv, old); srv.puts = 0;
}

(async () => {
  await Vault.create('made-up password for tests');

  console.log('an older copy at the destination:');
  await rolledBack();
  let a = await attempt();
  ok('it is not taken over: every booking stays', list() === '1(q9),2,4,5', list());
  ok('the sync stops and says why', a.e && a.e.code === 'older-copy', a.e ? a.e.message : a.r);
  ok('nothing is uploaded meanwhile', srv.puts === 0 && srv.rev === 1);
  const o = (Sync.getState().lastError || {}).older || {};
  ok('it counts what the copy lacks', o.missing === 2 && o.changed === 1 && o.back === 1 && (o.what || []).join() === 'maermin_portfolios', o);
  ok('the badge shows an error, not "Enabled"', Sync.statusOf(Sync.getState()).state === 'error');

  await rolledBack();
  edit([T(1, { quantity: 9 }), T(2), T(4), T(5), T(6)]);
  a = await attempt();
  ok('with a new booking here it stops too: portfolios would go back', a.e && a.e.code === 'older-copy' && localStorage.getItem('maermin_portfolios') === '["A","B"]', localStorage.getItem('maermin_portfolios'));

  console.log('keep this device\'s data:');
  await rolledBack();
  const other = save(); // another device on the newest state
  await attempt();
  await Sync.resolveOlder('combine');
  ok('everything newer stays, the deleted booking stays deleted', list() === '1(q9),2,4,5' && localStorage.getItem('maermin_portfolios') === '["A","B"]', list());
  ok('the destination is up to date again', list(await remote()) === '1(q9),2,4,5' && (await remote()).maermin_portfolios === '["A","B"]' && srv.rev === 2);
  ok('the error is gone', Sync.statusOf(Sync.getState()).state === 'ok' && !Sync.getState().lastError);
  load(other); // its revision (3) is above the repaired copy's (2)
  a = await attempt();
  ok('another device takes the repaired copy without a question', a.r && a.r.ok && list() === '1(q9),2,4,5', a.e && a.e.message);

  await rolledBack();
  const snap = await Vault.decryptJSON(srv.blob); // the older copy got a booking of its own (a device that was behind)
  snap.data.transactions = JSON.stringify(JSON.parse(snap.data.transactions).concat(T(7)));
  srv.blob = await Vault.encryptJSON(snap); srv.rev = 2;
  await attempt(); await Sync.resolveOlder('combine');
  ok('a booking only the older copy has is added', list() === '1(q9),2,4,5,7' && list(await remote()) === '1(q9),2,4,5,7', list());

  console.log('use the older copy:');
  await rolledBack(); await attempt();
  await Sync.resolveOlder('copy');
  ok('this device has the state of the copy', list() === '1,2,3' && localStorage.getItem('maermin_portfolios') === '["A"]', list());
  a = await attempt();
  ok('the next sync is an ordinary one', a.r && a.r.ok && list() === '1,2,3', a.e && a.e.message);

  await rolledBack(); await attempt();
  const s2 = await Vault.decryptJSON(srv.blob); s2.data.transactions = JSON.stringify([T(1)]); srv.blob = await Vault.encryptJSON(s2);
  a = await Sync.resolveOlder('copy').then((r) => ({ r }), (e) => ({ e }));
  ok('the answer counts only for the copy the user was asked about', a.e && a.e.code === 'older-copy' && list() === '1(q9),2,4,5', list());

  console.log('no question where nothing is at stake:');
  await rolledBack();
  await Sync.resolveOlder('combine').catch(() => {});
  KEYS.forEach((k) => localStorage.removeItem(k)); srv.rev = 0; srv.blob = null; edit([T(1), T(2)]); await Sync.sync();
  const s3 = await Vault.decryptJSON(srv.blob);
  s3.data.transactions = JSON.stringify([T(1)]); s3.data[Sync.TX_META_KEY] = JSON.stringify({ deleted: { 2: Date.now() + 5 }, edited: {} });
  srv.blob = await Vault.encryptJSON(s3); srv.rev = 2;
  a = await attempt();
  ok('a deletion on another device still arrives', a.r && a.r.ok && list() === '1', list());
  srv.blob = await Vault.encryptJSON(Object.assign({}, s3, { data: Object.assign({}, s3.data, { transactions: JSON.stringify([]) }) }));
  a = await attempt();
  ok('the same revision with other bookings is another copy: it asks', a.e && a.e.code === 'older-copy' && list() === '1', list());

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
