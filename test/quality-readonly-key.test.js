// Exchange sync: a Binance key that may do more than read is refused, as
// documented (quality audit 2026-12-23). Run: node test/quality-readonly-key.test.js
'use strict';
let passed = 0, failed = 0;
const ok = (name, cond, detail) => {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.error('  ✗ ' + name + '  — ' + JSON.stringify(detail)); }
};
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.window = {
  localStorage: globalThis.localStorage,
  MaerminVault: { isUnlocked: () => true, encryptJSON: async (o) => JSON.stringify(o), decryptJSON: async (s) => JSON.parse(s) }
};
const X = require('../exchange-sync.js');

// The answers of a synthetic exchange, through the Worker's relay format.
function relayWith(restrictions) {
  const seen = [];
  const fetch = async (url, init) => {
    const path = new URL(JSON.parse(init.body).url).pathname;
    seen.push(path);
    let out = { ok: true, status: 200, data: [] };
    if (path === '/sapi/v1/account/apiRestrictions') out = restrictions === 'old-worker' ? { error: 'Endpoint not allowed (read-only relay)' } : { ok: true, status: 200, data: restrictions };
    if (path === '/api/v3/account') out.data = { balances: [] };
    return { json: async () => out };
  };
  return { fetch, seen };
}
const READ = { ipRestrict: false, createTime: 1, tradingAuthorityExpirationTime: 1628985600000, enableReading: true, enableWithdrawals: false,
  enableInternalTransfer: false, enableMargin: false, enableFutures: false, permitsUniversalTransfer: false, enableVanillaOptions: false, enableSpotAndMarginTrading: false };

(async () => {
  await X.storeCredentials('c1', { apiKey: 'test-key', apiSecret: 'test-secret' });
  const run = async (r) => {
    const w = relayWith(r);
    const res = await X.syncConnection({ id: 'c1', exchange: 'binance' }, { workerUrl: 'https://worker.test', fetch: w.fetch, existing: [] }).then((x) => ({ ok: true, x }), (e) => ({ ok: false, message: e.message }));
    return Object.assign(res, { seen: w.seen });
  };
  let r = await run(READ);
  ok('a read-only key syncs', r.ok, r);
  ok('its rights are read first', r.seen[0] === '/sapi/v1/account/apiRestrictions', r.seen);
  for (const right of ['enableWithdrawals', 'enableSpotAndMarginTrading', 'enableInternalTransfer', 'permitsUniversalTransfer', 'enableFutures', 'enableMargin', 'enableVanillaOptions']) {
    r = await run(Object.assign({}, READ, { [right]: true }));
    ok(right + ' is refused before anything else is read', !r.ok && /read-only/.test(r.message) && r.seen.length === 1, r);
  }
  r = await run('old-worker');
  ok('a Worker that does not relay the check yet still syncs', r.ok, r);
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
