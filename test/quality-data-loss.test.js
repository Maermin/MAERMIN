// Data must survive a lock during a save, a sync during an edit, a damaged
// record and a key replacement (quality audit 2026-12-23, B-10 to B-13, B-17).
// The real vault, storage, sync and attachment modules on an in-memory
// IndexedDB with a write delay. Run: node test/quality-data-loss.test.js
'use strict';
const cp = require('node:child_process');
const path = require('node:path');

const CASES = ['lock', 'damaged', 'sync', 'conflict', 'rotate', 'crash'];
const which = process.argv[2];
if (!which) {
  // each case in its own process: the modules keep state
  let bad = 0;
  for (const c of CASES) if (cp.spawnSync(process.execPath, [__filename, c], { stdio: 'inherit' }).status) bad++;
  console.log('\n' + (CASES.length - bad) + ' groups passed, ' + bad + ' failed');
  process.exit(bad ? 1 : 0);
}

let failed = 0;
function ok(name, cond, detail) {
  if (cond) console.log('  ✓ ' + name);
  else { failed++; console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail) : '')); }
}
const PW = 'demo-password-1';
class StorageMock {
  constructor() { this._d = new Map(); }
  getItem(k) { return this._d.has(k) ? this._d.get(k) : null; }
  setItem(k, v) { this._d.set(k, String(v)); }
  removeItem(k) { this._d.delete(k); }
}
globalThis.Storage = StorageMock;
const ls = new StorageMock();
globalThis.localStorage = ls;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const disk = new Map();
let delay = 0, failWrites = false;
const idb = {
  isSupported: () => true,
  get: async (k) => (disk.has(k) ? disk.get(k) : null),
  set: async (k, v) => { await wait(delay); if (failWrites) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); disk.set(k, String(v)); return null; },
  del: async (k) => { disk.delete(k); return null; }
};
const useIdb = which !== 'sync' && which !== 'conflict';
globalThis.window = { localStorage: ls, addEventListener() {} };
if (useIdb) window.MaerminIDB = idb;
const root = path.join(__dirname, '..');
const V = require(path.join(root, 'crypto-vault.js'));
window.MaerminVault = V;
const S = require(path.join(root, 'storage.js'));
window.MaerminStorage = S;
const tx = () => ls.getItem('transactions');

const groups = {
  async lock() {
    console.log('B-10: locking while a save is running:');
    ls.setItem('transactions', '["A"]'); ls.setItem('maermin_notes', 'n1');
    await S.enableAtRest();
    const reopen = async () => { await V.unlock(PW); await S.resume(); };
    delay = 40;
    ls.setItem('maermin_notes', 'n2'); S.flush(); await wait(5);
    ls.setItem('transactions', '["A","B"]');
    V.lock(); await V.lockSettled(); await reopen();
    ok('the edit made during the save is kept', tx() === '["A","B"]', tx());
    ok('the running save is kept too', ls.getItem('maermin_notes') === 'n2', ls.getItem('maermin_notes'));

    ls.setItem('maermin_notes', 'n3'); S.flush(); await wait(5);
    ls.setItem('maermin_notes', 'n4');
    V.lock(); await V.lockSettled(); await reopen();
    ok('the newer value of the same key wins', ls.getItem('maermin_notes') === 'n4', ls.getItem('maermin_notes'));

    ls.setItem('maermin_notes', 'n5'); S.flush(); await wait(5);
    ls.setItem('transactions', '["A","B","C"]');
    V.lock(); await reopen(); // unlocked again before the final save has ended
    ok('unlocking at once waits for the final save', tx() === '["A","B","C"]' && ls.getItem('maermin_notes') === 'n5', [tx(), ls.getItem('maermin_notes')]);

    ls.removeItem('maermin_notes'); S.flush(); await wait(5);
    ls.setItem('transactions', '["D"]');
    V.lock(); await V.lockSettled(); await reopen();
    ok('a removed key stays removed', ls.getItem('maermin_notes') === null && tx() === '["D"]', [ls.getItem('maermin_notes'), tx()]);
  },

  async damaged() {
    console.log('B-17: one record that cannot be decrypted:');
    ls.setItem('transactions', '["A"]'); ls.setItem('maermin_notes', 'n1');
    await S.enableAtRest(); await S.flush();
    let hit;
    for (const k of [...disk.keys()].filter((x) => x.startsWith('r:'))) { try { await V.decrypt(disk.get(k), 'rec:transactions'); hit = k; } catch (e) { /* another record */ } }
    const good = disk.get(hit), bad = good.slice(0, -6) + (good.slice(-6, -2) === 'AAAA' ? 'BBBB' : 'AAAA') + good.slice(-2);
    V.lock(); await V.lockSettled();
    disk.set(hit, bad);
    await V.unlock(PW); await S.resume();
    ok('the rest opens', ls.getItem('maermin_notes') === 'n1');
    ok('the damaged key is reported', JSON.stringify(S.damagedKeys && S.damagedKeys()) === '["transactions"]', S.damagedKeys && S.damagedKeys());
    ls.setItem('transactions', '[]'); ls.setItem('maermin_notes', 'n2'); await S.flush();
    ok('the empty default does not replace the record', disk.get(hit) === bad);
    ok('it is left out of the copy for sync and backup', !('transactions' in S.snapshotPlaintext()));
    V.lock(); await V.lockSettled(); await V.unlock(PW); await S.resume();
    ok('other data is still saved', ls.getItem('maermin_notes') === 'n2');
    ok('still reported after the next unlock', !!S.damagedKeys && S.damagedKeys().length === 1);
    let refused = false;
    await S.rekey(await V.prepareRotation(PW)).catch((e) => { refused = e.message === 'damaged-data'; });
    ok('the key is not replaced while a record is damaged (it would be deleted)', refused && disk.get(hit) === bad);
    // the user restores a backup file
    require(path.join(root, 'backup-engine.js')).restore({ store: { transactions: '["A","restored"]' } });
    await S.flush(); V.lock(); await V.lockSettled(); await V.unlock(PW); await S.resume();
    ok('restoring a backup repairs it', tx() === '["A","restored"]' && S.damagedKeys && S.damagedKeys().length === 0, tx());
  },

  async sync() {
    console.log('B-11: editing while a sync is running:');
    const { ids, set, other, server, Y, hook } = await syncSetup();
    await other(['a', 'o1']);
    hook.get = async () => { hook.get = null; set(['a', 'mine']); };
    await Y.sync();
    ok('an edit during a pull stays here', ids() === 'a,mine,o1' || ids() === 'a,o1,mine', ids());
    await Y.sync();
    ok('and reaches the destination', (await server()).includes('mine'), await server());

    set(['a', 'mine', 'o1', 'b']); await other(['a', 'mine', 'o1', 'o2']);
    hook.get = async () => { hook.get = null; set(['a', 'mine', 'o1', 'b', 'late']); };
    await Y.sync(); await Y.sync();
    ok('an edit during a merge stays and is uploaded', ids().includes('late') && (await server()).includes('late') && ids().includes('o2'), [ids(), await server()]);

    set(['a', 'mine', 'o1', 'b', 'late', 'o2', 'c']);
    hook.put = async () => { hook.put = null; set(['a', 'mine', 'o1', 'b', 'late', 'o2', 'c', 'during-put']); await other(['a', 'mine', 'o1', 'b', 'late', 'o2', 'o3']); };
    await Y.sync(); await Y.sync();
    ok('an edit during an upload that conflicts stays', ids().includes('during-put') && ids().includes('o3') && (await server()).includes('during-put'), [ids(), await server()]);
  },

  async conflict() {
    console.log('B-12: other devices write twice in between:');
    const { ids, set, other, server, Y, hook } = await syncSetup();
    set(['a', 'mine']); await other(['a', 'o1']);
    let n = 0;
    hook.put = async () => { n++; if (n <= 2) await other(['a', 'o1', 'o' + (n + 1)]); };
    const r = await Y.sync().then((x) => x, (e) => ({ err: e.message }));
    ok('the sync says it did not get through', r.err === 'sync-conflict', r);
    ok('the local change is still here', ids().includes('mine'), ids());
    const r2 = await Y.sync();
    ok('the next sync uploads it', r2.ok && (await server()).includes('mine') && ids().includes('mine'), [r2, ids(), await server()]);
  },

  async rotate() {
    console.log('B-13: documents after replacing the encryption key:');
    ls.setItem('transactions', '["A"]'); await S.enableAtRest();
    const A = require(path.join(root, 'attachments.js'));
    const m1 = await A.add('t1', new File([new Uint8Array([1, 2, 3])], 'one.pdf', { type: 'application/pdf' }));
    const m2 = await A.add('t2', new File([new Uint8Array([4, 5])], 'two.pdf', { type: 'application/pdf' }));
    const rotate = async () => {
      const h = await V.prepareRotation(PW);
      if (A.stageRekey) await A.stageRekey(h);
      await S.rekey(h);
      if (A.finishRekey) await A.finishRekey();
    };
    await rotate();
    const read = async (t, m) => { try { return Buffer.from(await (await A.open(t, m.id)).arrayBuffer()).toString('hex'); } catch (e) { return e.message; } };
    ok('both documents open', (await read('t1', m1)) === '010203' && (await read('t2', m2)) === '0405', [await read('t1', m1), await read('t2', m2)]);
    ok('the list is readable', !(await A.list('t1')).unreadable && (await A.list('t1')).items.length === 1);
    ok('nothing temporary is left', ![...disk.keys()].some((k) => /:next$/.test(k)), [...disk.keys()].filter((k) => /:next$/.test(k)));
    await A.add('t1', new File([new Uint8Array([9])], 'three.pdf', { type: 'application/pdf' }));
    ok('adding another keeps the first', (await A.list('t1')).items.length === 2);
    // storage full while the copies are written: nothing changes
    const h = await V.prepareRotation(PW);
    failWrites = true;
    const err = A.stageRekey ? await A.stageRekey(h).then(() => null, (e) => e.message) : 'missing';
    failWrites = false;
    if (A.finishRekey) await A.finishRekey();
    ok('storage full: refused, the documents still open', !!err && err !== 'missing' && (await read('t1', m1)) === '010203', err);
    const auth = require('node:fs').readFileSync(path.join(root, 'auth.js'), 'utf8');
    const at = auth.indexOf('stageRekey('), commit = auth.indexOf('Storage.rekey(h)');
    ok('auth.js stages the documents before the key changes', at > 0 && at < commit, [at, commit]);
  },

  async crash() {
    console.log('B-13: the app is closed in the middle of the replacement:');
    ls.setItem('transactions', '["A"]'); await S.enableAtRest();
    const file = path.join(root, 'attachments.js');
    let A = require(file);
    const m1 = await A.add('t1', new File([new Uint8Array([1, 2, 3])], 'one.pdf', { type: 'application/pdf' }));
    if (!A.stageRekey) return ok('documents are staged', false);
    const restart = () => { delete require.cache[require.resolve(file)]; A = require(file); };
    const hex = async () => { try { return Buffer.from(await (await A.open('t1', m1.id)).arrayBuffer()).toString('hex'); } catch (e) { return e.message; } };
    let h = await V.prepareRotation(PW);
    await A.stageRekey(h); restart();
    ok('closed before the key changed: the old copy opens', (await hex()) === '010203', await hex());
    ok('the staged copy is dropped', ![...disk.keys()].some((k) => /:next$/.test(k)));
    h = await V.prepareRotation(PW);
    await A.stageRekey(h); await S.rekey(h); restart();
    ok('closed after the key changed: the new copy opens', (await hex()) === '010203' && (await A.list('t1')).items.length === 1, await hex());
    ok('nothing temporary is left', ![...disk.keys()].some((k) => /:next$/.test(k)));
  }
};

async function syncSetup() {
  const Y = require(path.join(root, 'sync-engine.js'));
  let store = null;
  const hook = {};
  const transport = {
    get: async () => { const r = store && { rev: store.rev, blob: store.blob }; if (hook.get) await hook.get(); return r; },
    put: async (a, base, blob) => {
      if (hook.put) await hook.put();
      if ((store ? store.rev : 0) !== base) return { conflict: true, serverRev: store.rev, blob: store.blob };
      store = { rev: base + 1, blob };
      return { ok: true, rev: store.rev };
    }
  };
  const row = (id) => ({ id, symbol: id, quantity: 1 });
  const ids = () => JSON.parse(tx() || '[]').map((t) => t.id).join();
  const set = (a) => ls.setItem('transactions', JSON.stringify(a.map(row)));
  const other = async (a) => { store = { rev: store.rev + 1, blob: await V.encryptJSON({ v: 1, updatedAt: Date.now(), device: 'other', data: { transactions: JSON.stringify(a.map(row)) } }) }; };
  const server = async () => JSON.parse((await V.decryptJSON(store.blob)).data.transactions).map((t) => t.id).join();
  await S.enableAtRest();
  set(['a']); Y.configure({ transport }); await Y.sync();
  return { ids, set, other, server, Y, hook };
}

(async () => {
  await V.create(PW);
  await groups[which]();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('  ✗ ' + which + ' stopped: ' + (e && e.stack)); process.exit(1); });
