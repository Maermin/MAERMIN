// Start-up requests to the Worker are shared (quality audit 2026-12-23, B-20).
// Run: node test/quality-shared-fetch.test.js
global.window = global.window || {};
const mod = require('../utils.js');
const U = window.MaerminUtils || mod;

let passed = 0, failed = 0;
const ok = (name, cond, detail) => {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.error('  ✗ ' + name + '  — ' + JSON.stringify(detail)); }
};

let calls = 0;
const answer = (status) => async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return new Response('{"a":1}', { status }); };

(async () => {
  const f = answer(200);
  const [a, b] = await Promise.all([U.sharedFetch('u1', { fetch: f }), U.sharedFetch('u1', { fetch: f })]);
  ok('two callers, one request', calls === 1, calls);
  ok('each caller reads its own copy', (await a.json()).a === 1 && (await b.json()).a === 1);
  await U.sharedFetch('u1', { fetch: f });
  ok('a caller seconds later still shares it', calls === 1, calls);
  await U.sharedFetch('u2', { fetch: f });
  ok('another URL is another request', calls === 2, calls);

  calls = 0;
  await U.sharedFetch('u3', { fetch: answer(500) });
  await U.sharedFetch('u3', { fetch: answer(200) });
  ok('a failed answer is not kept', calls === 2, calls);

  const never = () => new Promise(() => {});
  const err = await U.sharedFetch('u4', { fetch: never, timeoutMs: 20 }).then(() => null, (e) => e.message);
  ok('the wait limit of a caller holds', err === 'timeout', err);

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
