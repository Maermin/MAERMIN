// Plan PR 6: broker CSV files (N-03) and MAERMIN's own CSV (N-09). The files
// are rebuilt from the brokers' known headers with made-up trades - not real
// exports. Run: node test/broker-csv.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail).slice(0, 500) : '')); }
}
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 1e-6;
const M = require('../import-mapping.js'), X = require('../import-export-engine.js');
const read = (csv, broker, o) => M.preview(csv, Object.assign({ broker }, o));
const is = (t, x) => !!t && Object.keys(x).every((k) => typeof x[k] === 'number' ? near(t[k], x[k]) : t[k] === x[k]);
const brief = (p) => ({ map: p.mapping, tx: p.transactions, err: p.errors.map((e) => e.reason), warn: p.warnings });
const check = (name, p, want, errs) => ok(name, p.transactions.length === want.length && want.every((w, i) => is(p.transactions[i], w)) && p.errors.length === (errs || 0), brief(p));

console.log('DEGIRO');
const DE = 'Datum,Uhrzeit,Produkt,ISIN,Referenzbörse,Ausführungsort,Anzahl,Kurs,,Wert in Lokalwährung,,Wert,,Wechselkurs,Transaktionsgebühren,,Gesamt,,Order-ID\n';
const deBuy = '05-03-2024,15:30,APPLE INC,US0378331005,NDQ,XNAS,10,"172,5000",USD,"-1725,00",USD,"-1584,62",EUR,"1,0886","-2,00",EUR,"-1586,62",EUR,,abc\n';
const deSell = '16-04-2024,15:30,APPLE INC,US0378331005,NDQ,XNAS,-10,"180,0000",USD,"1800,00",USD,"1690,14",EUR,"1,0650","-2,00",EUR,"1688,14",EUR,,abd\n';
const wantDe = [{ type: 'buy', date: '2024-03-05', quantity: 10, price: 172.5, currency: 'USD', fees: 2 * 1.0886, symbol: 'US0378331005' }, { type: 'sell', date: '2024-04-16', quantity: 10, price: 180, currency: 'USD', fees: 2 * 1.065 }];
check('German file: 5 March stays 5 March, currency from the column next to the price, EUR fee in dollars', read(DE + deBuy + deSell, 'degiro'), wantDe);
check('without a chosen broker too', read(DE + deBuy + deSell), wantDe);
check('a file with only ambiguous dates is day-first', read(DE + deBuy, 'degiro'), [wantDe[0]]);
check('English file', read('Date,Time,Product,ISIN,Reference exchange,Venue,Quantity,Price,,Local value,,Value,,Exchange rate,Transaction and/or third,,Total,,Order ID\n05-03-2024,15:30,APPLE INC,US0378331005,NDQ,XNAS,10,172.5000,USD,-1725.00,USD,-1584.62,EUR,1.0886,-2.00,EUR,-1586.62,EUR,,abc', 'degiro'), [wantDe[0]]);
check('a trade in euros keeps its fee', read(DE + '05-03-2024,09:30,SAP SE,DE0007164600,XET,XETA,2,"170,0000",EUR,"-340,00",EUR,"-340,00",EUR,,"-1,00",EUR,"-341,00",EUR,,x', 'degiro'), [{ currency: 'EUR', fees: 1, price: 170 }]);

console.log('Scalable Capital');
const SC = 'date;time;status;reference;description;assetType;type;isin;shares;price;amount;fee;tax;currency\n';
const sc = read(SC + '2024-03-05;10:00:00;Executed;"a";"Apple";Security;Buy;US0378331005;10;158,46;-1.584,60;0,99;0,00;EUR\n2024-05-15;10:00:00;Executed;"b";"Apple";Cash;Distribution;US0378331005;;;1,97;0,00;0,00;EUR\n2024-05-16;10:00:00;Executed;"c";"Apple";Security;Savings plan;US0378331005;1,234;158,46;-195,54;0,00;0,00;EUR\n2024-05-17;10:00:00;Cancelled;"d";"Apple";Security;Buy;US0378331005;10;158,46;-1.584,60;0,99;0,00;EUR\n2024-05-18;10:00:00;Executed;"e";"Deposit";Cash;Deposit;;;;500,00;0,00;0,00;EUR', 'scalable');
check('buy, distribution, savings plan and deposit; a cancelled order is left out and named', sc, [
  { type: 'buy', quantity: 10, price: 158.46, fees: 0.99, currency: 'EUR' }, { type: 'dividend', quantity: 1, price: 1.97 }, { type: 'buy', quantity: 1.234 }, { type: 'deposit', category: 'cashflow', amount: 500 }], 1);
ok('the reason names the status', /Cancelled/.test((sc.errors[0] || {}).reason || ''), sc.errors[0] && sc.errors[0].reason);
const tax = read(SC + '2024-05-15;10:00:00;Executed;"b";"Apple";Cash;Distribution;US0378331005;;;1,97;0,00;0,30;EUR', 'scalable');
ok('tax on a distribution is not dropped silently', (tax.warnings || []).some((w) => /0[.,]30?/.test(w)), brief(tax));

console.log('Coinbase, Bitpanda, Binance');
const cbOld = 'Timestamp,Transaction Type,Asset,Quantity Transacted,Spot Price Currency,Spot Price at Transaction,Subtotal,Total (inclusive of fees and/or spread),Fees and/or Spread,Notes\n2024-03-15T10:00:00Z,Buy,BTC,0.1,EUR,60000,6000,6060,60,Bought';
check('Coinbase: price and fee, not currency and total', read(cbOld, 'coinbase', { category: 'crypto' }), [{ type: 'buy', symbol: 'BTC', quantity: 0.1, price: 60000, fees: 60, currency: 'EUR', category: 'crypto' }]);
const cbNew = '\nTransactions\nUser,Someone,1234\nID,Timestamp,Transaction Type,Asset,Quantity Transacted,Price Currency,Price at Transaction,Subtotal,Total (inclusive of fees and/or spread),Fees and/or Spread,Notes\na,2024-03-15 10:00:00 UTC,Buy,BTC,0.1,EUR,€60000,€6000,€6060,€60,Bought\nb,2024-04-15 10:00:00 UTC,Sell,BTC,-0.05,USD,$70000,$3500,$3480,$20,Sold';
check('Coinbase, new layout with lines above the header', read(cbNew, 'coinbase'), [{ type: 'buy', price: 60000, fees: 60, currency: 'EUR', date: '2024-03-15' }, { type: 'sell', quantity: 0.05, price: 70000, fees: 20, currency: 'USD' }]);
const BP = 'Transaction ID,Timestamp,Transaction Type,In/Out,Amount Fiat,Fiat,Amount Asset,Asset,Asset market price,Asset market price currency,Asset class,Product ID,Fee,Fee asset,Spread,Spread Currency,Tax Fiat\n';
check('Bitpanda', read(BP + 'a,2024-03-15T10:00:00+01:00,buy,outgoing,100.00,EUR,0.0016,BTC,60000.00,EUR,Cryptocurrency,1,-,-,-,-,0\nb,2024-03-16T10:00:00+01:00,sell,incoming,100.00,EUR,0.0016,BTC,60000.00,EUR,Cryptocurrency,1,0.00001,BTC,-,-,0'), [
  { type: 'buy', symbol: 'BTC', quantity: 0.0016, price: 60000, fees: 0, currency: 'EUR', category: 'crypto' }, { type: 'sell', fees: 0.6 }]);
const bi = read('Date(UTC),Pair,Side,Price,Executed,Amount,Fee\n2024-03-15 10:00:00,BTCUSDT,BUY,65000,0.1BTC,6500USDT,0.0001BTC\n2024-03-15 10:00:00,ETHEUR,BUY,3300,1ETH,3300EUR,0.005BNB', 'binance');
check('Binance: a fee in the bought coin at its price; one in another coin is not taken as euros', bi, [{ symbol: 'BTC', fees: 6.5, currency: 'USD' }, { symbol: 'ETH', fees: 0, currency: 'EUR' }]);
ok('and is named', (bi.warnings || []).some((w) => /0\.005/.test(w) && /BNB/.test(w)), bi.warnings);
const t2 = read('Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Exchange rate,Result,Currency (Result),Total,Currency (Total),Withholding tax,Currency (Withholding tax),Notes,ID,Currency conversion fee,Currency (Currency conversion fee)\nMarket buy,2024-03-15 10:00:00,GB0005405286,HSBA,HSBC,100,600.00,GBX,85.5,,,702.80,EUR,,,,E1,1.05,EUR');
check('Trading 212: a euro fee on a trade in pence', t2, [{ quantity: 100, price: 600, currency: 'GBX', fees: 1.05 * 85.5 }]);

console.log('dates');
ok('DD-MM-YYYY', M.parseDate('05-03-2024') === '2024-03-05' && M.parseDate('15-03-2024') === '2024-03-15');
const sl = (a, b) => read('Date,Type,Symbol,Quantity,Price,Fee,Currency\n' + a + ',buy,SAP,1,100.50,0,EUR\n' + b + ',buy,SAP,2,100.50,0,EUR');
ok('one date over 12 decides for the whole file', sl('05/03/2024', '25/03/2024').transactions[0].date === '2024-03-05' && sl('05/03/2024', '05/25/2024').transactions[0].date === '2024-05-03', brief(sl('05/03/2024', '25/03/2024')));
ok('nothing decides: the preview says how it read them', (sl('05/03/2024', '06/03/2024').warnings || []).length === 1 && !(sl('05/03/2024', '25/03/2024').warnings || []).length);

console.log("MAERMIN's own CSV");
const own = [{ date: '2024-01-05', type: 'buy', symbol: 'bitcoin', category: 'crypto', quantity: 0.5, price: 40000, fees: 10, currency: 'EUR' },
  { date: '2024-02-05', type: 'buy', symbol: 'HSBA.L', category: 'stocks', quantity: 100, price: 600, currency: 'GBp' },
  { date: '2024-02-06', type: 'dividend', symbol: 'AAPL', category: 'stocks', quantity: 10, price: 0.24, withholdingTax: 0.36, currency: 'USD' },
  { date: '2024-02-07', type: 'fee', category: 'cashflow', amount: 5, currency: 'EUR' },
  { date: '2024-02-08', type: 'buy', symbol: 'AAPL', category: 'options', quantity: 1, price: 5, currency: 'USD' }];
const csv = X.exportToCSV(own);
const back = read(csv, 'generic');
check('class, pence and withholding tax survive; an option is refused, not turned into shares', back, [
  { category: 'crypto', quantity: 0.5 }, { category: 'stocks', currency: 'GBp', price: 600 }, { type: 'dividend', withholdingTax: 0.36 }, { category: 'cashflow', type: 'fee', amount: 5 }], 1);
const quick = M.quickCSV(csv, {});
ok('the quick import dialog reads the same', quick.transactions.length === 4 && quick.transactions[1].currency === 'GBp' && quick.transactions[2].withholdingTax === 0.36 && quick.errors.length === 1, quick);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
