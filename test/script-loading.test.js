// Script loading: every script in index.html is deferred, so the browser loads
// them in parallel and still runs them in document order. (Next to a CSP <meta>
// tag Chrome does not preload blocking scripts: it fetched 178 files one by one.)
// While deferred scripts run, document.readyState is already 'interactive', so
// a module that must wait for the later ones has to wait for DOMContentLoaded.
// Run: node test/script-loading.test.js
'use strict';
const fs = require('node:fs');
const path = require('node:path');
let passed = 0, failed = 0;
function ok(name, cond, detail) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name + (detail ? '  — ' + detail : ''))); }
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

console.log('script loading:');
const tags = read('index.html').match(/<script\b[^>]*>/g) || [];
ok('index.html has script tags', tags.length > 100, String(tags.length));
const blocking = tags.filter((t) => !/\sdefer\b/.test(t) || /\sasync\b/.test(t));
ok('every script in index.html is deferred, none async', blocking.length === 0, blocking.slice(0, 3).join(' '));

// React comes from the deferred CDN tags; a blocking bundle would run before it.
const own = read('build.mjs').match(/<script [^>]*src="(?:maermin\.min|boot)\.js"[^>]*>/g) || [];
ok('the built page defers its bundle and boot.js too', own.length === 2 && own.every((t) => /\sdefer\b/.test(t)), own.join(' '));

const early = fs.readdirSync(root).filter((f) => f.endsWith('.js') && /readyState\s*(===|!==|==|!=)\s*'(loading|interactive)'/.test(read(f)));
ok("no module starts early because readyState is not 'loading'", early.length === 0, early.join(', '));

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
