// ============================================================================
// MAERMIN — German fund taxation panel  (window.MaerminGermanTaxView)
// ----------------------------------------------------------------------------
// Thin view shell over TaxCalculationEngine.GermanTax (the pure engine) and
// MaerminTaxReport (the integrated report): folds a "German fund taxation"
// block into the existing Tax view when the jurisdiction is Germany — no new
// tab. It lets the user
//
//   - classify fund positions (equity/mixed/real-estate) for Teilfreistellung,
//   - compute the Vorabpauschale per accumulating fund and tax year (values
//     prefilled from the local price history where it covers the year
//     boundaries, editable everywhere) and save it to the local records so a
//     later sale credits it,
//   - maintain the Basiszins for the year and the church-tax rate,
//   - see the full ordered German computation (Teilfreistellung ->
//     Verrechnung -> Sparerpauschbetrag -> Abgeltungsteuer/Soli/KiSt).
//
// The pure prefill helpers (priceAt, qtyAt, prefillRow) are dual-exported and
// covered by test/german-tax.test.js; the Panel is browser-only. All stored
// inputs live in keys registered in SENSITIVE_KEYS (encrypted at rest). The
// numbers are a helper computation, not tax advice — the panel says so.
// ============================================================================
(function () {
  'use strict';
// Translation lookup (i18n.js): __('key', 'English fallback', { slot: value }).
function __(k, f, v) { return (typeof window !== 'undefined' && window.MaerminI18n ? window.MaerminI18n : require('./i18n.js')).t(k, f, v); }

  function num(v) { var n = parseFloat(v); return isNaN(n) ? null : n; }

  // Latest known price at or before `dateISO` from a priceHistory series of
  // { timestamp, price } rows (the app's real shape). Null when uncovered.
  // Timestamp -> epoch ms. Only unambiguous forms are accepted: epoch numbers
  // and ISO-8601 strings. Older builds stored live points as a year-less
  // en-US string ("09/30, 08:14 PM") that V8 parses as the year 2001 - those
  // must never be matched against a tax-year boundary.
  function tsOf(v) {
    if (typeof v === 'number') return isFinite(v) ? v : NaN;
    var s = String(v == null ? '' : v);
    if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return NaN;
    return new Date(s).getTime();
  }

  function priceAt(history, dateISO) {
    if (!Array.isArray(history) || !history.length) return null;
    var cutoff = new Date(dateISO).getTime();
    if (isNaN(cutoff)) return null;
    var best = null, bestTs = -Infinity;
    for (var i = 0; i < history.length; i++) {
      var h = history[i];
      var ts = tsOf(h && h.timestamp);
      var p = num(h && h.price);
      if (isNaN(ts) || p == null || p <= 0) continue;
      if (ts <= cutoff && ts > bestTs) { bestTs = ts; best = p; }
    }
    return best;
  }

  // The price at a year boundary, or null. A price may be up to two weeks old (the
  // last trading day of December), never months: an old refresh point must not
  // pass for the 1 January price. Without one before 1 January, the first price
  // of the new year stands in.
  var BOUNDARY_DAYS = 14;
  function boundaryPrice(history, dateISO, todayISO, orAfter) {
    var day = todayISO && todayISO < dateISO ? todayISO : dateISO;
    var end = new Date(day + 'T23:59:59Z').getTime(), span = BOUNDARY_DAYS * 86400000;
    var before = null, after = null;
    (Array.isArray(history) ? history : []).forEach(function (h) {
      var ts = tsOf(h && h.timestamp), p = num(h && h.price);
      if (isNaN(ts) || p == null || p <= 0) return;
      if (ts <= end && ts >= end - span && (!before || ts > before.ts)) before = { ts: ts, p: p };
      if (ts > end && ts <= end + span && (!after || ts < after.ts)) after = { ts: ts, p: p };
    });
    return before ? before.p : (orAfter && after ? after.p : null);
  }

  // The price history plus the daily closes ({ 'stocks|SYM': { closes: [[date,
  // EUR]] } }, renderer.js closeSeriesEUR). The refresh history keeps only the
  // last 100 points, so on its own it rarely reaches back to 1 January.
  function withCloses(priceHistory, closeSeries) {
    var out = Object.assign({}, priceHistory || {});
    Object.keys(closeSeries || {}).forEach(function (k) {
      if (k.indexOf('stocks|') !== 0) return;
      var sym = k.slice(7), have = out[sym] || out[sym.toLowerCase()] || [];
      out[sym] = (closeSeries[k].closes || []).map(function (c) { return { timestamp: c[0], price: c[1] }; }).concat(have);
    });
    return out;
  }

  // Years for the tax year list, newest first: every year from the first
  // booking on. A year without bookings still has a Vorabpauschale to enter.
  function taxYears(transactions, currentYear) {
    var first = currentYear, last = currentYear;
    (transactions || []).forEach(function (tx) {
      var y = parseInt(String((tx && tx.date) || '').slice(0, 4), 10);
      if (!(y > 1990 && y < 2100)) return;
      if (y < first) first = y;
      if (y > last) last = y;
    });
    var out = [];
    for (var i = last; i >= first; i--) out.push(i);
    return out;
  }

  // PURE: the funds the worksheet lists for a year: held at its end or sold in
  // it (also when nothing is left today), in the portfolio now, or with a saved
  // amount. o: { year, portfolio: [{ symbol, name }], fundTypes, isFund(symbol,
  // name), records }.
  function worksheetFunds(transactions, o) {
    var types = o.fundTypes || {}, records = o.records || {}, seen = {};
    var isFund = function (s, name) { return !!(types[s] || (o.isFund && o.isFund(s, name))); };
    var add = function (s, name) { if (!seen[s] || (name && seen[s].name === s)) seen[s] = { symbol: s, name: name || s }; };
    (o.portfolio || []).forEach(function (p) {
      var s = String(p.symbol || p.name || '').toUpperCase();
      if (s && isFund(s, p.name)) add(s, p.name);
    });
    var past = {};
    (transactions || []).forEach(function (tx) {
      if (!tx || (tx.type !== 'buy' && tx.type !== 'sell') || tx.category !== 'stocks') return;
      var s = String(tx.symbol || '').toUpperCase();
      if (!s) return;
      var p = past[s] || (past[s] = { name: '', sold: false });
      if (tx.symbolName || tx.name) p.name = tx.symbolName || tx.name;
      if (tx.type === 'sell' && String(tx.date || '').slice(0, 4) === String(o.year)) p.sold = true;
    });
    Object.keys(past).forEach(function (s) {
      if (seen[s] || !isFund(s, past[s].name)) return;
      if (past[s].sold || (records[s] && records[s][o.year] != null) || qtyAt(transactions, s, o.year + '-12-31T23:59:59Z') > 1e-9) add(s, past[s].name);
    });
    return Object.keys(seen).sort().map(function (s) { return seen[s]; });
  }

  function ledgerMod() {
    if (typeof window !== 'undefined' && window.MaerminLedger) return window.MaerminLedger;
    try { return require('./ledger.js'); } catch (e) { return null; }
  }

  // Open FIFO lots of `symbol` at the end of `dateISO`: [{ qty, date }], oldest
  // first - from the one FIFO ledger (same-day buys before sells, recorded
  // splits applied, so units match Yahoo's split-adjusted price history).
  function openLotsAt(transactions, symbol, dateISO) {
    var cutoff = new Date(dateISO).getTime();
    var sym = String(symbol || '').toUpperCase();
    var txs = (transactions || []).filter(function (tx) {
      if (!tx || String(tx.symbol || '').toUpperCase() !== sym) return false;
      if (tx.type !== 'buy' && tx.type !== 'sell') return false;
      var ts = new Date(tx.date).getTime();
      return !isNaN(ts) && ts <= cutoff;
    });
    var L = ledgerMod();
    if (!L || !txs.length) return [];
    var lots = [];
    var TR = typeof window !== 'undefined' && window.MaerminTaxReport;
    L.build(txs, { exchangeRate: 1, depots: TR && TR.separateDepots ? TR.separateDepots({ jurisdiction: 'de' }) : undefined }).list.forEach(function (g) {
      g.openLots.forEach(function (l) { lots.push({ qty: l.qty, date: l.date }); });
    });
    return lots.sort(function (x, y) { return String(x.date) < String(y.date) ? -1 : (String(x.date) > String(y.date) ? 1 : 0); });
  }

  // Units of `symbol` held at the end of `dateISO` (sum of the open lots).
  function qtyAt(transactions, symbol, dateISO) {
    return openLotsAt(transactions, symbol, dateISO).reduce(function (s, l) { return s + l.qty; }, 0);
  }

  // Prefill one Vorabpauschale row for symbol/year from what the app already
  // knows. Per-share year-boundary prices x shares held at year end is the
  // standard simplification (the month factor covers intra-year purchases);
  // everything stays editable in the UI. The price history is EUR;
  // exchangeRate converts USD distributions.
  function prefillRow(transactions, priceHistory, symbol, year, exchangeRate, todayISO) {
    var GT = moduleGermanTax();
    var sym = String(symbol || '').toUpperCase();
    var startISO = year + '-01-01';
    var endISO = year + '-12-31';
    var history = (priceHistory || {})[sym] || (priceHistory || {})[sym.toLowerCase()] || (priceHistory || {})[symbol] || null;
    var shares = qtyAt(transactions, sym, endISO + 'T23:59:59Z');
    var pStart = boundaryPrice(history, startISO, null, true);
    var pEnd = boundaryPrice(history, endISO, todayISO);

    // Distributions: dividend transactions of the symbol inside the year.
    var distributions = 0;
    (transactions || []).forEach(function (tx) {
      if (tx.type !== 'dividend' || String(tx.symbol || '').toUpperCase() !== sym) return;
      // Year of the stored 'YYYY-MM-DD' itself: getFullYear() would move a
      // 1 January payout into the previous year west of UTC.
      var m = /^(\d{4})-\d{2}-\d{2}/.exec(String(tx.date || ''));
      var y = m ? parseInt(m[1], 10) : new Date(tx.date).getFullYear();
      if (y !== year) return;
      var gross = (num(tx.quantity) || 0) * (num(tx.price) || 0) || (num(tx.amount) || 0);
      var FXH = (typeof window !== 'undefined' && window.MaerminFxHistory) || null;
      if (FXH && FXH.txAmountToEUR) gross = FXH.txAmountToEUR(gross, tx, exchangeRate, null).value;
      else if (tx.currency === 'USD' && exchangeRate > 0) gross *= exchangeRate;
      distributions += gross;
    });

    // Month factor PER LOT (sec. 18 (2) InvStG): every unit held at year end
    // carries the factor of its own acquisition month, so the units of a
    // savings plan bought during the year are reduced individually. The
    // effective factor is the share-weighted average over the open FIFO lots.
    // (It used to take the EARLIEST buy of the symbol, so a fund held since an
    // earlier year counted every in-year Sparplan unit at 12/12.)
    var lots = openLotsAt(transactions, sym, endISO + 'T23:59:59Z');
    var lotQty = 0, weighted = 0;
    lots.forEach(function (l) {
      var f = GT ? GT.monthsFactorForPurchase(l.date, year) : 1;
      lotQty += l.qty; weighted += l.qty * f;
    });
    var monthsFactor = lotQty > 0 ? weighted / lotQty : 1;

    return {
      symbol: sym,
      shares: shares,
      valueStart: (pStart != null && shares > 0) ? pStart * shares : null,
      valueEnd: (pEnd != null && shares > 0) ? pEnd * shares : null,
      distributions: distributions,
      monthsFactor: monthsFactor
    };
  }

  function moduleGermanTax() {
    if (typeof window !== 'undefined' && window.TaxCalculationEngine) return window.TaxCalculationEngine.GermanTax;
    try { return require('./tax-calculation-engine.js').GermanTax; } catch (e) { return null; }
  }

  // ---- React Panel (browser only; folds into the Tax view, DE only) ---------
  function Panel(props) {
    var React = (typeof window !== 'undefined') ? window.React : null;
    var GT = (typeof window !== 'undefined') && window.TaxCalculationEngine && window.TaxCalculationEngine.GermanTax;
    if (!React || !GT) return null;
    var e = React.createElement;
    var t = props.t || ((typeof window !== 'undefined' && window.MaerminI18n) ? window.MaerminI18n.dict() : {});
    // R4.6: Card, the shared table look with small inputs, shared Select / Button, the computation on shared rows
    var UIC = window.MaerminComponents;
    var INPUT = ['ui-input', 'ui-input--sm'].join(' ');
    var I18N = window.MaerminI18n;
    var fmt = props.formatPrice || function (v) { return I18N.num(v, 2); };
    var sym = (props.getCurrencySymbol && props.getCurrencySymbol()) || '€';
    // Amount with the currency after it (1.234,56 € / 1,234.56 €), as elsewhere in the app.
    function amt(v) { return fmt(v) + ' ' + sym; }
    var year = props.year || new Date().getFullYear();
    var transactions = props.transactions || [];
    var exchangeRate = props.exchangeRate || 0;
    // Every save here feeds the Tax view's report (KPIs, advisor, export):
    // tell the parent so it rebuilds instead of showing the old total.
    var changed = function () { if (props.onChange) props.onChange(); };

    var sFundTypes = React.useState(GT.loadFundTypes);
    var fundTypes = sFundTypes[0], setFundTypes = sFundTypes[1];
    var sKist = React.useState(GT.loadKirchensteuerRate);
    var kist = sKist[0], setKist = sKist[1];
    var sOverrides = React.useState(GT.loadBasiszinsOverrides);
    var overrides = sOverrides[0], setOverrides = sOverrides[1];
    var sEdits = React.useState({}); var edits = sEdits[0], setEdits = sEdits[1];
    var sSaved = React.useState(0); var savedTick = sSaved[0], setSavedTick = sSaved[1];

    var bz = GT.basiszinsInfo(year, overrides), basiszins = bz.rate;
    var today = props.today || window.MaerminUtils.todayISO();

    // Fund rows: stock positions that look like funds (X-Ray heuristic) plus
    // anything the user already classified.
    var LT = (typeof window !== 'undefined') && window.MaerminLookThrough;
    var records = GT.loadVapRecords();
    var rows = worksheetFunds(transactions, { year: year, portfolio: (props.portfolio || {}).stocks, fundTypes: fundTypes, records: records,
      isFund: function (s, name) { return LT && LT.isFundCandidate ? LT.isFundCandidate(s, name) : false; } });

    // UX-031: funds the look-through knows as equity funds but the user has
    // not classified yet - without a type they get no Teilfreistellung.
    var sSugHidden = React.useState(false); var sugHidden = sSugHidden[0], setSugHidden = sSugHidden[1];
    var suggestions = (LT && LT.knownFundType) ? rows.filter(function (r) { return !fundTypes[r.symbol] && LT.knownFundType(r.symbol); })
      .map(function (r) { return { symbol: r.symbol, type: LT.knownFundType(r.symbol) }; }) : [];
    function applySuggestions() {
      var m = fundTypes;
      suggestions.forEach(function (s) { m = GT.saveFundType(s.symbol, s.type); });
      setFundTypes(m); changed();
    }

    // Commodities default to sec. 23 private sales (physical metal); a
    // securitised commodity (ETC/ETF) is capital income - one select per
    // position, stored as "SYMBOL|class" in the sensitive overrides store.
    var TSm = window.MaerminTaxSettings;
    var sClassTick = React.useState(0); var setClassTick = sClassTick[1];
    var classOverrides = (TSm && TSm.loadOverrides) ? TSm.loadOverrides() : {};
    var commoditySeen = {};
    var commodityRows = [];
    var goldHeld = transactions.filter(function (tx) { return tx && tx.category === 'stocks' && TSm && TSm.isGoldClaim && TSm.isGoldClaim(tx.symbol, tx.symbolName); })
      .map(function (tx) { return { symbol: tx.symbol, name: tx.symbolName }; });
    ((props.portfolio || {}).commodities || []).concat(goldHeld).forEach(function (p) {
      var s = String(p.symbol || p.name || '').toUpperCase();
      if (!s || commoditySeen[s]) return;
      commoditySeen[s] = true;
      commodityRows.push({ symbol: s, name: p.name || s });
    });
    function edited(symbol, field, fallback) {
      var ed = edits[symbol] || {};
      if (ed[field] != null && ed[field] !== '') {
        var n = num(String(ed[field]).replace(',', '.'));
        return n != null ? n : fallback;
      }
      return fallback;
    }
    function setEdit(symbol, field, value) {
      setEdits(function (m) {
        var c = {}; for (var k in m) c[k] = m[k];
        c[symbol] = {}; for (var f in (m[symbol] || {})) c[symbol][f] = m[symbol][f];
        c[symbol][field] = value;
        return c;
      });
    }

    var tableRows = rows.map(function (r) {
      var pre = prefillRow(transactions, props.priceHistory, r.symbol, year, exchangeRate, today);
      // The running year ends at today's price until 31 December is known.
      var live = String(year) === today.slice(0, 4) && window.MaerminMetrics ? window.MaerminMetrics.priceEUR(props.prices, r.symbol) : null;
      if (pre.valueEnd == null && live != null && pre.shares > 0) pre.valueEnd = live * pre.shares;
      var valueStart = edited(r.symbol, 'valueStart', pre.valueStart);
      var valueEnd = edited(r.symbol, 'valueEnd', pre.valueEnd);
      var distributions = edited(r.symbol, 'distributions', pre.distributions);
      var type = fundTypes[r.symbol] || 'none';
      var vap = (valueStart != null && valueEnd != null && basiszins != null)
        ? GT.computeVorabpauschale({ valueStart: valueStart, valueEnd: valueEnd, distributions: distributions, basiszins: basiszins, monthsFactor: pre.monthsFactor })
        : null;
      var taxable = vap ? GT.applyTeilfreistellung(vap.vorabpauschale, type).taxable : null;
      var savedAmt = records[r.symbol] && records[r.symbol][year];

      function inputCell(field, value, placeholder) {
        var ed = (edits[r.symbol] || {})[field];
        return e('td', null,
          e('input', {
            type: 'text', value: ed != null ? ed : (value != null ? String(Math.round(value * 100) / 100) : ''),
            placeholder: placeholder || 'n/a', 'aria-label': r.symbol + ' · ' + ({ valueStart: __('gtValueJan1', 'Value Jan 1'), valueEnd: __('gtValueDec31', 'Value Dec 31'), distributions: __('gtDistributions', 'Distributions') })[field],
            onChange: function (ev) { setEdit(r.symbol, field, ev.target.value); },
            className: [INPUT, 'ui-gt-num'].join(' ')
          }));
      }

      return e('tr', { key: r.symbol },
        e('th', { scope: 'row', className: 'is-sticky' }, r.symbol,
          pre.shares > 0 ? e('span', { className: 'ui-tcell__sub' }, __('gtShares', '{n} shares', { n: I18N.num(pre.shares, { min: 0, max: 6 }) })) : null),
        e('td', { className: 'is-left' },
          e('select', {
            value: type, 'aria-label': __('gtTypeTf', 'Type (Teilfreistellung)') + ' ' + r.symbol,
            onChange: function (ev) { setFundTypes(GT.saveFundType(r.symbol, ev.target.value)); changed(); },
            className: [INPUT, 'ui-select'].join(' ')
          },
            e('option', { value: 'none' }, __('gtNotFund', 'Not a fund / other') + ' (' + I18N.pct(0, 0) + ')'),
            e('option', { value: 'aktienfonds' }, __('gtEquityFund', 'Equity fund') + ' (' + I18N.pct(30, 0) + ')'),
            e('option', { value: 'mischfonds' }, __('gtMixedFund', 'Mixed fund') + ' (' + I18N.pct(15, 0) + ')'),
            e('option', { value: 'immobilienfonds' }, __('gtRealEstateFund', 'Real-estate fund') + ' (' + I18N.pct(60, 0) + ')'),
            e('option', { value: 'auslandsimmobilienfonds' }, __('gtForeignReFund', 'Foreign RE fund') + ' (' + I18N.pct(80, 0) + ')'))),
        inputCell('valueStart', valueStart),
        inputCell('valueEnd', valueEnd),
        inputCell('distributions', distributions, '0'),
        e('td', { className: 'is-dim' }, (pre.monthsFactor * 12).toFixed(0) + '/12'),
        e('td', { className: vap ? 'is-strong' : 'is-dim' }, vap ? amt(vap.vorabpauschale) : '-'),
        e('td', { className: taxable != null ? '' : 'is-dim' }, taxable != null ? amt(taxable) : '-'),
        e('td', null,
          savedAmt != null
            ? e(UIC.Button, { size: 'sm', variant: 'quiet', disabled: !vap, onClick: function () { if (vap) { GT.saveVapRecord(r.symbol, year, vap.vorabpauschale); setSavedTick(savedTick + 1); changed(); } } },
                '✓ ' + __('gtSavedAmt', 'Saved {amount}', { amount: amt(savedAmt) }))
            : e(UIC.Button, { size: 'sm', disabled: !vap, onClick: function () { if (vap) { GT.saveVapRecord(r.symbol, year, vap.vorabpauschale); setSavedTick(savedTick + 1); changed(); } } }, __('save', 'Save'))));
    });

    // Integrated German summary from the one report pipeline.
    var detail = null;
    try {
      var TR = window.MaerminTaxReport;
      if (TR) {
        var report = TR.build(transactions, {
          year: year, jurisdiction: 'de', baseCurrency: 'EUR',
          exchangeRate: exchangeRate, fxAt: props.fxAt, fundTypes: fundTypes, kirchensteuerRate: kist
        });
        detail = report && report.summary && report.summary.germanDetail;
      }
    } catch (err) { detail = null; }

    function line(label, value, tone) {
      return e('li', { key: typeof label === 'string' ? label : 'term-' + (label && label.props && label.props.id), className: 'ui-rows__row' },
        e('span', { className: 'ui-muted' }, label),
        e('b', { className: ['num', tone ? 'tone-' + tone : ''].join(' ').trim() }, value));
    }

    return e(UIC.Card, { 'data-testid': 'gt-panel', className: 'ui-gt', headingLevel: 'h3', title: (t.germanFundTaxTitle || 'German fund taxation') + ' ' + year,
      subtitle: __('gtWorksheet', 'Worksheet for value year {y}. The Vorabpauschale is deemed received on the first working day of {next} (sec. 18 (3) InvStG), so a saved amount counts in the {next} tax computation.', { y: year, next: year + 1 }),
      action: e('div', { className: 'ui-gt-params' },
        e('label', { className: 'ui-gt-param' }, e('span', null, __('gtBasiszins', 'Basiszins {y}', { y: year })),
          // Committed on blur / Enter: re-formatting on every keystroke made the
          // field impossible to edit ("3," parsed as nothing and reset it).
          e('input', {
            type: 'text', inputMode: 'decimal', key: 'bz-' + year + '-' + (overrides[year] != null ? overrides[year] : 'd'),
            'aria-label': __('gtBasiszinsAria', 'Basiszins {y} in percent', { y: year }),
            defaultValue: basiszins == null ? '' : window.MaerminI18n.num(basiszins * 100, { min: 2, max: 3 }),
            onBlur: function (ev) {
              var raw = String(ev.target.value).trim();
              var pct = raw === '' ? NaN : window.MaerminUtils.parseDecimal(raw);
              setOverrides(GT.saveBasiszinsOverride(year, isFinite(pct) ? pct / 100 : null)); changed();
            },
            onKeyDown: function (ev) { if (ev.key === 'Enter') ev.target.blur(); },
            className: [INPUT, 'ui-input--num'].join(' ')
          }), e('span', null, '%')),
        e('label', { className: 'ui-gt-param' }, e('span', null, __('gtChurchTax', 'Church tax')),
          e('select', {
            'aria-label': __('gtChurchTax', 'Church tax'),
            value: String(kist),
            onChange: function (ev) { setKist(GT.saveKirchensteuerRate(parseFloat(ev.target.value))); changed(); },
            className: [INPUT, 'ui-select'].join(' ')
          },
            e('option', { value: '0' }, __('gtNone', 'none')),
            e('option', { value: '0.08' }, I18N.pct(8, 0)),
            e('option', { value: '0.09' }, I18N.pct(9, 0))))) },

      bz.source === 'unknown' ? e('p', { 'data-testid': 'gt-no-rate', role: 'status', className: ['ui-callout', 'ui-callout--warn'].join(' ') },
        __('gtNoRate', 'MAERMIN has no Basiszins for {y}. The BMF publishes it in January of the year; enter it above once it is known.', { y: year })) : null,
      (suggestions.length && !sugHidden) ? e('div', { 'data-testid': 'fund-type-suggestion', role: 'status', className: ['ui-callout', 'ui-dq-fix'].join(' ') },
        e('span', { className: 'ui-dq-fix__text' },
          __('gtFundSuggest', '{list}: no fund type set, so no Teilfreistellung is applied. {n:It is a known equity fund|They are known equity funds} (Aktienfonds, 30 %).', { list: suggestions.map(function (s) { return s.symbol; }).join(', '), n: suggestions.length })),
        e('div', { className: 'ui-actions' },
          e(UIC.Button, { size: 'sm', variant: 'primary', onClick: applySuggestions }, __('gtFundSuggestApply', 'Set as equity fund')),
          e(UIC.Button, { size: 'sm', variant: 'quiet', onClick: function () { setSugHidden(true); } }, __('gtFundSuggestHide', 'Not now')))) : null,
      rows.length
        ? e('div', { className: 'ui-table-wrap' },
            e('table', { className: ['ui-table', 'ui-table--dense', 'ui-table--tall'].join(' ') },
              e('thead', null, e('tr', null,
                [__('gtFund', 'Fund'), __('gtTypeTf', 'Type (Teilfreistellung)'), __('gtValueJan1', 'Value Jan 1'), __('gtValueDec31', 'Value Dec 31'), __('gtDistributions', 'Distributions'), __('gtMonths', 'Months'), 'Vorabpauschale', __('gtTaxableAfterTf', 'Taxable after TF'), ''].map(function (h, i) {
                  return e('th', { key: h || 'x', scope: 'col', className: i === 0 ? 'is-sticky' : i === 1 ? 'is-left' : 'is-right' }, h || e('span', { className: 'sr-only' }, __('save', 'Save')));
                }))),
              e('tbody', null, tableRows)))
        : e('p', { className: 'ui-muted' },
            __('gtNoFunds', 'No fund positions detected. Classify a position by adding it to your portfolio; ETFs and funds are picked up automatically.')),

      e('p', { className: 'ui-note' },
        __('gtPrefillHint', 'Values prefill from the daily closes and your local price history at the year boundaries (shares held at year end x per-share price) and are editable. Save a Vorabpauschale so a later sale credits it against the gain.')),

      (commodityRows.length && TSm && TSm.saveTaxClass) ? e('div', null,
        e('h4', { className: 'ui-sublabel' }, __('gtCommodities', 'Commodities: tax treatment')),
        e('ul', { className: 'ui-rows' }, commodityRows.map(function (r) {
          var cls = (TSm.taxClassOf && TSm.taxClassOf(classOverrides, r.symbol)) || 'private';
          return e('li', { key: r.symbol, className: 'ui-rows__row' },
            e('b', null, r.symbol),
            e('select', {
              value: cls,
              'aria-label': __('gtTaxTreatmentOf', 'Tax treatment of {sym}', { sym: r.symbol }),
              onChange: function (ev) { TSm.saveTaxClass(r.symbol, ev.target.value === 'capital' ? 'capital' : null); setClassTick(function (n) { return n + 1; }); changed(); },
              className: [INPUT, 'ui-select', 'ui-gt-class'].join(' ')
            },
              e('option', { value: 'private' }, __('gtPhysical', 'Physical - private sale (sec. 23, tax-free after 1 year)')),
              e('option', { value: 'capital' }, __('gtSecurity', 'Security, e.g. ETC/ETF - capital income (sec. 20)'))));
        }))) : null,

      detail && detail.cryptoIncome && window.MaerminTaxReport ? e('p', { 'data-testid': 'gt-crypto-income', role: 'status', className: ['ui-callout', 'ui-callout--warn'].join(' ') },
        window.MaerminTaxReport.cryptoIncomeText(detail.cryptoIncome, amt(detail.cryptoIncome.value))) : null,

      detail && e('div', { className: 'ui-gt-detail' },
        e('h4', { className: 'ui-sublabel' }, __('gtComputation', 'Computation (statutory order)')),
        e('ul', { className: 'ui-rows' },
          line(__('gtGainsAfterTf', 'Taxable gains after Teilfreistellung'), amt(detail.gainsTaxable)),
          line(__('gtLossesAfterTf', 'Deductible losses after Teilfreistellung'), amt(detail.lossesTaxable), detail.lossesTaxable < 0 ? 'loss' : null),
          detail.shareLossCarried > 0 ? line(__('gtShareLossCarried', 'Share losses not offset (only against share gains)'), amt(detail.shareLossCarried)) : null,
          line(__('gtFundDistributions', 'Taxable fund distributions'), amt(detail.dividendsTaxable)),
          detail.carryUsed && (detail.carryUsed.shares + detail.carryUsed.other) > 0 ? line(__('gtCarryUsed', 'Loss carry-forward used'), '−' + amt(detail.carryUsed.shares + detail.carryUsed.other), 'gain') : null,
          line(__('gtVapLine', 'Vorabpauschale {prev} (taxed in {y})', { prev: year - 1, y: year }), amt(detail.vorabpauschaleTaxable)),
          detail.vapCreditTotal > 0 ? line(__('gtCreditedVap', 'Credited prior Vorabpauschalen'), '−' + amt(detail.vapCreditTotal), 'gain') : null,
          line((window.MaerminGlossary ? e(window.MaerminGlossary.Term, { id: 'teilfreistellung' }, __('gtTfExempt', 'Teilfreistellung exempt')) : __('gtTfExempt', 'Teilfreistellung exempt')), amt(detail.teilfreistellungExempt)),
          line((window.MaerminGlossary ? e(window.MaerminGlossary.Term, { id: 'sparerpauschbetrag' }, __('gtSpbUsed', 'Sparerpauschbetrag used')) : __('gtSpbUsed', 'Sparerpauschbetrag used')), amt(detail.sparerpauschbetragUsed)),
          line(__('gtTaxableIncome', 'Taxable capital income'), amt(detail.taxableIncome)),
          line(__('gtAbgSoli', 'Abgeltungsteuer + Soli') + (detail.kirchensteuer > 0 ? ' + ' + __('gtKirchensteuer', 'Kirchensteuer') : ''), amt(detail.abgeltungsteuer + detail.soli + detail.kirchensteuer), 'warning'),
          detail.crypto && detail.crypto.method ? line(__('gtCryptoMethod', 'Crypto cost basis'), detail.crypto.method === 'fifo-wallet' ? __('gtFifoWallet', 'FIFO per wallet') : __('gtFifoPooled', 'FIFO across all wallets')) : null,
          detail.crypto && detail.crypto.netShortTermGains !== 0 ? line(__('gtPrivateSales', 'Private sales (sec. 23) net short-term (Freigrenze {limit})', { limit: amt(detail.crypto.freigrenze) }), amt(detail.crypto.netShortTermGains) + ' → ' + __('gtTax', 'tax') + ' ' + amt(detail.crypto.estimatedTax)) : null,
          line(__('gtTotalTax', 'Total estimated tax {y}', { y: year }), amt(detail.totalTax), 'warning'))),

      e('p', { className: 'ui-note' },
        __('gtDisclaimer', 'Helper computation under InvStG/EStG rules with simplified loss netting; private sales (crypto, skins, physical commodities) use a flat-rate estimate. All inputs stay on this device (encrypted at rest). Not tax advice - verify with your tax advisor.')));
  }

  // ---- Tax settings panel (Task 8) ------------------------------------------
  // User overrides for the rate/flag layer (MaerminTaxSettings). Rates and
  // flags are non-sensitive; the per-position taxable override store is
  // sensitive (encrypted at rest) and edited from the German tax worksheet.
  function SettingsPanel(props) {
    var React = (typeof window !== 'undefined') ? window.React : null;
    var TS = (typeof window !== 'undefined') && window.MaerminTaxSettings;
    if (!React || !TS) return null;
    var e = React.createElement;
    var t = props.t || ((typeof window !== 'undefined' && window.MaerminI18n) ? window.MaerminI18n.dict() : {});
    // R4.6: Card with an Edit / Hide action, shared rows, small inputs and On / Off chips
    var UIC = window.MaerminComponents;
    var INPUT = ['ui-input', 'ui-input--sm'].join(' ');

    var sS = React.useState(TS.load); var s = sS[0], setS = sS[1];
    var sOpen = React.useState(false); var open = sOpen[0], setOpen = sOpen[1];
    function update(patch) { setS(TS.save(patch)); if (props.onChange) props.onChange(); }

    // A number field that commits on blur / Enter. A controlled field reset to
    // its default the moment it was cleared, so a new value could not be typed.
    // An empty field commits null (the caller's default).
    function numInput(id, value, dec, label, commit) {
      return e('input', { key: id + '-' + value, type: 'text', inputMode: 'decimal', 'aria-label': label,
        defaultValue: window.MaerminI18n.num(value, dec),
        onBlur: function (ev) { var raw = String(ev.target.value).trim(); var v = raw === '' ? NaN : window.MaerminUtils.parseDecimal(raw); commit(isFinite(v) ? v : null); },
        onKeyDown: function (ev) { if (ev.key === 'Enter') ev.target.blur(); },
        className: [INPUT, 'ui-gt-num'].join(' ') });
    }
    function row(label, control, hint) {
      return e('li', { key: typeof label === 'string' ? label : 'term-' + (label && label.props && label.props.id), className: 'ui-rows__row' },
        e('div', { className: 'ui-rows__main' }, e('b', null, label), hint ? e('span', null, hint) : null),
        control);
    }
    function withUnit(control, unit) { return e('span', { className: 'ui-gt-unit' }, control, e('span', null, unit)); }
    function toggle(on, onClick) {
      return e(UIC.Chip, { pressed: !!on, onClick: onClick }, on ? __('secOn', 'On') : __('dashOff', 'Off'));
    }

    var TF_TYPES = [['aktienfonds', __('gtEquityFund', 'Equity fund'), 0.30], ['mischfonds', __('gtMixedFund', 'Mixed fund'), 0.15], ['immobilienfonds', __('gtRealEstateFund', 'Real-estate fund'), 0.60], ['auslandsimmobilienfonds', __('gtForeignReFund', 'Foreign RE fund'), 0.80]];

    return e(UIC.Card, { className: 'ui-gt-settings', headingLevel: 'h3', title: t.taxSettingsTitle || 'Tax settings (overrides)',
      // Re-read on open: the church tax can also change in the fund-tax panel.
      action: e(UIC.Button, { size: 'sm', variant: 'quiet', 'aria-expanded': open, onClick: function () { if (!open) setS(TS.load()); setOpen(!open); } }, open ? __('hide', 'Hide') : __('edit', 'Edit')) },
      open ? e('div', { className: 'ui-gt-settings__body' },
        e('ul', { className: 'ui-rows' },
          row(__('gtAbgRate', 'Abgeltungsteuer rate'), withUnit(
            numInput('abg', s.abgeltungRate * 100, { min: 0, max: 2 }, __('gtAbgRate', 'Abgeltungsteuer rate'), function (v) { update({ abgeltungRate: v != null ? v / 100 : 0.25 }); }), '%'), __('gtDefaultPct', 'Default {pct}', { pct: window.MaerminI18n.pct(25, 0) })),
          row('Solidaritätszuschlag', toggle(s.soli, function () { update({ soli: !s.soli }); }), __('gtSoliHint', '{pct} of the tax', { pct: window.MaerminI18n.pct(5.5, 1) })),
          row('Kirchensteuer', e('select', { value: String(s.kirchensteuer), 'aria-label': 'Kirchensteuer', onChange: function (ev) { update({ kirchensteuer: parseFloat(ev.target.value) }); }, className: [INPUT, 'ui-select'].join(' ') },
            e('option', { value: '0' }, __('none', 'None')), e('option', { value: '0.08' }, window.MaerminI18n.pct(8, 0)), e('option', { value: '0.09' }, window.MaerminI18n.pct(9, 0)))),
          row('Freistellungsauftrag', withUnit(
            numInput('fsa', s.freistellungsauftrag, 0, 'Freistellungsauftrag', function (v) { update({ freistellungsauftrag: v != null ? v : 1000 }); }), 'EUR'), __('gtSpbHint', 'Sparerpauschbetrag, default 1000')),
          row(__('gtCryptoExempt', 'Crypto 1-year exemption'), toggle(s.cryptoExemption, function () { update({ cryptoExemption: !s.cryptoExemption }); }), __('gtCryptoExemptHint', 'Private-sale rule (sec. 23 EStG)')),
          // P5-4.6: the BMF's wallet-based FIFO for crypto; a portfolio is a wallet.
          row(__('gtCryptoWallet', 'Crypto FIFO per wallet'), e('span', { 'data-testid': 'gt-crypto-wallet' }, toggle(!!s.cryptoPerWallet, function () { update({ cryptoPerWallet: !s.cryptoPerWallet }); })), __('gtCryptoWalletHint', 'BMF 6.3.2025: FIFO within each wallet; each portfolio counts as one wallet. Off: FIFO across all portfolios'))),
        e('h4', { className: 'ui-sublabel' }, __('gtTfOverrides', 'Teilfreistellung overrides')),
        e('ul', { className: 'ui-rows' }, TF_TYPES.map(function (tf) {
          var ovVal = (s.teilfreistellung && s.teilfreistellung[tf[0]] != null) ? s.teilfreistellung[tf[0]] : tf[2];
          return row(tf[1], withUnit(
            numInput('tf-' + tf[0], ovVal * 100, 0, tf[1], function (v) {
              var map = Object.assign({}, s.teilfreistellung);
              if (v != null && Math.abs(v / 100 - tf[2]) > 1e-9) map[tf[0]] = v / 100; else delete map[tf[0]];
              update({ teilfreistellung: map });
            }), '%'), __('gtDefaultPct', 'Default {pct}', { pct: window.MaerminI18n.pct(tf[2] * 100, 0) }));
        })),
        e('div', { className: 'ui-actions' },
          e(UIC.Button, { size: 'sm', onClick: function () {
            window.MaerminUtils.confirmThen({
              title: t.taxResetTitle || 'Reset the tax settings to the defaults?',
              message: t.taxResetMessage || 'Your rates, church tax and Teilfreistellung overrides are replaced by the defaults.',
              confirmLabel: t.taxReset || 'Reset', cancelLabel: t.cancel || 'Cancel'
            }, function () { setS(TS.reset()); if (props.onChange) props.onChange(); });
          } }, __('gtResetDefaults', 'Reset to defaults'))),
        e('p', { className: 'ui-note' }, __('gtOverridesNote', 'Overrides are stored on this device and feed the tax computation and the PDF/Excel export. Defaults apply where unset. Not tax advice.'))
      ) : null);
  }

  var api = {
    priceAt: priceAt,
    qtyAt: qtyAt,
    openLotsAt: openLotsAt,
    prefillRow: prefillRow,
    withCloses: withCloses,
    taxYears: taxYears,
    worksheetFunds: worksheetFunds,
    Panel: Panel,
    SettingsPanel: SettingsPanel
  };
  if (typeof window !== 'undefined') window.MaerminGermanTaxView = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
