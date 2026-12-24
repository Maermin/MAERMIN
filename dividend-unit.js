// ============================================================================
// MAERMIN — Dividends booked in the wrong unit  (window.MaerminDividendUnit)
// ----------------------------------------------------------------------------
// Data check finding DQ-DIV-UNIT. Yahoo quotes London shares in pence but gives
// their yearly dividend in pounds. Until 2026-12-23 automatic booking read the
// pounds as pence, so those rows are worth a hundredth of the payout, also in
// the tax report. The number is right, the unit is not: the correction turns
// GBp into GBP (ZAc into ZAR, ILA into ILS) and nothing else.
//
//   find(transactions, { exchangeRate, fxAt }) → [{ id, symbol, date,
//            portfolioId, was, now, currency }]   (amounts in the major unit)
//   fix(transactions, found)     → { transactions, changed, before }
//   restore(transactions, before) → transactions (undo)
//
// Only rows the app booked itself are looked at. The price paid for the share
// tells whether a row is wrong; without one, only a row that still says what
// the app wrote is reported. Nothing changes before the user confirms.
//
// Pure + dual-exported; tested in test/dividend-unit.test.js.
// ============================================================================
(function () {
  'use strict';

  var CODE = 'DQ-DIV-UNIT';
  // One payout above this share of the price is implausible, so a row whose
  // hundredfold stays below it holds the major unit.
  var MAX_PAYOUT = 0.12;

  function num(x) { var n = parseFloat(x); return isFinite(n) ? n : 0; }
  function majorOf(cur) {
    var FXH = typeof window !== 'undefined' && window.MaerminFxHistory;
    return FXH && FXH.majorOf ? FXH.majorOf(cur) : { cur: String(cur || ''), div: 1 };
  }
  function isBooked(tx) {
    return !!tx && tx.type === 'dividend' && (tx.source === 'dividend-auto' || tx.source === 'dividend-auto-moved') && !!tx.symbol && tx.id != null;
  }
  function dayOf(tx) { return Date.parse(String(tx.date || '').slice(0, 10)) || 0; }

  function eurOf(tx, opts) {
    var FXH = typeof window !== 'undefined' && window.MaerminFxHistory;
    if (!FXH || !FXH.txAmountToEUR) return null;
    var r = FXH.txAmountToEUR(tx.price, tx, opts.exchangeRate, opts.fxAt, opts.rates);
    return r.status === 'unknown' ? null : r.value;
  }

  // Payout per share as a share of the price traded nearest to it; null when unknown.
  function payoutShare(tx, trades, opts) {
    var best = null, day = dayOf(tx);
    (trades[String(tx.symbol).toUpperCase()] || []).forEach(function (tr) {
      if (!best || Math.abs(dayOf(tr) - day) < Math.abs(dayOf(best) - day)) best = tr;
    });
    if (!best) return null;
    var a = majorOf(tx.currency), b = majorOf(best.currency || 'EUR');
    var same = a.cur === b.cur;
    var per = same ? num(tx.price) / a.div : eurOf(tx, opts);
    var price = same ? num(best.price) / b.div : eurOf(best, opts);
    return per > 0 && price > 0 ? per / price : null;
  }
  // The note still names the amount and unit the app booked.
  function untouched(tx) {
    var m = /^Dividend \(auto, estimated\): (?:\S+ × )?(\S+) (\S+)$/.exec(String(tx.notes || ''));
    return !!m && num(m[1]) === num(tx.price) && m[2] === tx.currency;
  }

  function find(transactions, opts) {
    var list = (transactions || []).filter(function (tx) { return isBooked(tx) && majorOf(tx.currency).div > 1 && num(tx.quantity) * num(tx.price) > 0; });
    if (!list.length) return [];
    var trades = {};
    transactions.forEach(function (tx) {
      if (!tx || (tx.type !== 'buy' && tx.type !== 'sell') || !tx.symbol || !(num(tx.price) > 0)) return;
      var k = String(tx.symbol).toUpperCase();
      (trades[k] || (trades[k] = [])).push(tx);
    });
    return list.filter(function (tx) {
      var share = payoutShare(tx, trades, opts || {});
      return share == null ? untouched(tx) : share * majorOf(tx.currency).div <= MAX_PAYOUT;
    }).map(function (tx) {
      var m = majorOf(tx.currency), now = num(tx.quantity) * num(tx.price);
      return { id: tx.id, symbol: tx.symbol, date: String(tx.date || '').slice(0, 10), portfolioId: tx.portfolioId || 'default', was: now / m.div, now: now, currency: m.cur };
    }).sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
  }

  function corrected(tx) {
    var m = majorOf(tx.currency), next = Object.assign({}, tx, { currency: m.cur });
    ['fees', 'withholdingTax'].forEach(function (k) { if (num(tx[k])) next[k] = num(tx[k]) / m.div; }); // typed in the old unit
    if (untouched(tx)) next.notes = String(tx.notes).replace(/\S+$/, m.cur);
    return next;
  }
  function fix(transactions, found) {
    var ids = {}, before = [];
    (found || []).forEach(function (f) { ids[String(f.id)] = true; });
    var out = (transactions || []).map(function (tx) {
      if (!isBooked(tx) || !ids[String(tx.id)] || majorOf(tx.currency).div === 1) return tx;
      before.push(tx);
      return corrected(tx);
    });
    return { transactions: out, changed: before.length, before: before };
  }
  function restore(transactions, before) {
    var old = {};
    (before || []).forEach(function (tx) { old[String(tx.id)] = tx; });
    return (transactions || []).map(function (tx) {
      var was = tx && old[String(tx.id)];
      return was && JSON.stringify(corrected(was)) === JSON.stringify(tx) ? was : tx;
    });
  }

  var api = { CODE: CODE, find: find, fix: fix, restore: restore };
  if (typeof window !== 'undefined') window.MaerminDividendUnit = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
