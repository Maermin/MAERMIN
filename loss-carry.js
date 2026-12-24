// ============================================================================
// MAERMIN — Loss carry-forward  (window.MaerminLossCarry)
// ----------------------------------------------------------------------------
// P5-4.1. Losses a tax year could not use are carried into the next one, in
// three pots that never mix:
//   shares   sec. 20 (6) S.4 EStG - only against gains from selling shares
//   other    sec. 20 (6) EStG     - against all capital income
//   private  sec. 23 (3) EStG     - only against private-sale gains
// The computation itself lives in TaxCalculationEngine.GermanTax
// (computeGermanTaxDetailed carryIn/carryOut, privateSalesWithCarry); this
// module runs it year by year over the app's own history (chain), keeps the
// optional opening balances from the user's last loss assessment
// (Verlustfeststellungsbescheid) or bank loss certificate, and shows the
// Tax view panel.
//
// The carry-forward is computed for all portfolios together, as the tax
// office settles it in the return. breakdown() shows, per portfolio, what
// each one on its own would carry - roughly what each bank's loss pot holds.
// Anlage KAP stays per year: the tax office applies the carry-forward itself.
//
// The ruling on share losses (BVerfG, 17 November 2026, 2 BvL 3/21): the limit
// to share gains is unconstitutional but keeps applying until a new law, at the
// longest to income received by 31 December 2027 (margin no. 111, 115). The
// computation therefore stays as it is; the panel says so to whoever has share
// losses. A new law, or 2028, needs a change here AND in the computation.
//
// Storage key 'maermin_loss_carry' (sensitive: encrypted, synced, in the
// backup): { version: 1, opening: { 'YYYY': { shares, other, private } } }
// - the losses brought INTO that year, added to what the app computes.
// Pure parts are Node-tested in test/loss-carry.test.js.
// ============================================================================
(function () {
  'use strict';
// Translation lookup (i18n.js): __('key', 'English fallback', { slot: value }).
function __(k, f, v) { return (typeof window !== 'undefined' && window.MaerminI18n ? window.MaerminI18n : require('./i18n.js')).t(k, f, v); }

  var KEY = 'maermin_loss_carry';
  var POTS = ['shares', 'other', 'private'];
  var MAX_YEARS = 30;

  function round2(v) { return Math.round(v * 100) / 100; }
  function zero() { return { shares: 0, other: 0, private: 0 }; }
  // Losses as positive amounts in cents; anything else is 0.
  function pots(p) {
    var o = zero();
    if (p && typeof p === 'object') POTS.forEach(function (k) { var v = parseFloat(p[k]); o[k] = isFinite(v) && v > 0 ? round2(v) : 0; });
    return o;
  }
  function add(a, b) { var o = zero(); POTS.forEach(function (k) { o[k] = round2((a ? a[k] || 0 : 0) + (b ? b[k] || 0 : 0)); }); return o; }
  function isEmpty(p) { return !p || POTS.every(function (k) { return !(p[k] > 0); }); }

  // ---- store -----------------------------------------------------------------
  function normalize(raw) {
    var out = { version: 1, opening: {} };
    var op = raw && raw.opening && typeof raw.opening === 'object' ? raw.opening : {};
    Object.keys(op).forEach(function (y) {
      if (!/^\d{4}$/.test(y)) return;
      var p = pots(op[y]);
      if (!isEmpty(p)) out.opening[y] = p;
    });
    return out;
  }
  function ls() { try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch (e) { return null; } }
  function load() {
    try { var s = ls() && ls().getItem(KEY); return normalize(s ? JSON.parse(s) : null); } catch (e) { return normalize(null); }
  }
  function save(state) {
    var n = normalize(state);
    try { if (ls()) ls().setItem(KEY, JSON.stringify(n)); } catch (e) { /* quota */ }
    return n;
  }
  function setOpening(state, year, p) {
    var n = normalize(state);
    var v = pots(p);
    if (isEmpty(v)) delete n.opening[String(year)]; else n.opening[String(year)] = v;
    return n;
  }
  function openingFor(state, year) { return pots(state && state.opening && state.opening[String(year)]); }

  // ---- year chain --------------------------------------------------------------
  // First year to start from: the earliest transaction or opening balance,
  // never more than MAX_YEARS back.
  function firstYear(transactions, state, year) {
    var y0 = year;
    (transactions || []).forEach(function (tx) {
      var y = tx && parseInt(String(tx.date || '').slice(0, 4), 10);
      if (y > 1900 && y < y0) y0 = y;
    });
    Object.keys((state && state.opening) || {}).forEach(function (k) { var y = parseInt(k, 10); if (y < y0) y0 = y; });
    return Math.max(y0, year - MAX_YEARS);
  }

  // Runs build(transactions, opts) for every year before opts.year with the
  // carry of the year before, plus that year's opening balance.
  // -> { carryIn (for opts.year), years: [{ year, carryIn, carryOut }] }
  function chain(transactions, opts, build) {
    var year = opts.year;
    var state = opts.lossCarryState ? normalize(opts.lossCarryState) : load();
    var c = zero(), years = [];
    for (var y = firstYear(transactions, state, year); y < year; y++) {
      var cin = add(c, openingFor(state, y));
      var r = null;
      try {
        r = build(transactions, Object.assign({}, opts, { year: y, carryIn: cin, vorabpauschalen: undefined, lossCarryState: state }));
      } catch (e) { r = null; }
      var g = r && r.summary && r.summary.germanDetail;
      c = g && g.carryOut ? pots(g.carryOut) : cin;
      years.push({ year: y, carryIn: cin, carryOut: c });
    }
    return { carryIn: add(c, openingFor(state, year)), years: years };
  }

  // Per portfolio, what it would carry out of opts.year on its own (own FIFO,
  // own netting, no opening balances). Empty with fewer than two portfolios.
  // -> [{ portfolioId, carryOut }]
  function breakdown(transactions, opts, build) {
    var by = {}, order = [];
    (transactions || []).forEach(function (tx) {
      if (!tx) return;
      var id = String(tx.portfolioId || 'default');
      if (!by[id]) { by[id] = []; order.push(id); }
      by[id].push(tx);
    });
    if (order.length < 2) return [];
    return order.map(function (id) {
      var g = null;
      try {
        var r = build(by[id], Object.assign({}, opts, { carryIn: undefined, lossCarry: true, lossCarryState: { version: 1, opening: {} } }));
        g = r && r.summary && r.summary.germanDetail;
      } catch (e) { g = null; }
      return { portfolioId: id, carryOut: pots(g && g.carryOut) };
    });
  }

  // What the ruling means for a tax year with unused share losses:
  // 'applies' (the old limit still counts) | 'ended' (income from 2028) | null.
  var RULING = { lastYear: 2027, checked: '2026-12-24', url: 'https://www.bundesverfassungsgericht.de/SharedDocs/Entscheidungen/DE/2026/11/ls20261117_2bvl000321.html' };
  function ruling(year, carryIn, carryOut) {
    if (!(pots(carryIn).shares > 0 || pots(carryOut).shares > 0)) return null;
    return year > RULING.lastYear ? 'ended' : 'applies';
  }

  function potLabel(k) {
    return k === 'shares' ? __('lcPotShares', 'Shares')
      : k === 'other' ? __('lcPotOther', 'Other capital income')
      : __('lcPotPrivate', 'Private sales (sec. 23)');
  }

  // ---- panel (Tax view, German rules) ----------------------------------------
  // props: { theme, report, transactions, portfolios, year, exchangeRate,
  //          fxAt, formatMoney, onChange }
  function Panel(props) {
    var React = (typeof window !== 'undefined') ? window.React : null;
    if (!React) return null;
    var e = React.createElement, useState = React.useState, useMemo = React.useMemo;
    var money = props.formatMoney || function (v) { return window.MaerminI18n.money(v, 'EUR'); };
    var year = props.year;
    var s0 = useState(load); var state = s0[0], setState = s0[1];
    var s1 = useState(false); var showBd = s1[0], setShowBd = s1[1];
    var g = props.report && props.report.summary && props.report.summary.germanDetail;
    var txs = props.transactions || [];

    var bd = useMemo(function () {
      if (!showBd || !window.MaerminTaxReport) return [];
      return breakdown(txs, { year: year, jurisdiction: 'de', baseCurrency: 'EUR', exchangeRate: props.exchangeRate, fxAt: props.fxAt }, window.MaerminTaxReport.build);
    }, [showBd, txs, year, props.exchangeRate, props.fxAt]);

    var opening = openingFor(state, year);
    function commit(k, raw) {
      var U = window.MaerminUtils;
      var v = raw === '' ? 0 : (U && U.parseDecimal ? U.parseDecimal(raw) : parseFloat(raw));
      if (!(v >= 0)) return;
      var p = Object.assign({}, opening); p[k] = v;
      setState(save(setOpening(state, year, p)));
      if (props.onChange) props.onChange();
    }

    var cin = pots(g && g.carryIn), used = g ? { shares: (g.carryUsed || {}).shares || 0, other: (g.carryUsed || {}).other || 0, private: (g.crypto || {}).carryUsed || 0 } : zero();
    var cout = pots(g && g.carryOut);
    // R4.6: Card, the shared table look, small inputs and a quiet Button
    var UIC = window.MaerminComponents, I = window.MaerminI18n;
    var rule = ruling(year, cin, cout);
    var names = {};
    (props.portfolios || []).forEach(function (p) { names[String(p.id)] = p.name; });
    var TABLE = ['ui-table', 'ui-table--dense'].join(' ');

    return e(UIC.Card, { 'data-testid': 'loss-carry-panel', className: 'ui-taxp', headingLevel: 'h3', title: __('lcTitle', 'Loss carry-forward {y}', { y: year }),
      subtitle: __('lcIntro', 'Losses an earlier year could not use, computed from your transactions for all portfolios together. Share losses only offset share gains, private-sale losses only private-sale gains. Carried losses are used before the Sparerpauschbetrag; a private-sale gain below the Freigrenze stays tax-free and leaves them untouched.') },
      e('div', { className: 'ui-table-wrap' },
        e('table', { className: TABLE },
          e('thead', null, e('tr', null,
            e('th', { scope: 'col', className: 'is-sticky' }, __('lcPot', 'Pot')),
            e('th', { scope: 'col', className: 'is-right' }, __('lcBroughtForward', 'Brought forward')),
            e('th', { scope: 'col', className: 'is-right' }, __('lcUsed', 'Used in {y}', { y: year })),
            e('th', { scope: 'col', className: 'is-right' }, __('lcCarried', 'Carried to {y}', { y: year + 1 })),
            e('th', { scope: 'col', className: 'is-right' }, __('lcOpening', 'From your assessment')))),
          e('tbody', null, POTS.map(function (k) {
            return e('tr', { key: k, 'data-testid': 'lc-row-' + k },
              e('th', { scope: 'row', className: 'is-sticky' }, potLabel(k)),
              e('td', null, money(cin[k])),
              e('td', null, money(used[k])),
              e('td', null, money(cout[k])),
              e('td', null, e('input', {
                key: k + '|' + year + '|' + opening[k], defaultValue: opening[k] ? String(opening[k]) : '', inputMode: 'decimal', placeholder: '0',
                'data-testid': 'lc-open-' + k, 'aria-label': __('lcOpeningOf', 'Losses brought into {y} from your assessment: {pot}', { y: year, pot: potLabel(k) }),
                onBlur: function (ev) { commit(k, ev.target.value.trim()); },
                onKeyDown: function (ev) { if (ev.key === 'Enter') ev.target.blur(); },
                className: ['ui-input', 'ui-input--sm', 'ui-gt-num'].join(' ')
              })));
          })))),
      rule ? e('div', { role: 'note', 'data-testid': 'lc-ruling', className: 'ui-callout' },
        e('p', null, e('strong', null, __('lcRulingTitle', 'Ruling on share losses'))),
        e('p', null,
          __('lcRuling', 'On 17 November 2026 the Federal Constitutional Court held that limiting share losses to share gains is unconstitutional (2 BvL 3/21).'), ' ',
          rule === 'applies'
            ? __('lcRulingApplies', 'The limit still applies until there is a new law, at the longest to income received by 31 December 2027, so this calculation uses it. Without a new law, share losses still unused then can be offset against capital income received from 1 January 2028.')
            : __('lcRulingEnded', 'The old limit no longer applies to income received from 1 January 2028, but this calculation still uses it. Check the current law.')),
        cout.shares > 0 ? e('p', null, __('lcRulingYours', 'Your unused share losses at the end of {y}: {v}.', { y: year, v: money(cout.shares) })) : null,
        e('p', { className: 'ui-muted' }, __('lcRulingAsOf', 'As of {d}.', { d: I.date(RULING.checked) }), ' ',
          e('a', { href: RULING.url, target: '_blank', rel: 'noopener noreferrer', className: 'ui-link' }, __('lcRulingLink', 'Read the ruling (in German)')))) : null,
      e('p', { className: 'ui-note' },
        __('lcOpeningHint', 'From your assessment: the remaining loss carry-forward on your last Verlustfeststellungsbescheid, or a bank\'s Verlustbescheinigung, entered in the year it is brought into. It is added to what MAERMIN computes.')),
      e('p', { role: 'note', className: 'ui-note' },
        __('lcKapNote', 'Anlage KAP stays per year: the tax office applies the carry-forward itself from its loss assessment.')),
      (props.portfolios || []).length > 1 ? e('div', null,
        e(UIC.Button, { size: 'sm', variant: 'quiet', 'data-testid': 'lc-breakdown', 'aria-expanded': showBd, onClick: function () { setShowBd(!showBd); } },
          showBd ? __('lcHideBreakdown', 'Hide per portfolio') : __('lcShowBreakdown', 'Per portfolio, as each bank would keep it')),
        showBd ? e('div', { className: 'ui-table-wrap' }, e('table', { className: TABLE },
          e('thead', null, e('tr', null,
            e('th', { scope: 'col', className: 'is-sticky' }, __('portfolio', 'Portfolio')),
            POTS.map(function (k) { return e('th', { key: k, scope: 'col', className: 'is-right' }, potLabel(k)); }))),
          e('tbody', null, bd.map(function (row) {
            return e('tr', { key: row.portfolioId },
              e('th', { scope: 'row', className: 'is-sticky' }, names[row.portfolioId] || row.portfolioId),
              POTS.map(function (k) { return e('td', { key: k }, money(row.carryOut[k])); }));
          })))) : null) : null);
  }

  var api = {
    KEY: KEY, POTS: POTS,
    pots: pots, add: add, normalize: normalize, load: load, save: save,
    setOpening: setOpening, openingFor: openingFor, firstYear: firstYear,
    chain: chain, breakdown: breakdown, potLabel: potLabel, ruling: ruling, Panel: Panel
  };
  if (typeof window !== 'undefined') window.MaerminLossCarry = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
