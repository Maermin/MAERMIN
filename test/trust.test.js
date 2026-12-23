// Trust pages (P2-5): the disclaimer wording per kind and the Privacy page
// sections, in English and German.
// Run: node test/trust.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.error('  ✗ ' + name + (detail ? '  — ' + detail : '')); }
}
const I = require('../i18n.js');
const T = require('../trust.js');
console.log('trust pages:');
I.setLang('en');
ok('every disclaimer says "no tax or investment advice"', /No tax or investment advice/.test(T.disclaimerText('tax')) && /No tax or investment advice/.test(T.disclaimerText('invest')));
ok('the tax disclaimer names the supported tax rules (Germany, Austria, Switzerland, US)', /German, Austrian, Swiss and US tax rules/.test(T.disclaimerText('tax')) && !/Swiss/.test(T.disclaimerText('invest')));
const secs = T.privacySections();
ok('privacy page: local, Worker, direct requests, opt-in features', secs.length === 4 && secs.every((s) => s[0] && s[1].length >= 2));
const all = secs.map((s) => s[1].join(' ')).join(' ');
ok('privacy page names every outside service', ['CoinGecko', 'open.er-api.com', 'unpkg.com', 'cdnjs.cloudflare.com', 'Yahoo', 'Steam'].every((h) => all.includes(h)));
ok('privacy page covers sync, sharing and exchange connections', /Cloud sync/.test(all) && /Share & Compare/.test(all) && /Exchange connections/.test(all));
ok('privacy page names bank, broker and wallet connections, Eurostat, the chart library, push services and the Worker check (P-03)',
  ['FinTS', 'GoCardless', 'SnapTrade', 'mempool.space', 'Blockscout', 'Solana', 'Eurostat', 'chart library', 'push service', 'once a minute'].every((h) => all.includes(h)));
ok('the MCP line says where the answers go (P-04)', /answers go to the assistant/.test(all) && /provider/.test(all));
ok('"no amounts" is said of market data only (P-05)', /For market data, amounts and quantities are not sent/.test(all) && /answers contain amounts/.test(all));
// a host the app or the Worker talks to must be named on the page
const fs = require('fs'), path = require('path');
const wallets = fs.readFileSync(path.join(__dirname, '..', 'cf-worker', 'wallets.js'), 'utf8');
ok('every wallet service in the Worker is named', [...new Set(wallets.match(/mempool\.space|blockscout|solana/g))].every((h) => all.toLowerCase().includes(h)));
I.setLang('de');
const de = T.privacySections().map((s) => s[1].join(' ')).join(' ');
ok('German page too', ['FinTS', 'GoCardless', 'Eurostat', 'Chart-Bibliothek', 'Push-Dienst', 'einmal pro Minute', 'Cloud-Modell'].every((h) => de.includes(h)));
ok('German disclaimer', /Keine Steuer- oder Anlageberatung/.test(T.disclaimerText('tax')) && /deutsche, österreichische, Schweizer und US-Steuerregeln/.test(T.disclaimerText('tax')));
ok('German privacy page', T.privacySections()[0][0] === 'Bleibt auf diesem Gerät');
I.setLang(null);
console.log('\n  ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
