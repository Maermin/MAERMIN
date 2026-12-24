// Settings that decide what the figures say (tax country, tax settings, own
// Basiszins values ...) travel with the sync, in a part of their own. How the
// app looks, hidden amounts and the shared price service stay per device.
// Copies written by an app version without that part keep working.
// Run: node test/sync-settings.test.js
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

const s = { rev: 0, blob: null };
const t = {
  get: async () => (s.blob ? { rev: s.rev, blob: s.blob, protected: true } : null),
  put: async (a, base, blob) => { if (base !== s.rev) return { conflict: true, serverRev: s.rev, blob: s.blob }; s.rev++; s.blob = blob; return { ok: true, rev: s.rev }; }
};
const COUNTRY = 'taxJurisdiction', TAX = 'maermin_tax_settings', BZ = 'maermin_basiszins_overrides';
const LOCAL = { theme: 'light', privacyMode: '1', maermin_language: 'de', currency: 'USD', maermin_ui_mode: 'simple', maermin_dashboard_layout: '{}', maermin_shared_prices: 'off' };
const ALL = [COUNTRY, TAX, BZ, 'maermin_kap_foreign', 'maermin_div_autobook', 'maermin_risk_monitor', 'maermin_datev_accounts', 'maermin_gross_net', 'maermin_hicp_geo',
  'transactions', 'maermin_notes', 'maermin_tx_meta', 'maermin_sync_base', 'maermin_sync_state'].concat(Object.keys(LOCAL));
const get = (k) => localStorage.getItem(k);
const wipe = () => ALL.forEach((k) => localStorage.removeItem(k));
const put = (o) => Object.keys(o).forEach((k) => localStorage.setItem(k, typeof o[k] === 'string' ? o[k] : JSON.stringify(o[k])));
const copy = () => Vault.decryptJSON(s.blob);
// what another device uploads
const other = async (fn) => { const c = await copy(); fn(c); c.updatedAt = Date.now(); c.device = 'B'; s.blob = await Vault.encryptJSON(c); s.rev++; };
const oldApp = (c) => { delete c.settings; }; // an older version writes the copy without the part
async function start(data) { wipe(); s.rev = 0; s.blob = null; put({ transactions: [{ id: '1', symbol: 'A', quantity: 1, price: 1 }], ...data }); Sync.configure({ transport: t }); return Sync.sync(); }
const text = (r) => Sync.conflictText(r.conflicts);

(async function () {
  await Vault.create('made-up password for tests');
  await Storage.enableAtRest();
  let r, c;

  console.log('what travels:');
  await start({ [COUNTRY]: 'at', [TAX]: { rate: 1 }, maermin_gross_net: 'gross', ...LOCAL });
  c = await copy();
  ok('the settings are in a part of their own', c.settings && c.settings[COUNTRY] === 'at' && c.settings[TAX] === '{"rate":1}' && c.settings.maermin_gross_net === 'gross', c.settings);
  ok('the data part is what older versions know', Object.keys(c.data).every((k) => Storage.isSensitive(k)), Object.keys(c.data));
  ok('display, hidden amounts and the price service stay on the device', c.settings && Object.keys(LOCAL).every((k) => !(k in c.settings) && !(k in c.data)));

  console.log('a new device:');
  wipe(); put({ [COUNTRY]: 'de', theme: 'dark' });      // the app writes 'de' itself when it opens
  r = await Sync.sync();
  ok('takes the settings over, without a message', get(COUNTRY) === 'at' && get(TAX) === '{"rate":1}' && text(r) === '', [get(COUNTRY), text(r)]);
  ok('keeps its own look', get('theme') === 'dark');
  ok('and is done after one sync', (await Sync.sync()).unchanged === true);

  console.log('a change:');
  await other((x) => { x.settings[COUNTRY] = 'ch'; });
  r = await Sync.sync();
  ok('made elsewhere arrives, the app opens again on it', get(COUNTRY) === 'ch' && r.appliedLocal === true, [get(COUNTRY), r]);
  put({ [TAX]: { rate: 2 } });
  await Sync.sync();
  ok('made here is uploaded', (await copy()).settings[TAX] === '{"rate":2}');
  localStorage.removeItem(TAX); await Sync.sync();
  ok('a reset here reaches the copy', (await copy()).settings[TAX] === '');
  await other((x) => { x.settings.maermin_gross_net = ''; });
  await Sync.sync();
  ok('a reset elsewhere is taken over', get('maermin_gross_net') === null, get('maermin_gross_net'));

  console.log('changed on both devices:');
  await other((x) => { x.settings[COUNTRY] = 'us'; x.settings.maermin_div_autobook = '1'; x.settings[BZ] = '{"2024":2}'; });
  put({ [COUNTRY]: 'at', [BZ]: { 2025: 3 } });
  r = await Sync.sync();
  ok('this device keeps its choice and says so', get(COUNTRY) === 'at' && /Tax details/.test(text(r)) && /This device/.test(text(r)), [get(COUNTRY), text(r)]);
  ok('another setting changed there arrives', get('maermin_div_autobook') === '1');

  console.log('an older app version on the other device:');
  await start({ [COUNTRY]: 'at', maermin_notes: { BTC: { text: 'a' } } });
  await other((x) => { oldApp(x); x.data.maermin_notes = '{"BTC":{"text":"b"}}'; });
  r = await Sync.sync();
  ok('its data arrives and the settings stay', get('maermin_notes') === '{"BTC":{"text":"b"}}' && get(COUNTRY) === 'at' && text(r) === '', r);
  await Sync.sync();
  ok('the settings are back in the copy with the next sync', ((await copy()).settings || {})[COUNTRY] === 'at');
  await other((x) => { oldApp(x); }); await Sync.sync();
  put({ [COUNTRY]: 'ch' });
  await other((x) => { x.settings = { [COUNTRY]: 'at' }; x.data.maermin_notes = '{}'; });
  r = await Sync.sync();
  ok('a change made here afterwards still wins', get(COUNTRY) === 'ch' && text(r) === '', [get(COUNTRY), text(r)]);

  console.log('first sync after the update, both devices have settings:');
  const updated = async (mine, theirs) => {
    await start({ [COUNTRY]: mine });
    const b = JSON.parse(get('maermin_sync_base')), st = JSON.parse(get('maermin_sync_state'));
    delete b[COUNTRY]; c = await copy(); oldApp(c);
    put({ maermin_sync_base: b, maermin_sync_state: { ...st, lastHash: Sync.contentHash(JSON.stringify(c.data)) } });
    await other((x) => { x.settings = { [COUNTRY]: theirs }; });
    return Sync.sync();
  };
  r = await updated('at', 'ch');
  ok('the synced one counts, and this device says that it changed', get(COUNTRY) === 'ch' && /The other device/.test(text(r)) && /Tax details/.test(text(r)), [get(COUNTRY), text(r)]);
  r = await updated('at', 'de');
  ok('a chosen country is not replaced by the default the app writes itself', get(COUNTRY) === 'at' && (await copy()).settings[COUNTRY] === 'at', get(COUNTRY));

  console.log('another destination, and a copy that went back in time:');
  await start({ [COUNTRY]: 'at' });
  await other((x) => { x.settings[COUNTRY] = 'ch'; });
  put({ maermin_sync_base: {}, maermin_sync_state: { rev: 0, lastHash: null, lastSyncAt: 0 } }); // configure() with a new destination
  r = await Sync.sync();
  ok('a new destination with another copy: this device keeps its settings and says so', get(COUNTRY) === 'at' && /This device/.test(text(r)), [get(COUNTRY), text(r)]);
  const early = { rev: s.rev, blob: s.blob };
  put({ [COUNTRY]: 'us', transactions: [{ id: '1', symbol: 'A', quantity: 1, price: 1 }, { id: '2', symbol: 'B', quantity: 1, price: 1 }] });
  await Sync.sync();
  Object.assign(s, early);
  const e = await Sync.sync().then(() => null, (x) => x);
  await Sync.resolveOlder('combine');
  ok('an older copy: "keep this device\'s data" keeps the settings too', e && e.code === 'older-copy' && get(COUNTRY) === 'us' && (await copy()).settings[COUNTRY] === 'us', [e && e.message, get(COUNTRY)]);

  console.log('after a restore:');
  await start({ [COUNTRY]: 'at' });
  Sync.prepareRestore('replace'); put({ [COUNTRY]: 'ch' });
  await Sync.sync();
  ok('"replace": the restored settings count on every device', (await copy()).settings[COUNTRY] === 'ch' && get(COUNTRY) === 'ch');
  Sync.prepareRestore('merge'); put({ [COUNTRY]: 'us' });
  await Sync.sync();
  ok('"add": the synced settings stay', get(COUNTRY) === 'ch' && (await copy()).settings[COUNTRY] === 'ch', get(COUNTRY));

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
