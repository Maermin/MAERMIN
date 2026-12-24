// Tests for MaerminUtils.parseDecimal (locale-tolerant numeric input) and
// MaerminUtils.safeParse (crash-proof JSON parsing of storage entries).
// Run: node test/utils.test.js
'use strict';
let passed = 0, failed = 0;
function ok(name, cond) { cond ? (passed++, console.log('  ✓ ' + name)) : (failed++, console.error('  ✗ ' + name)); }

const Utils = require('../utils.js');

(function run() {
  console.log('parseDecimal — plain numbers:');
  ok('integer string', Utils.parseDecimal('42') === 42);
  ok('dot decimal', Utils.parseDecimal('1234.56') === 1234.56);
  ok('leading dot', Utils.parseDecimal('.5') === 0.5);
  ok('negative', Utils.parseDecimal('-3.25') === -3.25);
  ok('number passthrough', Utils.parseDecimal(7.5) === 7.5);
  ok('whitespace trimmed', Utils.parseDecimal(' 12.5 ') === 12.5);

  console.log('parseDecimal — German / mixed formats:');
  ok('comma decimal "1,5"', Utils.parseDecimal('1,5') === 1.5);
  ok('German thousands "1.234,56"', Utils.parseDecimal('1.234,56') === 1234.56);
  ok('US thousands "1,234.56"', Utils.parseDecimal('1,234.56') === 1234.56);
  ok('multiple commas as thousands "1,234,567"', Utils.parseDecimal('1,234,567') === 1234567);
  ok('comma decimal small "0,001"', Utils.parseDecimal('0,001') === 0.001);

  console.log('parseDecimal — invalid input returns NaN (never a truncated value):');
  ok('"abc" is NaN', isNaN(Utils.parseDecimal('abc')));
  ok('"1.5x" is NaN', isNaN(Utils.parseDecimal('1.5x')));
  ok('empty string is NaN', isNaN(Utils.parseDecimal('')));
  ok('null is NaN', isNaN(Utils.parseDecimal(null)));
  ok('undefined is NaN', isNaN(Utils.parseDecimal(undefined)));
  ok('Infinity is NaN', isNaN(Utils.parseDecimal(Infinity)));

  console.log('typedNumber / numberText:');
  { const T = Utils.typedNumber, N = Utils.numberText;
    ok('comma and dot are both decimals', T('1,5', 'en') === '1.5' && T('1,5', 'de') === '1.5' && T('1.5', 'de') === '1.5');
    ok('thousands in both languages', T('1.234,56', 'de') === '1234.56' && T('1,234.56', 'en') === '1234.56');
    ok('English "1,234" is a thousand, "0,234" is not', T('1,234', 'en') === '1234' && T('0,234', 'en') === '0.234' && T('1,234', 'de') === '1.234');
    ok('no number gives an empty string', T('abc', 'de') === '' && T('', 'de') === '' && T('-', 'de') === '');
    ok('shown with the decimal mark of the language', N(1.9246, 'de') === '1,9246' && N('129.9', 'en') === '129.9' && N('', 'de') === '' && N(null, 'de') === '');
    ok('what is shown reads back the same', ['1.9246', '0.00000001', '1234.5', '-2.5', '1000', '1.234', '12.345'].every((v) => ['de', 'en'].every((l) => Number(T(N(v, l), l)) === Number(v)))); }

  console.log('safeParse — never throws:');
  ok('valid JSON parsed', Utils.safeParse('{"a":1}', null).a === 1);
  ok('array parsed', Utils.safeParse('[1,2]', []).length === 2);
  ok('corrupt JSON returns fallback', Utils.safeParse('{oops', 'FB') === 'FB');
  ok('null returns fallback', Utils.safeParse(null, 'FB') === 'FB');
  ok('empty string returns fallback', Utils.safeParse('', 'FB') === 'FB');
  ok('undefined returns fallback', Utils.safeParse(undefined, 'FB') === 'FB');

  // ---- txTypeInfo: one display name per transaction type ----
  {
    const T = Utils.txTypeInfo;
    ok('buy / sell keep their labels and tones', T('buy').label === 'Buy' && T('buy').tone === 'in' && T('sell').label === 'Sell' && T('sell').tone === 'out');
    ok('a dividend is not a sell', T('dividend').label === 'Dividend' && T('dividend').tone === 'income');
    ok('interest is income', T('interest').label === 'Interest' && T('interest').tone === 'income');
    ok('type is case-insensitive', T('DIVIDEND').label === 'Dividend');
    ok('translations win when present', T('dividend', { txDividend: 'Dividende' }).label === 'Dividende' && T('buy', { buy: 'Kauf' }).label === 'Kauf');
    ok('missing translation falls back to English', T('interest', { buy: 'Kauf' }).label === 'Interest');
    ok('unknown type is shown as written, neutral', T('transfer').label === 'Transfer' && T('transfer').tone === 'neutral');
    ok('empty type renders a dash', T(undefined).label === '—' && T('').tone === 'neutral');
    // theme colours, not fixed hex (light-theme AA): a variable and its own tint
    ok('every tone carries theme colours', ['buy', 'sell', 'dividend', 'x'].every((k) => { const c = T(k).color.match(/^var\((--[a-z-]+)\)$/); return !!c && T(k).background.indexOf('var(' + c[1] + ')') > -1; }));
    ok('ink: fixed semantic hexes become theme colours, others pass through', Utils.ink('#22C55E') === 'var(--success)' && Utils.ink('#ef4444') === 'var(--danger)' && Utils.ink('#3b82f6') === 'var(--info)' && Utils.ink('#8b7cff') === '#8b7cff' && Utils.ink(undefined) === undefined);
    ok('buy, sell and dividend read as success, danger and info', T('buy').color === 'var(--success)' && T('sell').color === 'var(--danger)' && T('dividend').color === 'var(--info)');
  }


  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
})();
