// restore-dialog.js: what a backup file is and what the check says about it.
// Run: node test/restore-dialog.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail) : ''))); }
const R = require('../restore-dialog.js');

console.log('restore dialog:');
ok('knows both kinds of file', R.kind({ format: 'maermin-vault-backup' }) === 'vault' && R.kind({ store: {} }) === 'full');
ok('anything else is no backup', [null, [], {}, 'x', { transactions: [] }, { store: 'x' }].every((x) => R.kind(x) === null));
const store = { transactions: JSON.stringify([{ id: '1', date: '2026-01-02' }, { id: 2, date: '2026-12-01T10:00' }, { date: 'soon' }, null]) };
let r = R.report(store, [{ id: '1' }, { id: '2' }, { id: '3' }]);
ok('counts bookings, finds the newest and what is missing', r.count === 4 && r.newest === '2026-12-01' && r.missing === 1, r);
r = R.report({}, [{ id: '1' }]);
ok('a backup without bookings', r.count === 0 && r.newest === null && r.missing === 1, r);
ok('unreadable bookings are not reported as none', R.report({ transactions: '{oops' }, []).count === null && R.report({ transactions: '{}' }, []).count === null);
ok('errors are explained', /password/i.test(R.errorText(new Error('bad-password'))) && /storage/i.test(R.errorText(Object.assign(new Error('x'), { name: 'QuotaExceededError' }))) && /Invalid/.test(R.errorText(new Error('bad-backup'))));

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
