// The idle auto-lock counts real time, also while the computer sleeps: timers
// stand still then, so the vault compares the clock with the last activity.
// Uses a made-up clock and made-up timers. Run: node test/auto-lock.test.js
'use strict';

let passed = 0, failed = 0;
function ok(name, cond) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.error('  ✗ ' + name); }
}

const store = new Map();
const localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); }
};
globalThis.localStorage = localStorage;

const handlers = {};
const listen = (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); };
globalThis.document = { visibilityState: 'visible', addEventListener: listen };
globalThis.window = { localStorage, addEventListener: listen };
const fire = (ev) => (handlers[ev] || []).forEach((fn) => fn({ type: ev }));

// ---- clock and timers ----
const MIN = 60000, HOUR = 60 * MIN;
const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout, realNow = Date.now;
let wall = realNow(), awake = 0, seq = 0;
const timers = new Map();
function fakeOn() {
  Date.now = () => wall;
  globalThis.setTimeout = (fn, ms) => { timers.set(++seq, { fn, at: awake + (ms || 0) }); return seq; };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
}
function fakeOff() { Date.now = realNow; globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; }
/** Time passes with the computer on: the clock and the timers move. */
function run(ms) {
  const end = awake + ms;
  for (;;) {
    let next = null;
    timers.forEach((t, id) => { if (t.at <= end && (!next || t.at < next.at)) next = { id, at: t.at, fn: t.fn }; });
    if (!next) break;
    timers.delete(next.id);
    wall += next.at - awake; awake = next.at;
    next.fn();
  }
  wall += end - awake; awake = end;
}
/** The computer sleeps: only the clock moves. */
const sleep = (ms) => { wall += ms; };

if (!globalThis.crypto || !globalThis.crypto.subtle) globalThis.crypto = require('node:crypto').webcrypto;
const Vault = require('../crypto-vault.js');
const PW = 'made-up password for tests';
let locks = 0;
Vault.onLock(() => { locks++; });
async function open() {
  timers.clear(); locks = 0; document.visibilityState = 'visible';
  if (!Vault.isUnlocked()) await Vault.unlock(PW);
}

(async function () {
  fakeOn();
  await Vault.create(PW, { autoLockMs: 15 * MIN });

  console.log('\n[awake]');
  await open();
  run(14 * MIN); ok('open before the time is up', Vault.isUnlocked());
  fire('keydown'); run(14 * MIN); ok('a key starts the time again', Vault.isUnlocked());
  run(1 * MIN); ok('locked when the time is up', !Vault.isUnlocked());
  ok('the listeners ran once', locks === 1);

  console.log('\n[after sleep]');
  await open();
  run(1 * MIN); document.visibilityState = 'hidden'; fire('visibilitychange');
  sleep(8 * HOUR); document.visibilityState = 'visible'; fire('visibilitychange');
  ok('back in the tab after 8 hours: locked at once', !Vault.isUnlocked());
  ok('locked once', locks === 1);

  for (const ev of ['mousedown', 'keydown', 'touchstart', 'focus', 'pageshow']) {
    await open();
    run(1 * MIN); sleep(8 * HOUR); fire(ev);
    ok('first ' + ev + ' after 8 hours: locked, not started again', !Vault.isUnlocked());
  }

  await open();
  run(1 * MIN); sleep(8 * HOUR); run(10000);
  ok('the app stayed in view: locked within seconds of waking, without any input', !Vault.isUnlocked());

  await open();
  run(1 * MIN); sleep(5 * MIN); fire('mousedown');
  ok('a short sleep does not lock', Vault.isUnlocked());
  run(14 * MIN); ok('and the time runs from the last input', Vault.isUnlocked());
  run(1 * MIN); ok('until it is up', !Vault.isUnlocked());

  console.log('\n[only input counts]');
  await open();
  run(10 * MIN); fire('focus'); fire('pageshow'); run(5 * MIN);
  ok('focus alone does not extend the time', !Vault.isUnlocked());

  console.log('\n[clock and setting]');
  await open();
  run(1 * MIN); wall -= 2 * HOUR; run(1 * MIN);
  ok('a clock set back does not lock', Vault.isUnlocked());
  run(15 * MIN); ok('and does not keep the vault open for longer than the limit', !Vault.isUnlocked());

  await open();
  run(10 * MIN); fire('mousedown'); Vault.configureAutoLock(5 * MIN);
  ok('a shorter limit does not lock at once', Vault.isUnlocked());
  run(4 * MIN); ok('open before the new limit', Vault.isUnlocked());
  run(1 * MIN); ok('locked at the new limit', !Vault.isUnlocked());

  await open();
  ok('unlocking after a long time starts afresh', Vault.isUnlocked());
  Vault.lock(); sleep(8 * HOUR); await open(); fire('mousedown');
  ok('time spent locked does not count', Vault.isUnlocked());

  fakeOff();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { fakeOff(); console.error(e); process.exit(1); });
