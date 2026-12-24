// The encrypted backup also carries the settings that change figures and tax
// (tax country, tax settings, Basiszins, brokers abroad ...) and the display
// settings, in an encrypted part of their own. Files without that part restore
// as before. Each "device" has its own storage and module copies.
// Run: node test/backup-settings.test.js
'use strict';
const fs = require('node:fs'), path = require('node:path');
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail) : ''))); }
const root = path.join(__dirname, '..');
if (!globalThis.crypto || !globalThis.crypto.subtle) Object.defineProperty(globalThis, 'crypto', { value: require('node:crypto').webcrypto, configurable: true });

function device(storageFile) {
  const native = new Map(), disk = new Map();
  class Storage {
    getItem(k) { return native.has(k) ? native.get(k) : null; }
    setItem(k, v) { native.set(k, String(v)); }
    removeItem(k) { native.delete(k); }
  }
  const ls = new Storage(), W = { localStorage: ls, addEventListener() {}, Storage };
  W.MaerminIDB = { isSupported: () => true, get: async (k) => (disk.has(k) ? disk.get(k) : null), set: async (k, v) => { disk.set(k, v); }, del: async (k) => { disk.delete(k); } };
  const load = (file, name) => {
    const m = { exports: {} };
    new Function('window', 'localStorage', 'Storage', 'module', 'require', 'navigator', fs.readFileSync(path.resolve(root, file), 'utf8'))(W, ls, Storage, m, (n) => require(path.join(root, path.basename(n))), {});
    W[name] = m.exports;
    return m.exports;
  };
  return { W, native, disk, V: load('crypto-vault.js', 'MaerminVault'), S: load(storageFile || 'storage.js', 'MaerminStorage'), B: load('backup-engine.js', 'MaerminBackup'),
    get: (k) => ls.getItem(k), set: (k, v) => ls.setItem(k, v) };
}
const PW = 'made-up-password-1', PW2 = 'made-up-password-2';
async function fresh(init, pw, file) { const d = device(file); await d.V.create(pw || PW); await d.S.enableAtRest(); for (const k in init) d.set(k, init[k]); return d; }
const copy = async (d) => JSON.parse(JSON.stringify(await d.S.exportEncryptedBackup()));
const fails = (p) => Promise.resolve(p).then(() => null, (e) => (e && e.message) || String(e));
async function reopen(d, pw) { // the reload after a restore
  const n = device(); d.native.forEach((v, k) => n.native.set(k, v)); d.disk.forEach((v, k) => n.disk.set(k, v));
  await n.V.unlock(pw); await n.S.resume(); return n;
}

const TX = JSON.stringify([{ id: '1', type: 'buy', category: 'stocks', symbol: 'S1', quantity: 1, price: 10, date: '2026-01-01' }]);
const SETTINGS = { taxJurisdiction: 'at', maermin_tax_settings: '{"allowance":801}', maermin_basiszins_overrides: '{"2026":2.5}', maermin_kap_foreign: '["pf-abroad"]',
  maermin_datev_accounts: '{"bank":"1810"}', maermin_risk_monitor: '{"dd":20}', maermin_div_autobook: '1', maermin_dashboard_layout: '["a"]', theme: 'black', currency: 'EUR',
  privacyMode: 'true', maermin_language: 'de', maermin_ui_mode: 'advanced', maermin_gross_net: 'net', maermin_hicp_geo: 'DE', maermin_shared_prices: '1' };

(async function () {
  const a = await fresh(Object.assign({ transactions: TX }, SETTINGS));
  a.native.set('maermin_device_id', 'dev-a'); a.native.set('maermin_onboarded', '1');
  const file = await copy(a);

  console.log('the file:');
  ok('every setting of the unencrypted backup is covered by this test', a.B.KEYS.filter((k) => !a.S.isSensitive(k)).sort().join() === Object.keys(SETTINGS).sort().join(), a.B.KEYS.filter((k) => !a.S.isSensitive(k)));
  ok('format and version stay, the settings are a part of their own', file.format === 'maermin-vault-backup' && file.v === 1 && typeof file.settings === 'string', Object.keys(file));
  ok('nothing in it is readable', !/pf-abroad|1810|taxJurisdiction/.test(JSON.stringify(file)));
  const opened = await a.S.openEncryptedBackup(file, PW);
  ok('opened with the password: all settings, and only those', JSON.stringify(Object.keys(opened.settings || {}).sort()) === JSON.stringify(Object.keys(SETTINGS).sort()), opened.settings);
  ok('the bookings part holds what it held before', !Object.keys(opened.data).some((k) => k in SETTINGS) && opened.data.transactions === TX);

  console.log('restore on a new device:');
  {
    const b = await fresh({ taxJurisdiction: 'de' }, PW2);
    await b.S.importEncryptedBackup(file, PW);
    const c = await reopen(b, PW);
    ok('bookings and every setting are there', c.get('transactions') === TX && Object.keys(SETTINGS).every((k) => c.get(k) === SETTINGS[k]), Object.keys(SETTINGS).filter((k) => c.get(k) !== SETTINGS[k]));
    ok('marks of the other device are not taken over', c.get('maermin_device_id') !== 'dev-a' && c.get('maermin_onboarded') === null);
  }

  console.log('what the backup does not set:');
  {
    const plain = await copy(await fresh({ transactions: TX, taxJurisdiction: 'de' }));
    const b = await fresh({ taxJurisdiction: 'ch', maermin_kap_foreign: '["x"]', maermin_basiszins_overrides: '{"2025":9}', theme: 'light', maermin_language: 'de' }, PW2);
    await b.S.importEncryptedBackup(plain, PW);
    ok('a tax setting that was on its default goes back to it', b.get('taxJurisdiction') === 'de' && b.get('maermin_kap_foreign') === null && b.get('maermin_basiszins_overrides') === null);
    ok('theme and language of this device stay', b.get('theme') === 'light' && b.get('maermin_language') === 'de');
  }

  console.log('adding to newer synced data:');
  {
    const b = await fresh({ taxJurisdiction: 'de', maermin_tax_settings: '{"allowance":2000}' }, PW2);
    await b.S.importEncryptedBackup(file, PW, { keepSettings: true });
    ok('settings of this device win, missing ones are added', b.get('taxJurisdiction') === 'de' && b.get('maermin_tax_settings') === '{"allowance":2000}' && b.get('maermin_kap_foreign') === SETTINGS.maermin_kap_foreign);
  }

  console.log('older and damaged files:');
  {
    const old = Object.assign({}, file); delete old.settings;
    const o = await a.S.openEncryptedBackup(old, PW);
    ok('a file without the part opens and says so', o.data.transactions === TX && o.settings === null && !o.settingsDamaged);
    const b = await fresh({ taxJurisdiction: 'ch', maermin_kap_foreign: '["x"]' }, PW2);
    await b.S.importEncryptedBackup(old, PW);
    const c = await reopen(b, PW);
    ok('it restores the bookings and leaves the settings of this device', c.get('transactions') === TX && c.get('taxJurisdiction') === 'ch' && c.get('maermin_kap_foreign') === '["x"]');

    for (const [name, bad] of [['cut off', file.settings.slice(0, -8)], ['taken from the bookings part', file.blob], ['no text', 5]]) {
      const broken = Object.assign({}, file, { settings: bad });
      const r = await a.S.openEncryptedBackup(broken, PW);
      const d = await fresh({ taxJurisdiction: 'ch' }, PW2);
      const e = await fails(d.S.importEncryptedBackup(broken, PW));
      ok('settings part ' + name + ': the bookings still restore, the settings stay', r.settings === null && r.settingsDamaged === true && e === null && d.get('taxJurisdiction') === 'ch' && (await reopen(d, PW)).get('transactions') === TX, e);
    }
    const w = await fresh({ taxJurisdiction: 'ch' }, PW2);
    ok('a wrong password changes no setting', (await fails(w.S.importEncryptedBackup(file, 'a wrong guess'))) === 'bad-password' && w.get('taxJurisdiction') === 'ch');
  }
  {
    const evil = Object.assign({}, file, { settings: await a.V.encryptJSON({ maermin_vault_meta: 'x', maermin_sync_state: 'x', transactions: '[]', theme: { a: 1 }, taxJurisdiction: 'at' }, 'backup-settings') });
    const b = await fresh({ theme: 'light' }, PW2);
    await b.S.importEncryptedBackup(evil, PW);
    const c = await reopen(b, PW);
    ok('only known settings with text values are written', c.get('transactions') === TX && c.get('maermin_sync_state') !== 'x' && c.get('theme') === 'light' && c.get('taxJurisdiction') === 'at');
  }

  if (process.env.OLD_STORAGE) { // storage.js of an earlier version
    console.log('with an earlier version of the app:');
    const b = await fresh({ taxJurisdiction: 'ch' }, PW2, process.env.OLD_STORAGE);
    await b.S.importEncryptedBackup(file, PW);
    const c = await reopen(b, PW);
    ok('it restores a new file and ignores the settings part', c.get('transactions') === TX && c.get('taxJurisdiction') === 'ch');
    const from = await copy(await fresh({ transactions: TX, taxJurisdiction: 'at' }, PW, process.env.OLD_STORAGE));
    const d = await fresh({ taxJurisdiction: 'ch' }, PW2);
    await d.S.importEncryptedBackup(from, PW);
    ok('its file restores here', !from.settings && (await reopen(d, PW)).get('transactions') === TX && d.get('taxJurisdiction') === 'ch');
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
