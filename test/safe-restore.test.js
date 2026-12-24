// Restoring a backup and handing over to another tab must be safe
// (review 2026-12, PR 4):
//  - "Use here" saves everything first, also when a save is running;
//  - an encrypted backup is opened before it replaces anything: a wrong password
//    or full storage leaves the vault as it was, also when it is interrupted;
//  - restored data runs through the migrations;
//  - on a synced device a restore is not undone by the next sync;
//  - bookings without an id get one.
// Each "device" below has its own localStorage, IndexedDB and module copies.
// Run: node test/safe-restore.test.js
'use strict';
const fs = require('node:fs'), path = require('node:path');
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail) : ''))); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const root = path.join(__dirname, '..');
if (!globalThis.crypto || !globalThis.crypto.subtle) Object.defineProperty(globalThis, 'crypto', { value: require('node:crypto').webcrypto, configurable: true });

const quota = () => Object.assign(new Error('full'), { name: 'QuotaExceededError' });
function device(o = {}) {
  const d = { disk: o.disk || new Map(), native: o.native || new Map(), delay: 0, full: false, writes: 0, dieAfter: Infinity };
  class Storage {
    getItem(k) { return d.native.has(k) ? d.native.get(k) : null; }
    setItem(k, v) { if (d.full && String(v).length > 5000) throw quota(); d.native.set(k, String(v)); }
    removeItem(k) { d.native.delete(k); }
  }
  const ls = new Storage();
  const W = { localStorage: ls, addEventListener() {}, Storage };
  // a tab that is closed (dieAfter) never finishes this write or a later one
  const write = async (fn) => {
    if (W.MaerminTabLock && !W.MaerminTabLock.canWrite()) return false;
    await wait(d.delay);
    if (++d.writes > d.dieAfter) return new Promise(() => {});
    if (d.full) throw quota();
    return fn();
  };
  W.MaerminIDB = { isSupported: () => o.idb !== false, get: async (k) => (d.disk.has(k) ? d.disk.get(k) : null), set: (k, v) => write(() => { d.disk.set(k, v); return null; }), del: (k) => write(() => { d.disk.delete(k); return null; }) };
  const mods = {};
  const load = (file, name) => {
    const m = { exports: {} };
    new Function('window', 'localStorage', 'Storage', 'module', 'require', 'navigator', fs.readFileSync(path.join(root, file), 'utf8'))(W, ls, Storage, m, (n) => mods[path.basename(n)] || require(path.join(root, path.basename(n))), {});
    mods[file] = m.exports; if (name) W[name] = m.exports;
    return m.exports;
  };
  return Object.assign(d, { W, ls, load, Storage,
    V: load('crypto-vault.js', 'MaerminVault'), S: load('storage.js', 'MaerminStorage'), B: load('backup-engine.js', 'MaerminBackup'),
    M: load('migrations.js', 'MaerminMigrations'), Y: load('sync-engine.js', 'MaerminSync'),
    get: (k) => ls.getItem(k), set: (k, v) => ls.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)) });
}
const PW = 'made-up-password-1', PW2 = 'made-up-password-2';
async function fresh(init, pw, o) { const d = device(o); for (const k in init) d.set(k, init[k]); await d.V.create(pw || PW); await d.S.enableAtRest(); return d; }
async function reopen(a, pw) { const d = device({ disk: a.disk, native: a.native, idb: a.W.MaerminIDB.isSupported() }); await d.V.unlock(pw || PW); d.resumed = await d.S.resume(); return d; }
const T = (id, x) => Object.assign({ id: String(id), type: 'buy', category: 'stocks', symbol: 'S' + id, quantity: 1, price: 10, date: '2026-01-01', portfolioId: 'default' }, x);
const list = (s) => JSON.parse(s || '[]').map((t) => t.id + (t.quantity !== 1 ? '(q' + t.quantity + ')' : '')).join(',');
const ids = (d) => list(d.get('transactions'));
const copy = async (d) => JSON.parse(JSON.stringify(await d.S.exportEncryptedBackup()));
const fails = (p) => Promise.resolve(p).then(() => null, (e) => (e && e.message) || String(e));
function commit(d, next) { // what the app does when the booking list changes
  const prev = d.Y.trackTxChanges(null, JSON.parse(d.get('transactions') || '[]'), null).map;
  d.set('transactions', next);
  const r = d.Y.trackTxChanges(prev, next, d.get('maermin_tx_meta'));
  if (r.changed) d.set('maermin_tx_meta', r.meta);
}
function server() {
  const s = { rev: 0, blob: null, puts: 0 };
  s.t = () => ({ get: async () => (s.blob ? { rev: s.rev, blob: s.blob, protected: true } : null),
    put: async (a, b, blob) => { s.puts++; if (b !== s.rev) return { conflict: true, serverRev: s.rev, blob: s.blob }; s.rev++; s.blob = blob; return { ok: true, rev: s.rev }; } });
  return s;
}
async function pair(init) {
  const s = server(), a = await fresh(init);
  a.Y.configure({ transport: s.t() }); await a.Y.sync(); await a.S.flush(); await wait(80);
  const b = device({ disk: new Map(a.disk), native: new Map(a.native) });
  b.native.delete('maermin_device_id'); await b.V.unlock(PW); await b.S.resume();
  b.Y.configure({ transport: s.t() }); await b.Y.sync();
  return { s, a, b };
}

(async function run() {
  console.log('"Use here" in another tab:');
  for (const saving of [false, true]) {
    const a = await fresh({ transactions: [T(1)] });
    const TL = a.load('tab-lock.js');
    const lk = TL.create({ locks: { request: (n, o, cb) => Promise.resolve((cb || o)({})) }, onFlush: () => (a.S.settle || a.S.flush)() });
    await lk.start(); a.W.MaerminTabLock = { canWrite: lk.canWrite }; TL.installGuard(a.Storage.prototype, a.ls, lk.canWrite);
    lk.onChange((r) => { if (r === 'reader') a.V.lock(); });
    a.delay = 30;
    if (saving) { a.set('priceHistory', '{"p":1}'); a.S.flush(); await wait(5); }
    a.set('transactions', [T(1), T(2)]);
    const err = await fails(lk.giveUp()); await a.V.lockSettled(); await wait(150);
    a.W.MaerminTabLock = null;
    ok('the last booking reaches the other tab' + (saving ? ', also while a save is running' : ''), !err && ids(await reopen(a)) === '1,2', { err, l: ids(await reopen(a)) });
  }

  console.log('encrypted backup, wrong password:');
  const foreign = await copy(await fresh({ transactions: [T(9)] }, PW2));
  for (const idb of [true, false]) {
    const a = await fresh({ transactions: [T(1)] }, PW, { idb });
    const e = await fails(a.S.importEncryptedBackup(foreign, 'a wrong guess'));
    ok('refused, nothing replaced (' + (idb ? 'IndexedDB' : 'localStorage') + ')', e === 'bad-password' && ids(a) === '1' && ids(await reopen(a)) === '1', e);
    ok('the right one restores it', (await fails(a.S.importEncryptedBackup(foreign, PW2))) === null && ids(await reopen(a, PW2)) === '9');
  }
  {
    const a = await fresh({ transactions: [T(1), T(2)] });
    const rec = await a.V.enrollRecovery();
    const o = a.S.openEncryptedBackup ? await a.S.openEncryptedBackup(await copy(a), rec.code) : null;
    ok('a recovery code opens it as well', !!o && list(o.data.transactions) === '1,2');
  }

  console.log('encrypted backup, storage full:');
  for (const idb of [true, false]) {
    const big = await copy(await fresh({ transactions: [T(7, { notes: 'x'.repeat(20000) })] }, PW2));
    const a = await fresh({ transactions: [T(1)] }, PW, { idb });
    a.full = true;
    const e = await fails(a.S.importEncryptedBackup(big, PW2));
    a.full = false;
    ok('says so and the old vault still opens (' + (idb ? 'IndexedDB' : 'localStorage') + ')', e !== null && e !== 'bad-password' && ids(await reopen(a)) === '1', e);
    a.set('transactions', [T(1), T(2)]); await a.S.flush();
    ok('and still saves', ids(await reopen(a)) === '1,2');
  }

  console.log('encrypted backup, tab closed in the middle:');
  {
    let bad = [], tested = 0;
    for (let n = 0; n < 40; n++) {
      const a = await fresh({ transactions: [T(1)], maermin_notes: 'old' });
      const b = await copy(await fresh({ transactions: [T(9)], maermin_notes: 'new' }, PW2));
      a.writes = 0; a.dieAfter = n;
      let done = false;
      a.S.importEncryptedBackup(b, PW2).then(() => { done = true; }, () => { done = true; });
      while (!done && a.writes <= n) await wait(5); // finished, or stuck at write n + 1
      await wait(20);
      let r = await reopen(a, PW).catch(() => null), which = 'old';
      if (!r) { r = await reopen(a, PW2).catch(() => null); which = 'new'; }
      const state = r && r.resumed ? ids(r) + r.get('maermin_notes') : 'nothing opens';
      if (state !== (which === 'old' ? '1old' : '9new')) bad.push([n, which, state]);
      tested++;
      if (done) break;
    }
    ok('after every single write either the old or the new vault is complete (' + tested + ' cases)', !bad.length && tested > 3, bad);
  }
  {
    const a = await fresh({ transactions: [T(1)] }), b = await copy(await fresh({ transactions: [T(9)] }, PW2));
    a.delay = 20; a.set('transactions', [T(1), T(2)]); a.S.flush(); await wait(5);
    await a.S.importEncryptedBackup(b, PW2); a.set('transactions', [T(1), T(2), T(3)]); await wait(200);
    // the vault meta is random base64, which can contain "S3" by chance
    ok('a save running at the same time does not mix in', ids(await reopen(a, PW2)) === '9' && ![...a.native].some(([k, v]) => k !== 'maermin_vault_meta' && /S3/.test(v)));
  }

  console.log('old encrypted backup:');
  {
    const old = await copy(await fresh({ transactions: [{ type: 'buy', symbol: 'X', quantity: 1, price: 1, date: '2024-01-01' }] }));
    const a = await fresh({}); a.M.setVersion(a.M.LATEST);
    await a.S.importEncryptedBackup(old, PW);
    const r = await reopen(a);
    ok('the migrations run on it', r.M.pending().length === r.M.LATEST, r.M.pending().length);
  }

  console.log('restore on a synced device:');
  for (const mode of ['replace', 'merge']) {
    for (const plain of [false, true]) {
      const { s, a, b } = await pair({ transactions: [T(1), T(2), T(3)], maermin_notes: '{"n":"good"}' });
      const bak = plain ? a.B.snapshot({ storage: a.ls }) : await copy(a);
      await wait(5);
      commit(a, [T(1, { quantity: 9 }), T(3), T(4)]); a.set('maermin_notes', '{"n":"later"}');
      await a.Y.sync(); await b.Y.sync();
      if (a.Y.prepareRestore) a.Y.prepareRestore(mode);
      if (plain) { a.B.restore(bak); await a.S.flush(); await wait(80); } else await a.S.importEncryptedBackup(bak, PW);
      const r = await reopen(a); r.Y.configure({ transport: s.t() });
      await r.Y.sync();
      const want = mode === 'replace' ? '1,2,3' : '1(q9),2,3,4', note = mode === 'replace' ? '{"n":"good"}' : '{"n":"later"}';
      const sorted = (x) => x.split(',').sort().join(',');
      ok(mode + ' (' + (plain ? 'plain' : 'encrypted') + '): the restored device', sorted(ids(r)) === want && r.get('maermin_notes') === note, [ids(r), r.get('maermin_notes')]);
      commit(b, JSON.parse(b.get('transactions')).concat([T(8)])); // the other device goes on working
      await b.Y.sync(); await r.Y.sync();
      ok(mode + ' (' + (plain ? 'plain' : 'encrypted') + '): the other device follows and keeps its new booking', sorted(ids(b)) === want + ',8' && sorted(ids(r)) === want + ',8' && b.get('maermin_notes') === note, [ids(b), ids(r), b.get('maermin_notes')]);
    }
  }
  {
    const { s, a } = await pair({ transactions: [T(1)] });
    let release; const t = s.t();
    a.Y.configure({ transport: { get: t.get, put: async (...x) => { await new Promise((r) => { release = r; }); return t.put(...x); } } });
    s.blob = await a.V.encryptJSON({ v: 1, updatedAt: Date.now(), device: 'B', data: { transactions: JSON.stringify([T(1), T(5)]) } }); s.rev++;
    commit(a, [T(1), T(2)]);
    const p = a.Y.sync();
    for (let i = 0; i < 1000 && !release; i++) await wait(5); // until the upload has begun
    if (a.Y.pause) a.Y.pause();
    a.set('transactions', [T(77)]); release(); await fails(p); await wait(60);
    ok('a sync under way does not write into restored data', ids(a) === '77', ids(a));
  }

  console.log('bookings without an id:');
  {
    const { withIds, unionTransactions } = device().Y;
    const raw = [{ symbol: 'A', quantity: 1, date: '2026-01-02' }, { symbol: 'B', quantity: 1 }, { symbol: 'A', quantity: 1, date: '2026-01-02' }, T(1)];
    const x = withIds ? withIds(raw) : raw, y = withIds ? withIds(JSON.parse(JSON.stringify(raw))) : raw;
    ok('each gets its own id, the same on every device', new Set(x.map((t) => t.id)).size === 4 && x.every((t) => t.id) && x[3].id === '1' && JSON.stringify(x) === JSON.stringify(y), x.map((t) => t.id));
    ok('a list with ids is returned unchanged', !!withIds && withIds(x) === x);
    ok('an id already in use is replaced', !!withIds && withIds([T(1), T(2)], [T(1)]).map((t) => t.id === '1').join() === 'false,false');
    const u = JSON.parse(unionTransactions(JSON.stringify(x), JSON.stringify(raw)).str);
    ok('a sync with a device that has not given ids yet makes no doubles', u.length === 4, u.length);
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
