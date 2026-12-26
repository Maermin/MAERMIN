// ============================================================================
// MAERMIN — Annual report  (window.MaerminAnnualReport)
// ----------------------------------------------------------------------------
// F-06. One calendar year of the portfolio as a PDF. It works nothing out on
// its own where the app already has a figure, so the report cannot disagree
// with the screen:
//   year       MaerminHeatmapDrill.detail over the daily value path: value at
//              the start and the end, money added, gain, time-weighted return
//              (the same as the year and month cells of the returns heatmap)
//   flows      MaerminYearReview.review: invested, realised, dividends, fees, taxes
//   holdings   the same detail over each holding's own value path
//   sales      MaerminStatements.rollForward (FIFO)
// Holdings without a price history are named, not estimated.
//
//   build({ year, today, transactions, figures(txs, asOf), path, pathOf(key),
//           exchangeRate, fxAt }) -> report | null
//   download(report) -> Promise        browser only (jsPDF, loaded on demand)
// ============================================================================
(function () {
  'use strict';
// Translation lookup (i18n.js): __('key', 'English fallback', { slot: value }).
function __(k, f, v) { return (typeof window !== 'undefined' && window.MaerminI18n ? window.MaerminI18n : require('./i18n.js')).t(k, f, v); }

  var W = typeof window !== 'undefined' ? window : {};
  function I18N() { return W.MaerminI18n || require('./i18n.js'); }
  function ymd(d) { return String(d == null ? '' : d).slice(0, 10); }
  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }
  function symOf(tx) { return String(tx.symbol || tx.name || '').trim().toUpperCase(); }

  function build(i) {
    i = i || {};
    var YR = W.MaerminYearReview || require('./year-review.js');
    var HD = W.MaerminHeatmapDrill || require('./heatmap-drilldown.js');
    var ST = W.MaerminStatements || require('./statements.js');
    var review = YR.review({ year: i.year, transactions: i.transactions, today: i.today, figures: i.figures });
    if (!review) return null;
    var year = review.year, asOf = review.asOf;
    var CA = W.MaerminCorporateActions || require('./corporate-actions.js');
    var txs = CA.withCash(i.transactions || [], asOf).filter(function (t) { return t && ymd(t.date) && ymd(t.date) <= asOf; });
    var inYear = txs.filter(function (t) { return ymd(t.date).slice(0, 4) === String(year); });
    var out = { year: year, partial: review.partial, asOf: asOf, flows: review.flows, counts: review.counts,
      value: null, months: [], points: [], holdings: [], other: null, sales: [], income: [], incomeNet: 0, missing: [], carried: [] };

    var names = {};
    txs.forEach(function (tx) { var n = tx.symbolName || tx.name; if (n && symOf(tx) !== String(n).toUpperCase()) names[symOf(tx)] = String(n); });
    var nameOf = function (s) { return names[String(s || '').toUpperCase()] || ''; };

    // ---- cost side: what was held, bought and sold in the year -----------------
    var rf = ST.rollForward(txs, { year: year, exchangeRate: i.exchangeRate, fxAt: i.fxAt }).rows;
    out.sales = rf.filter(function (r) { return r.soldQty > 1e-9; }).map(function (r) {
      return { symbol: r.symbol, name: nameOf(r.symbol), proceeds: r.proceeds, cost: r.soldCost, realized: r.realized };
    }).sort(function (a, b) { return b.realized - a.realized; });

    // ---- value side ------------------------------------------------------------
    var range = { from: year + '-01-01', to: asOf };
    var path = i.path && i.path.points && i.path.points.length ? i.path : null;
    var d = path ? HD.detail(path.points, [], range) : null;
    if (d && d.ret !== null && d.endValue !== null) {
      out.value = { start: d.startValue, end: d.endValue, netFlow: d.netFlow, gain: d.gain, ret: d.ret, startsInside: d.startsInside, first: d.first, cash: !!path.cash };
      if (!d.startsInside) out.points.push({ d: (year - 1) + '-12-31', v: d.startValue });
      path.points.forEach(function (p) { if (p.d >= range.from && p.d <= asOf) out.points.push({ d: p.d, v: p.v }); });
      for (var m = 0; m < 12; m++) {
        var per = HD.periodOf('m', year, m);
        if (per.from > asOf) break;
        var x = HD.detail(path.points, [], { from: per.from, to: per.to < asOf ? per.to : asOf });
        if (x.ret !== null) out.months.push({ month: m, ret: x.ret, gain: x.gain, end: x.endValue });
      }
      var sum = 0;
      (path.covered || []).forEach(function (c) {
        var own = typeof i.pathOf === 'function' ? i.pathOf(c.key) : null;
        var h = own ? HD.detail(own.points, [], range) : null;
        if (!h || h.endValue === null) return;
        if (Math.abs(h.startValue) < 0.005 && Math.abs(h.endValue) < 0.005 && Math.abs(h.gain) < 0.005) return; // not held in this year
        sum += h.gain;
        out.holdings.push({ symbol: String(c.symbol || '').toUpperCase(), name: nameOf(c.symbol), value: h.endValue,
          weight: d.endValue > 0 ? h.endValue / d.endValue : null, gain: h.gain, ret: h.ret });
      });
      out.holdings.sort(function (a, b) { return b.value - a.value || b.gain - a.gain; });
      // cash, account fees and taxes: part of the total, of no single holding
      if (Math.abs(d.gain - sum) >= 0.01) out.other = d.gain - sum;
      out.carried = (path.carried || []).filter(function (c) { return c.until >= range.from; }).map(function (c) { return c.symbol; });
    }
    var active = {};
    rf.forEach(function (r) { active[r.symbol] = true; });
    out.missing = path ? (path.missing || []).map(function (c) { return String(c.symbol || '').toUpperCase(); }).filter(function (s) { return active[s]; }) : rf.map(function (r) { return r.symbol; });

    // ---- income: the amounts of the shared return figures, per payer ------------
    var payers = {};
    inYear.forEach(function (t) {
      if ((t.type !== 'dividend' && t.type !== 'interest') || t.source === 'interest-accrual' || t.category === 'cash') return; // interest of a bank account outside the portfolio
      var k = t.type + '|' + symOf(t);
      (payers[k] = payers[k] || []).push(Object.assign({}, t, { type: 'dividend' }));
    });
    Object.keys(payers).forEach(function (k) {
      var f = i.figures(payers[k], asOf) || {}, s = k.slice(k.indexOf('|') + 1);
      out.income.push({ kind: k.slice(0, k.indexOf('|')), symbol: s, name: nameOf(s), gross: num(f.dividendsGross), net: num(f.dividendsNet), count: payers[k].length });
    });
    out.income.sort(function (a, b) { return b.net - a.net; });
    out.incomeNet = out.income.reduce(function (s, r) { return s + r.net; }, 0);
    return out;
  }

  // ---- PDF (browser) -------------------------------------------------------------
  // The built-in PDF font has Latin letters only: other signs would come out as
  // garbage, so a name with them is left out and its symbol stays.
  function latin(s) {
    s = String(s == null ? '' : s).replace(/\u2212/g, '-').replace(/[\u202f\u2009]/g, '\u00a0');
    return /^[\x20-\x7e\u00a0-\u00ff\u20ac\u2013\u2014\u2018-\u201e\u2022\u2026]*$/.test(s) ? s : '';
  }
  // a symbol is never dropped: only the signs the font lacks ("★ Karambit" -> "Karambit")
  function plain(s) { return Array.from(String(s || '')).filter(function (c) { return latin(c); }).join('').trim() || '?'; }
  var INK = [30, 41, 59], MUTED = [100, 116, 139], LINE = [203, 213, 225], ACCENT = [126, 34, 206], GAIN = [21, 128, 61], LOSS = [185, 28, 28];

  function draw(doc, r) {
    var I = I18N(), PW = doc.internal.pageSize.getWidth(), PH = doc.internal.pageSize.getHeight(), L = 14, R = PW - 14;
    var money = function (v) { return v == null ? '–' : latin(I.money(Math.abs(v) < 0.005 ? 0 : v, 'EUR')); };
    var plus = function (v) { return (v > 0.005 ? '+' : '') + money(v); };
    var pct = function (v) { return v == null ? '–' : latin(I.pct(v * 100, 1, true)); };
    var tone = function (v) { return v > 0.00005 ? GAIN : v < -0.00005 ? LOSS : INK; };
    var ink = function (c) { doc.setTextColor(c[0], c[1], c[2]); };
    var font = function (size, bold) { doc.setFontSize(size); doc.setFont('helvetica', bold ? 'bold' : 'normal'); };
    var y = 0, short = I.monthNames('short'), long = I.monthNames('long');
    var room = function (h) { if (y + h > PH - 18) { doc.addPage(); y = 20; } };
    var heading = function (t, need) { room(need || 30); font(12, true); ink(INK); doc.text(latin(t), L, y); y += 3; };
    var holder = function (x) { return latin(x.name) ? plain(x.symbol) + ' · ' + latin(x.name).slice(0, 38) : plain(x.symbol); };
    var table = function (head, body, right, colour) {
      var cs = {}; right.forEach(function (c) { cs[c] = { halign: 'right' }; });
      doc.autoTable({ head: [head], body: body, startY: y, theme: 'plain', margin: { left: L, right: L, bottom: 18 },
        styles: { fontSize: 8.5, cellPadding: { top: 1.4, bottom: 1.4, left: 0, right: 2 }, textColor: INK, lineColor: LINE },
        headStyles: { textColor: MUTED, fontStyle: 'normal', lineWidth: { bottom: 0.3 } }, bodyStyles: { lineWidth: { bottom: 0.1 } }, columnStyles: cs,
        didParseCell: function (c) {
          if (c.section === 'head' && right.indexOf(c.column.index) > -1) c.cell.styles.halign = 'right';
          var t = c.section === 'body' && colour ? colour(c.row.index, c.column.index) : null;
          if (t) c.cell.styles.textColor = t;
        } });
      y = doc.lastAutoTable.finalY + 10;
    };

    // ---- head ----
    doc.setFillColor(ACCENT[0], ACCENT[1], ACCENT[2]); doc.rect(0, 0, PW, 30, 'F');
    doc.setTextColor(255, 255, 255); font(18, true);
    doc.text(latin(__('arTitle', 'Annual report {y}', { y: r.year })), L, 15);
    font(10); doc.text(latin((r.partial ? __('arSoFar', 'So far, as of {d}', { d: I.date(r.asOf) }) : __('arFull', '1 January to 31 December {y}', { y: r.year })) + ' · ' + 'MAERMIN'), L, 23);
    y = 42;

    // ---- the year in four figures ----
    var v = r.value;
    var tiles = v ? [[r.partial ? __('arValueNow', 'Value now') : __('arValueEnd', 'Value at year-end'), money(v.end), INK], [__('arReturn', 'Return'), pct(v.ret), tone(v.ret)],
      [__('arGain', 'Gain'), plus(v.gain), tone(v.gain)], [__('arIncome', 'Dividends and interest'), money(r.incomeNet), INK]]
      : [[__('yrInvested', 'Invested'), money(r.flows.invested), INK], [__('yrRealized', 'Realised gains'), plus(r.flows.realized), tone(r.flows.realized)], [__('arIncome', 'Dividends and interest'), money(r.incomeNet), INK]];
    var tw = (R - L) / tiles.length;
    tiles.forEach(function (t, k) { font(9); ink(MUTED); doc.text(latin(t[0]), L + k * tw, y); font(14, true); ink(t[2]); doc.text(t[1], L + k * tw, y + 7); });
    y += 20;

    // ---- value over the year ----
    if (r.points.length > 1) {
      heading(__('arChart', 'Value over the year'), 70); y += 3;
      var h = 46, x0 = L + 22, max = 0, day = function (d) { return Date.parse(d + 'T00:00:00Z') / 864e5; };
      r.points.forEach(function (p) { if (p.v > max) max = p.v; });
      var raw = max / 4 || 1, mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10)), step = [1, 2, 2.5, 5, 10].map(function (s) { return s * mag; }).filter(function (s) { return s >= raw * 0.999; })[0];
      var top = step * Math.ceil(max / step - 1e-9) || 1, from = day((r.year - 1) + '-12-31'), span = day(r.year + '-12-31') - from;
      var X = function (d) { return x0 + (day(d) - from) / span * (R - x0); }, Y = function (val) { return y + h - val / top * h; };
      doc.setLineWidth(0.1); doc.setDrawColor(LINE[0], LINE[1], LINE[2]); font(7.5); ink(MUTED);
      for (var g = 0; g <= top + step / 2; g += step) { doc.line(x0, Y(g), R, Y(g)); doc.text(latin(I.num(g, 0)) + ' €', x0 - 2, Y(g) + 1, { align: 'right' }); }
      for (var m = 0; m < 12; m++) doc.text(latin(short[m]), x0 + (m + 0.5) / 12 * (R - x0), y + h + 5, { align: 'center' });
      doc.setDrawColor(ACCENT[0], ACCENT[1], ACCENT[2]); doc.setLineWidth(0.6);
      for (var k = 1; k < r.points.length; k++) doc.line(X(r.points[k - 1].d), Y(r.points[k - 1].v), X(r.points[k].d), Y(r.points[k].v));
      y += h + 15;
    }

    // ---- where the change came from ----
    if (v) {
      heading(__('arBridge', 'From the first to the last day'));
      table([__('trItem', 'Item'), __('amount', 'Amount')], [
        [latin(v.startsInside ? __('arStartNone', 'Start of the year (nothing held yet)') : __('arStart', 'Value at the start of the year')), money(v.start)],
        [latin(v.netFlow >= 0 ? __('arFlowIn', 'Money added (net)') : __('arFlowOut', 'Money taken out (net)')), plus(v.netFlow)],
        [latin(__('arGainLong', 'Gain, with dividends, after fees')), plus(v.gain)],
        [latin(r.partial ? __('arValueNow', 'Value now') : __('arValueEnd', 'Value at year-end')), money(v.end)]
      ], [1], function (row, col) { return row === 2 && col === 1 ? tone(v.gain) : null; });
    }
    heading(__('arBooked', 'Booked in the year'));
    var cost = [[__('yrInvested', 'Invested'), money(r.flows.invested)], [__('yrRealized', 'Realised gains'), plus(r.flows.realized)], [__('yrDividends', 'Dividends (net)'), money(r.flows.dividendsNet)],
      [__('yrFees', 'Fees'), money(r.flows.fees)], [__('yrTaxes', 'Taxes'), money(r.flows.taxes)]];
    table([__('trItem', 'Item'), __('amount', 'Amount')], cost.map(function (c) { return [latin(c[0]), c[1]]; }), [1], function (row, col) { return row === 1 && col === 1 ? tone(r.flows.realized) : null; });

    if (r.months.length) {
      heading(__('arMonths', 'Month by month'), 20 + r.months.length * 6.5); // the months stay on one page
      table([__('arMonth', 'Month'), __('arReturn', 'Return'), __('arGain', 'Gain'), __('arMonthEnd', 'Value at the end')].map(latin), r.months.map(function (x) {
        return [latin(long[x.month]), pct(x.ret), plus(x.gain), money(x.end)];
      }), [1, 2, 3], function (row, col) { return col === 1 ? tone(r.months[row].ret) : col === 2 ? tone(r.months[row].gain) : null; });
    }
    if (r.holdings.length) {
      heading(__('arHoldings', 'Holdings'), 50);
      var rows = r.holdings.map(function (x) { return [holder(x), money(x.value), x.weight == null || x.value < 0.005 ? '–' : latin(I.pct(x.weight * 100, 1)), plus(x.gain), pct(x.ret)]; });
      if (r.other !== null) rows.push([latin(__('arOther', 'Cash, account fees and taxes')), '', '', plus(r.other), '']);
      table([__('stmHolding', 'Holding'), __('stmValue', 'Value'), __('arWeight', 'Share'), __('arGainYear', 'Gain in the year'), __('arReturn', 'Return')].map(latin), rows, [1, 2, 3, 4], function (row, col) {
        var x = r.holdings[row]; if (!x) return null;
        return col === 3 ? tone(x.gain) : col === 4 ? tone(x.ret) : null;
      });
    }
    if (r.income.length) {
      heading(__('arIncome', 'Dividends and interest'), 40);
      table([__('stmHolding', 'Holding'), __('arPayments', 'Payments'), __('arGross', 'Gross'), __('arNet', 'After withholding tax')].map(latin), r.income.map(function (x) {
        return [x.kind === 'interest' ? latin(__('arInterest', 'Interest')) + (x.symbol ? ' · ' + plain(x.symbol) : '') : holder(x), I.num(x.count, 0), money(x.gross), money(x.net)];
      }), [1, 2, 3]);
    }
    if (r.sales.length) {
      heading(__('arSales', 'Sales'), 40);
      table([__('stmHolding', 'Holding'), __('stmProceeds', 'Proceeds'), __('stmSoldCost', 'Cost of sales'), __('stmRealized', 'Realised')].map(latin), r.sales.map(function (x) {
        return [holder(x), money(x.proceeds), money(x.cost), plus(x.realized)];
      }), [1, 2, 3], function (row, col) { return col === 3 ? tone(r.sales[row].realized) : null; });
    }

    // ---- notes ----
    var notes = [];
    if (r.missing.length) notes.push(__('arMissing', 'Without a price history, so not in the value, gain and return: {list}.', { list: r.missing.join(', ') }));
    if (r.carried.length) notes.push(__('arCarried', 'Valued at the trade price until the first known price: {list}.', { list: r.carried.join(', ') }));
    notes.push(__('arNote', 'All amounts in EUR. The return is time-weighted: when and how much you paid in does not change it. Options are not included. Put together by MAERMIN from your own records; not a bank or tax document.'));
    room(8 + notes.length * 10); font(8); ink(MUTED);
    notes.forEach(function (n) {
      var lines = doc.splitTextToSize(String(n).split(' ').map(latin).join(' '), R - L);
      room(lines.length * 4 + 4); font(8); ink(MUTED); doc.text(lines, L, y); y += lines.length * 4 + 2;
    });
    var pages = doc.internal.getNumberOfPages();
    for (var p = 1; p <= pages; p++) { doc.setPage(p); font(8); ink(MUTED); doc.text(latin(__('arPage', 'Page {n} of {total}', { n: p, total: pages })), R, PH - 9, { align: 'right' }); }
    return doc;
  }

  function download(r) {
    var T = W.MaerminTaxReport;
    return (T && T.loadJsPdf ? T.loadJsPdf() : Promise.reject(new Error(__('trPdfMissing', 'PDF library not loaded.')))).then(function (JsPDF) {
      draw(new JsPDF(), r).save('maermin-annual-report-' + r.year + '.pdf');
      return true;
    });
  }

  var api = { build: build, download: download, _latin: latin, _plain: plain };
  if (typeof window !== 'undefined') window.MaerminAnnualReport = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
