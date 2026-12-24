// ============================================================================
// MAERMIN — "I need 20,000 €"  (window.MaerminCashNeed)
// ----------------------------------------------------------------------------
// REVIEW 2026-12 F-03. You need an amount after tax by a date: which holdings
// could raise it, and what tax each way costs. Two ways side by side:
//   leastTax  the lowest tax found: tax-free and low-gain lots first (FIFO, a
//             lot can only be sold after the older ones). A date next year may
//             split the sale over the turn of the year (two allowances).
//   sameMix   the same share of every holding, so the mix stays as it is.
// The user can leave holdings out; both ways then use the rest.
//
// Every figure comes from the ONE report pipeline (MaerminTaxReport.build),
// like the sell simulator: the year(s) with and without the planned sales.
// The order of the lots is only a search; the tax shown is the report's.
// Prices are today's, also for a later date. A tax saving is not counted as
// money received. Holdings without a market price are left out, and so are
// skins, options, bonds and own categories.
//
//   parseAmount(text) -> number | NaN        "20.000" and "20,000" are 20000
//   pools(transactions, o) -> { list, noPrice }
//   plan(transactions, need, opts, deps)
//     need: { amount, date, today, prices, exclude: [key], isPriced(symbol) }
//     opts: the MaerminTaxReport.build options
//     -> { error } | { error: 'short', most } | { leastTax, sameMix, noPrice }
//        way: { sales: [{ key, symbol, category, portfolioId, quantity, date,
//               proceeds }], proceeds, tax, net }
// Nothing is booked or stored. Not advice: it starts from the need only.
// Pure parts tested in test/cash-need.test.js.
// ============================================================================
(function () {
  'use strict';
// Translation lookup (i18n.js): __('key', 'English fallback', { slot: value }).
function __(k, f, v) { return (typeof window !== 'undefined' && window.MaerminI18n ? window.MaerminI18n : require('./i18n.js')).t(k, f, v); }

  var CATS = ['stocks', 'crypto', 'commodities'];
  var EPS = 1e-9;
  var W = typeof window !== 'undefined' ? window : {};
  function utils() { return W.MaerminUtils || require('./utils.js'); }
  function report() { return W.MaerminTaxReport || require('./tax-report-builder.js'); }
  function ledger() { return W.MaerminLedger || require('./ledger.js'); }
  function metrics() { return W.MaerminMetrics || require('./metrics.js'); }
  function sellSim() { return W.MaerminSellSim || require('./sell-simulator.js'); }
  function germanTax() { return (W.TaxCalculationEngine || require('./tax-calculation-engine.js')).GermanTax; }
  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }
  function ymd(d) { return String(d || '').slice(0, 10); }
  function yearOf(d) { return parseInt(ymd(d).slice(0, 4), 10); }

  // A whole amount as people type it: one separator before exactly three
  // digits groups thousands, whatever the language ("20.000", "20,000").
  function parseAmount(text) {
    var s = String(text == null ? '' : text).replace(/[\s€]|EUR/gi, '');
    if (/^[1-9]\d{0,2}([.,]\d{3})+$/.test(s) && !(s.indexOf('.') > -1 && s.indexOf(',') > -1)) s = s.replace(/[.,]/g, '');
    return utils().parseDecimal(s);
  }

  // What can be sold: one entry per FIFO pool of the report (crypto per wallet
  // and shares per separate depot when set so), with its open lots in order.
  function pools(transactions, o) {
    var R = report(), L = ledger(), M = metrics();
    var opts = o.opts || {}, today = ymd(o.today);
    var bopts = Object.assign({}, opts, { jurisdiction: 'de' });
    var perWallet = R.cryptoPerWallet ? R.cryptoPerWallet(bopts) : false;
    var depots = R.separateDepots ? R.separateDepots(bopts) : [];
    var GT = opts.germanTax || germanTax();
    var types = opts.fundTypes || (GT.loadFundTypes ? GT.loadFundTypes() : {});
    var txs = (transactions || []).filter(function (tx) { return tx && CATS.indexOf(tx.category || 'crypto') > -1 && ymd(tx.date) <= today; });
    var noPrice = [], list = [];
    L.build(txs, { exchangeRate: num(opts.exchangeRate) || 1, fxAt: opts.fxAt, perWallet: perWallet ? ['crypto'] : undefined, depots: depots.length ? depots : undefined }).list.forEach(function (g) {
      if (!(g.openQty > EPS)) return;
      var sym = String(g.symbol || '').toUpperCase(), price = M.priceEUR(o.prices, sym);
      if (!(price > 0) || (o.isPriced && !o.isPriced(sym))) { if (noPrice.indexOf(sym) < 0) noPrice.push(sym); return; }
      var own = g.wallet != null ? g.wallet : g.depot != null ? g.depot : null, pid = own;
      // a sale from the common pool is booked in one of its portfolios
      if (own == null) txs.forEach(function (tx) {
        if ((tx.category || 'crypto') === g.category && String(tx.symbol || tx.name || '').toUpperCase() === sym && depots.indexOf(String(tx.portfolioId || 'default')) < 0) pid = tx.portfolioId;
      });
      var lots = g.openLots.filter(function (l) { return l.qty > EPS; });
      list.push({ key: g.category + '|' + sym + (own != null ? '|' + own : ''), symbol: sym, name: g.symbolName || '', category: g.category, own: own, portfolioId: pid,
        price: price, held: g.openQty, value: g.openQty * price, lots: lots,
        whole: g.category === 'stocks' && lots.every(function (l) { return Math.abs(l.qty - Math.round(l.qty)) < EPS; }),
        exempt: g.category === 'stocks' ? num(GT.teilfreistellungRate(types[sym] || 'none')) : 0 });
    });
    list.sort(function (a, b) { return b.value - a.value || (a.key < b.key ? -1 : 1); });
    return { list: list, noPrice: noPrice };
  }

  // The lots in the order that costs least: per pool the prefix of its lots
  // with the lowest taxable gain per euro of proceeds, then the next prefix.
  // -> [{ pool, quantity, rate }]; `weight` is how a short-term private gain
  // counts against a capital gain (its tax rate is another one).
  function cheapFirst(list, date, opts, weight) {
    var S = sellSim();
    var exemption = !(opts.taxSettings && opts.taxSettings.cryptoExemption === false);
    var out = [];
    list.forEach(function (p) {
      var i = 0;
      while (i < p.lots.length) {
        var gain = 0, qty = 0, best = null;
        for (var j = i; j < p.lots.length; j++) {
          var l = p.lots[j], g = (p.price - l.unitCostEUR) * l.qty;
          var free = p.category !== 'stocks' && exemption && S.freeDate(l.date) <= date;
          gain += free ? 0 : g * (p.category === 'stocks' ? 1 - p.exempt : weight);
          qty += l.qty;
          var rate = gain / (qty * p.price);
          if (!best || rate < best.rate - 1e-12) best = { rate: rate, quantity: qty, to: j };
        }
        out.push({ pool: p, quantity: best.quantity, rate: best.rate });
        i = best.to + 1;
      }
    });
    return out.map(function (c, k) { return { c: c, k: k }; }).sort(function (a, b) { return a.c.rate - b.c.rate || a.k - b.k; }).map(function (x) { return x.c; });
  }

  // Quantities for `gross` euros of proceeds from the ordered lots.
  function take(order, gross) {
    var got = {}, left = gross;
    for (var i = 0; i < order.length && left > 0.005; i++) {
      var p = order[i].pool, before = got[p.key] || 0, q = order[i].quantity;
      if (q * p.price > left) {
        q = p.whole ? Math.ceil(left / p.price - EPS) : Math.ceil(left / p.price * 1e6) / 1e6;
        q = Math.min(q, order[i].quantity);
      }
      got[p.key] = before + q;
      left -= q * p.price;
    }
    return got;
  }

  // The same share of every pool; whole shares are topped up one by one where
  // rounding took most away.
  function share(list, gross) {
    var total = list.reduce(function (s, p) { return s + p.value; }, 0), f = Math.min(1, gross / total), got = {}, sum = 0;
    list.forEach(function (p) {
      var q = p.held * f;
      got[p.key] = p.whole ? Math.floor(q + EPS) : Math.min(p.held, Math.ceil(q * 1e6) / 1e6);
      sum += got[p.key] * p.price;
    });
    var rest = list.filter(function (p) { return p.whole; }).sort(function (a, b) { return (b.held * f - got[b.key]) * b.price - (a.held * f - got[a.key]) * a.price; });
    for (var i = 0; i < rest.length && sum < gross - 0.005; i++) {
      if (got[rest[i].key] + 1 <= rest[i].held + EPS) { got[rest[i].key] += 1; sum += rest[i].price; }
    }
    return got;
  }

  function plan(transactions, need, opts, deps) {
    need = need || {}; opts = opts || {};
    var amount = num(need.amount), today = ymd(need.today), date = ymd(need.date);
    if (!(amount > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today) return { error: 'invalid' };
    var y1 = yearOf(today), y2 = yearOf(date);
    if (y2 > y1 + 1) return { error: 'tooFar' };
    var build = (deps && deps.build) || report().build;
    var all = pools(transactions, { today: today, prices: need.prices, isPriced: need.isPriced, opts: opts });
    var out = need.exclude || [], list = all.list.filter(function (p) { return out.indexOf(p.key) < 0; });
    var byKey = {}; list.forEach(function (p) { byKey[p.key] = p; });
    var worth = list.reduce(function (s, p) { return s + p.value; }, 0);
    if (!list.length) return { error: 'nothing', noPrice: all.noPrice };

    function tax(txs, year) {
      var d = build(txs, Object.assign({}, opts, { year: year, jurisdiction: 'de' })).summary.germanDetail;
      return d ? num(d.totalTax) : NaN;
    }
    var base = {};
    function baseTax(year) { if (!(year in base)) base[year] = tax(transactions, year); return base[year]; }
    function sales(got, day) {
      return Object.keys(got).filter(function (k) { return got[k] > EPS; }).map(function (k) {
        var p = byKey[k];
        return { key: k, symbol: p.symbol, name: p.name, category: p.category, own: p.own, portfolioId: p.portfolioId, quantity: got[k], date: day, proceeds: got[k] * p.price };
      });
    }
    function booked(list1) {
      return list1.map(function (s, i) {
        var tx = { id: '__maermin_cash_need_' + i + '__', type: 'sell', category: s.category, symbol: s.symbol, quantity: s.quantity, price: byKey[s.key].price, currency: 'EUR', date: s.date };
        if (s.portfolioId != null) tx.portfolioId = s.portfolioId;
        return tx;
      });
    }
    // The report's extra tax of these sales, per year. A lower tax is shown but
    // not counted as money: it comes back later, if at all.
    function evaluate(list1) {
      var txs = transactions.concat(booked(list1));
      var proceeds = list1.reduce(function (s, x) { return s + x.proceeds; }, 0), sum = 0, due = 0;
      for (var y = y1; y <= y2; y++) { var d = tax(txs, y) - baseTax(y); sum += d; due += Math.max(0, d); }
      return { sales: list1, proceeds: proceeds, tax: sum, net: proceeds - due };
    }
    // The smallest sale that leaves the amount: raise the proceeds by what is
    // missing until nothing is. pick(gross) -> sales
    function solve(pick) {
      var gross = amount, r = null;
      for (var i = 0; i < 40; i++) {
        r = evaluate(pick(gross));
        if (isNaN(r.net)) return null;
        if (r.net >= amount - 0.005) return r;
        if (r.proceeds >= worth - 0.005) return null;
        gross = Math.min(worth, Math.max(gross, r.proceeds) + (amount - r.net) + 0.005);
      }
      return null;
    }
    // The pools without what earlier steps sold.
    function rest(done) {
      return list.map(function (p) {
        var gone = done.reduce(function (s, x) { return s + (x.key === p.key ? x.quantity : 0); }, 0), lots = [];
        p.lots.forEach(function (l) { var x = Math.min(gone, l.qty); gone -= x; if (l.qty - x > EPS) lots.push(Object.assign({}, l, { qty: l.qty - x })); });
        return Object.assign({}, p, { lots: lots });
      });
    }
    // Sell step by step: each step has a day, the pools it may use and either
    // no limit or "only as much as costs no tax" (the allowance and losses, the
    // sec. 23 Freigrenze). The limits are found once, then the steps are filled.
    function steps(list1, weight) {
      function sellStep(st, done, gross) {
        return sales(take(cheapFirst(rest(done).filter(st.only || function () { return true; }), st.day, opts, weight), gross), st.day);
      }
      function sum(l) { return l.reduce(function (s, x) { return s + x.proceeds; }, 0); }
      var full = [], goal = amount * 1.6;
      list1.forEach(function (st) {
        if (!st.free) { st.max = Infinity; return; }
        var year = yearOf(st.day), before = tax(transactions.concat(booked(full)), year), lo = 0, hi = Math.min(worth, goal);
        var costsNothing = function (g) { return tax(transactions.concat(booked(full.concat(sellStep(st, full, g)))), year) - before <= 0.005; };
        if (costsNothing(hi)) lo = hi; else for (var k = 0; k < 14; k++) { var mid = (lo + hi) / 2; if (costsNothing(mid)) lo = mid; else hi = mid; }
        st.max = lo;
        full = full.concat(sellStep(st, full, lo));
      });
      return function (gross) {
        var done = [];
        list1.forEach(function (st) {
          var g = Math.min(st.max, gross - sum(done));
          if (g > 0.005) done = done.concat(sellStep(st, done, g));
        });
        // one sale per holding and day
        return done.reduce(function (all, x) {
          var same = all.filter(function (y) { return y.key === x.key && y.date === x.date; })[0];
          if (!same) return all.concat([x]);
          same.quantity += x.quantity; same.proceeds += x.proceeds;
          return all;
        }, []);
      };
    }

    if (isNaN(baseTax(y1)) || isNaN(baseTax(y2))) return { error: 'noTax' };
    var most = evaluate(sales(share(list, worth), date));
    var found = [];
    var priv = function (p) { return p.category !== 'stocks'; }, cap = function (p) { return p.category === 'stocks'; };
    var ways = [[{ day: date }], [{ day: date, only: priv, free: true }, { day: date }]];
    // Turn of the year: as much today as this year's limits carry without tax,
    // the rest on the date.
    if (y2 > y1) ways.push([{ day: today, free: true }, { day: date }],
      [{ day: today, only: cap, free: true }, { day: date, only: priv, free: true }, { day: date }],
      [{ day: today, only: priv, free: true }, { day: today, only: cap, free: true }, { day: date, only: priv, free: true }, { day: date }]);
    ways.forEach(function (w) { [1, 1e3].forEach(function (weight) { found.push(solve(steps(w, weight))); }); });
    var mix = solve(function (g) { return sales(share(list, g), date); });
    // Lowest tax; between equals the fewest sales.
    var best = found.concat([mix]).filter(Boolean).sort(function (a, b) { return Math.abs(a.tax - b.tax) > 0.01 ? a.tax - b.tax : a.sales.length - b.sales.length; })[0] || null;
    if (!best) return { error: 'short', most: most.net, noPrice: all.noPrice };
    return { leastTax: best, sameMix: mix, noPrice: all.noPrice };
  }

  // ---- panel (Tax view, German rules) ----------------------------------------
  // props: { transactions, prices, exchangeRate, fxAt, portfolios, formatMoney,
  //          today, rev, forfeits(sale) -> match shares the sale would forfeit }
  function Panel(props) {
    var React = (typeof window !== 'undefined') ? window.React : null;
    if (!React || !window.MaerminTaxReport) return null;
    var e = React.createElement, useState = React.useState, useMemo = React.useMemo;
    var I18N = window.MaerminI18n, UIC = window.MaerminComponents;
    var money = props.formatMoney || function (v) { return I18N.money(v, 'EUR'); };
    var today = props.today || window.MaerminUtils.todayISO();
    var txs = props.transactions || [];
    var s0 = useState({ amount: '', date: today }), form = s0[0], setForm = s0[1];
    var s1 = useState([]), out = s1[0], setOut = s1[1];
    var s2 = useState(null), res = s2[0], setRes = s2[1];
    var opts = { baseCurrency: 'EUR', exchangeRate: props.exchangeRate, fxAt: props.fxAt, separateDepots: window.MaerminTaxReport.separateDepots({ portfolios: props.portfolios, jurisdiction: 'de' }) };
    var MK = window.MaerminMarket;
    var isPriced = function (sym) { return !(MK && MK.isCostFallback && MK.isCostFallback(sym)); };
    var depotKey = opts.separateDepots.join('\u0001');
    var all = useMemo(function () { return pools(txs, { today: today, prices: props.prices, isPriced: isPriced, opts: opts }).list; }, [txs, props.prices, today, depotKey, props.rev]);
    if (!all.length) return null;
    var pfName = function (id) { var p = (props.portfolios || []).filter(function (x) { return x && String(x.id) === String(id); })[0]; return p ? p.name : ''; };
    var label = function (x) { var n = x.own != null ? pfName(x.own) : ''; return x.symbol + (n ? ' · ' + n : ''); };
    var change = function (patch) { setForm(Object.assign({}, form, patch)); setRes(null); };
    function run() {
      var r;
      try { r = plan(txs, { amount: parseAmount(form.amount), date: form.date, today: today, prices: props.prices, exclude: out, isPriced: isPriced }, opts); } catch (err) { r = { error: 'noTax' }; }
      setRes(r);
    }
    var ERR = {
      invalid: function () { return __('cnInvalid', 'Enter an amount above 0 and a date from today on.'); },
      tooFar: function () { return __('cnTooFar', 'Choose a date up to the end of next year.'); },
      nothing: function () { return __('cnNothing', 'No holding is left to sell.'); },
      noTax: function () { return __('ssNoTax', 'The tax computation is not available.'); },
      short: function () { return __('cnShort', 'Not enough: selling all of these holdings would leave about {most} after tax.', { most: money(res.most) }); }
    };
    function way(id, title, note, w) {
      if (!w) return null;
      return e('section', { key: id, 'data-testid': 'cn-' + id, className: 'ui-cn__way', 'aria-label': title },
        e('h4', null, title), e('p', { className: 'ui-muted' }, note),
        e('ul', { className: 'ui-rows' },
          e('li', { className: 'ui-rows__row', 'data-testid': 'cn-' + id + '-net' }, e('span', { className: 'ui-muted' }, __('cnNet', 'Left after tax')), e('b', { className: 'num' }, money(w.net))),
          e('li', { className: 'ui-rows__row', 'data-testid': 'cn-' + id + '-tax' }, e('span', { className: 'ui-muted' }, w.tax < -0.005 ? __('cnTaxLess', 'Less tax (not counted as money received)') : __('cnTax', 'Extra tax')),
            e('b', { className: ['num', w.tax > 0.005 ? 'tone-warning' : ''].join(' ').trim() }, money(Math.abs(w.tax) < 0.005 ? 0 : w.tax))),
          w.sales.map(function (s) {
            var lost = props.forfeits ? props.forfeits(s) : 0;
            return e('li', { key: s.key + s.date, className: 'ui-rows__row', 'data-cn-sale': s.symbol },
              e('span', { className: 'ui-rows__main' }, e('b', null, label(s)),
                e('span', { className: 'ui-muted' }, __('cnSell', 'Sell {q} on {date}', { q: I18N.num(s.quantity, { min: 0, max: 6 }), date: I18N.date(s.date) })),
                lost > 0 ? e('span', { className: 'tone-warning', 'data-testid': 'cn-forfeit' }, '! ' + __('cnForfeit', 'Forfeits {n} unvested match shares', { n: I18N.num(lost, { min: 0, max: 4 }) })) : null),
              e('span', { className: 'num' }, money(s.proceeds)));
          }))));
    }
    return e(UIC.Card, { 'data-testid': 'cash-need-panel', className: 'ui-taxp', headingLevel: 'h3', title: __('cnTitle', 'I need an amount'),
      subtitle: __('cnIntro', 'You need money by a date: which sales would raise it after tax, worked out with the tax report in two ways. Nothing is booked.') },
      e('form', { className: 'ui-form-grid', onSubmit: function (ev) { ev.preventDefault(); run(); } },
        e(UIC.Input, { id: 'cn-amount', 'data-testid': 'cn-amount', inputMode: 'decimal', label: __('cnAmount', 'Amount after tax (EUR)'), placeholder: I18N.num(20000, 0), value: form.amount, onChange: function (ev) { change({ amount: ev.target.value }); } }),
        e(UIC.Input, { id: 'cn-date', 'data-testid': 'cn-date', type: 'date', min: today, label: __('cnDate', 'Needed on'), value: form.date, onChange: function (ev) { change({ date: ev.target.value }); } }),
        e('div', { className: 'ui-form-grid__action' }, e(UIC.Button, { variant: 'primary', type: 'submit', 'data-testid': 'cn-run', disabled: !form.amount }, __('cnRun', 'Show ways')))),
      e('details', { className: 'ui-cn__pick' },
        e('summary', null, __('cnPick', 'Holdings that may be sold ({n} of {total})', { n: all.filter(function (p) { return out.indexOf(p.key) < 0; }).length, total: all.length })),
        e('div', { className: 'ui-bi-chips', role: 'group', 'aria-label': __('cnPickAria', 'Holdings that may be sold') }, all.map(function (p) {
          var on = out.indexOf(p.key) < 0;
          return e(UIC.Chip, { key: p.key, pressed: on, 'data-cn-pick': p.symbol, onClick: function () { setOut(on ? out.concat([p.key]) : out.filter(function (k) { return k !== p.key; })); setRes(null); } }, label(p));
        }))),
      e('div', { role: 'status' },
        res && res.error ? e('p', { 'data-testid': 'cn-error', className: ['ui-callout', 'ui-callout--warn'].join(' ') }, ERR[res.error]()) : null,
        res && !res.error ? e('div', { 'data-testid': 'cn-result', className: 'ui-taxp__body' },
          e('div', { className: 'ui-cn__ways' },
            way('least', __('cnLeast', 'Least tax'), __('cnLeastNote', 'The lowest tax found. Your mix of holdings changes.'), res.leastTax),
            way('mix', __('cnMix', 'Keep the mix'), __('cnMixNote', 'The same share of every holding, as near as whole shares allow.'), res.sameMix)),
          res.noPrice && res.noPrice.length ? e('p', { className: 'ui-muted', 'data-testid': 'cn-noprice' }, __('cnNoPrice', 'Left out, no market price: {list}', { list: res.noPrice.join(', ') })) : null,
          e('p', { className: 'ui-note' }, __('cnNote', "An estimate with today's prices, without order fees; taxes on private sales (crypto) at the flat-rate estimate and due with the tax return. Skins, options, bonds and own categories are not included. Not advice."))) : null));
  }

  var api = { parseAmount: parseAmount, pools: pools, plan: plan, Panel: Panel };
  if (typeof window !== 'undefined') window.MaerminCashNeed = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
