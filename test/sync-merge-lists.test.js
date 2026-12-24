// Portfolios, accounts, savings plans and other lists are merged entry by entry
// when both devices changed them since the last sync: what either one added
// stays, what either one deleted stays deleted, and only an entry changed on
// both keeps one version - named in the message.
// Run: node test/sync-merge-lists.test.js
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
if (!globalThis.crypto || !globalThis.crypto.subtle) Object.defineProperty(globalThis, 'crypto', { value: require('node:crypto').webcrypto, configurable: true });
const Vault = require('../crypto-vault.js');
globalThis.window.MaerminVault = Vault;
const Storage = require('../storage.js');
globalThis.window.MaerminStorage = Storage;
const Sync = require('../sync-engine.js');

const BASE = 'maermin_sync_base', PF = 'maermin_portfolios';
const s = { rev: 0, blob: null, onPut: null };
const t = {
  get: async () => (s.blob ? { rev: s.rev, blob: s.blob, protected: true } : null),
  put: async (a, base, blob) => {
    if (s.onPut) { const f = s.onPut; s.onPut = null; f(); }
    if (base !== s.rev) return { conflict: true, serverRev: s.rev, blob: s.blob };
    s.rev++; s.blob = blob; return { ok: true, rev: s.rev };
  }
};
const get = (k) => JSON.parse(localStorage.getItem(k));
const set = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const remote = async () => (await Vault.decryptJSON(s.blob)).data;
// what the other device uploads: fn(value) returns the new value of the key
const other = async (k, fn) => { const snap = await Vault.decryptJSON(s.blob); snap.data[k] = JSON.stringify(fn(JSON.parse(snap.data[k]))); snap.updatedAt = Date.now(); snap.device = 'B'; s.blob = await Vault.encryptJSON(snap); s.rev++; };
let used = [];
async function start(init) {
  used.concat([BASE, 'maermin_sync_state', 'maermin_tx_meta', 'transactions']).forEach((k) => localStorage.removeItem(k));
  used = Object.keys(init); s.rev = 0; s.blob = null;
  used.forEach((k) => set(k, init[k]));
  Sync.configure({ transport: t }); await Sync.sync();
}
const ids = (list) => list.map((x) => x.id).join();
const lost = (r) => Sync.lostChanges(r.conflicts);
const P = (id, name) => ({ id, name: name || id.toUpperCase() });

(async function () {
  await Vault.create('made-up password for tests');
  await Storage.enableAtRest();
  let r;

  console.log('added on both devices:');
  await start({ [PF]: [P('default')] });
  await other(PF, (l) => l.concat(P('b')));
  set(PF, get(PF).concat(P('a')));
  r = await Sync.sync();
  ok('both portfolios are kept', ids(get(PF)) === 'default,a,b', get(PF));
  ok('also in the uploaded copy', ids(JSON.parse((await remote())[PF])) === 'default,a,b');
  ok('nothing is reported as lost', lost(r).length === 0 && Sync.conflictText(r.conflicts) === '', r.conflicts);
  ok('a second sync has nothing to do', (await Sync.sync()).unchanged === true);

  console.log('deleted and edited:');
  await start({ [PF]: [P('default'), P('x'), P('y'), P('z')] });
  await other(PF, (l) => l.filter((p) => p.id !== 'x').map((p) => (p.id === 'z' ? P('z', 'new name') : p)));
  set(PF, get(PF).filter((p) => p.id !== 'y').concat(P('a')));
  r = await Sync.sync();
  ok('deleted on either device stays deleted, the edit and the new one arrive', ids(get(PF)) === 'default,z,a' && get(PF)[1].name === 'new name' && !lost(r).length, get(PF));

  console.log('the same entry changed on both devices:');
  await start({ maermin_networth_accounts: [{ id: '1', name: 'Savings', value: 100 }, { id: '2', name: 'House loan', value: 5 }] });
  await other('maermin_networth_accounts', (l) => l.map((a) => Object.assign({}, a, { value: a.value + 1 })));
  set('maermin_networth_accounts', [{ id: '1', name: 'Savings', value: 300 }, { id: '2', name: 'House loan', value: 5 }]);
  r = await Sync.sync();
  ok('this device keeps its version of that entry only', get('maermin_networth_accounts').map((a) => a.value).join() === '300,6', get('maermin_networth_accounts'));
  ok('the message names the list and the entry, and only that one', lost(r).length === 1 && /Accounts \(Savings\)/.test(Sync.conflictText(r.conflicts)) && !/House loan/.test(Sync.conflictText(r.conflicts)), Sync.conflictText(r.conflicts));

  console.log('edited here, deleted there - and the other way round:');
  await start({ maermin_savings_plans: [{ id: 'p', symbol: 'VWCE', amount: 50 }, { id: 'q', symbol: 'IS3N', amount: 20 }] });
  await other('maermin_savings_plans', () => [{ id: 'q', symbol: 'IS3N', amount: 25 }]);
  set('maermin_savings_plans', [{ id: 'p', symbol: 'VWCE', amount: 75 }]);
  r = await Sync.sync();
  ok('the edited entries are kept, never lost', get('maermin_savings_plans').map((p) => p.id + p.amount).join() === 'p75,q25', get('maermin_savings_plans'));
  ok('and both are reported', /VWCE/.test(Sync.conflictText(r.conflicts)) && /IS3N/.test(Sync.conflictText(r.conflicts)), Sync.conflictText(r.conflicts));

  console.log('other shapes:');
  await start({ maermin_rules: { version: 1, rules: [{ id: 'r0' }] }, maermin_notes: { BTC: { text: 'a' }, ETH: { text: 'b' } }, maermin_div_skipped: ['K|1|d'], maermin_tags: { version: 1, tags: { core: { color: '#111', symbols: ['KO'] } } },
    maermin_watchlist: [{ id: '1', symbol: 'KO', category: 'stocks' }] });
  await other('maermin_rules', (o) => ({ version: 1, rules: o.rules.concat({ id: 'rb' }) }));
  await other('maermin_notes', (o) => ({ BTC: o.BTC, SOL: { text: 'c' } }));
  await other('maermin_div_skipped', (l) => l.concat('K|2|d'));
  await other('maermin_tags', (o) => ({ version: 1, tags: Object.assign({ b: { color: '#222', symbols: ['V'] } }, o.tags) }));
  await other('maermin_watchlist', (l) => l.concat({ id: '20', symbol: 'PEP', category: 'stocks' }, { id: '21', symbol: 'V', category: 'stocks' }));
  set('maermin_rules', { version: 1, rules: [{ id: 'r0' }, { id: 'ra' }] });
  set('maermin_notes', { BTC: { text: 'a2' }, ETH: { text: 'b' } });
  set('maermin_div_skipped', ['K|1|d', 'K|3|d']);
  set('maermin_tags', { version: 1, tags: { core: { color: '#111', symbols: ['KO'] }, a: { color: '#333', symbols: [] } } });
  set('maermin_watchlist', [{ id: '1', symbol: 'KO', category: 'stocks' }, { id: '10', symbol: 'PEP', category: 'stocks' }]);
  r = await Sync.sync();
  ok('a list inside an object (rules)', get('maermin_rules').version === 1 && ids(get('maermin_rules').rules) === 'r0,ra,rb', get('maermin_rules'));
  ok('notes per symbol: edit, deletion and addition', JSON.stringify(get('maermin_notes')) === '{"BTC":{"text":"a2"},"SOL":{"text":"c"}}', get('maermin_notes'));
  ok('plain values (deleted automatic dividends)', get('maermin_div_skipped').join() === 'K|1|d,K|3|d,K|2|d', get('maermin_div_skipped'));
  ok('tags', Object.keys(get('maermin_tags').tags).sort().join() === 'a,b,core');
  ok('the same symbol put on both watchlists is there once', get('maermin_watchlist').map((w) => w.symbol).join() === 'KO,PEP,V', get('maermin_watchlist'));

  console.log('left as one value:');
  await start({ maermin_targets: { stocks: 60, crypto: 40 } });
  await other('maermin_targets', () => ({ stocks: 70, crypto: 30 }));
  set('maermin_targets', { stocks: 60, crypto: 30, cash: 10 });
  r = await Sync.sync();
  ok('target allocations are not mixed (they add up to 100)', JSON.stringify(get('maermin_targets')) === '{"stocks":60,"crypto":30,"cash":10}' && lost(r).length === 1, get('maermin_targets'));
  await start({ [PF]: [P('default')] });
  await other(PF, (l) => l.concat(P('b'), P('b')));
  set(PF, [P('default'), { name: 'no id' }]);
  r = await Sync.sync();
  ok('entries without clear ids: one version is kept and reported, as before', get(PF).length === 2 && get(PF)[1].name === 'no id' && lost(r).length === 1, get(PF));

  console.log('changed here while the sync uploads:');
  await start({ [PF]: [P('default')] });
  await other(PF, (l) => l.concat(P('b')));
  set(PF, get(PF).concat(P('a')));
  s.onPut = () => set(PF, [P('default'), P('a'), P('late')]);
  r = await Sync.sync();
  ok('all three are kept', ids(get(PF)) === 'default,a,late,b' && !lost(r).length, get(PF));
  await Sync.sync();
  ok('and reach the copy with the next sync', ids(JSON.parse((await remote())[PF])) === 'default,a,late,b');

  console.log('first sync after the update:');
  await start({ [PF]: [P('default')], maermin_notes: { BTC: { text: 'a' } } });
  { const b = get(BASE); Object.keys(b).forEach((k) => { if (typeof b[k] !== 'string') delete b[k]; }); set(BASE, b); } // as the version before wrote it
  Sync.seedBase();                                                    // the app starts, nothing edited yet
  await other(PF, (l) => l.concat(P('b')));
  set(PF, get(PF).concat(P('a')));
  r = await Sync.sync();
  ok('merged by entry right away', ids(get(PF)) === 'default,a,b' && !lost(r).length, get(PF));

  console.log('privacy:');
  ok('the merge base never travels', (await remote())[BASE] === undefined);

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
