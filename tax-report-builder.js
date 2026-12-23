// ============================================================================
// MAERMIN — Tax Report Builder  (window.MaerminTaxReport)
// ----------------------------------------------------------------------------
// Produces a filing-grade tax report: a single structured object covering all
// the sections a tax advisor / authority expects, plus PDF and Excel exporters.
//
//   build(transactions, opts) -> report   (pure, currency-correct FIFO)
//   exportPDF(report)                      (jsPDF + autotable)
//   exportExcel(report)                    (HTML-table .xls — opens in Excel,
//                                           no extra dependency)
//
// Sections: Tax-Year Summary · Realized Gains · Realized Losses · Dividend
// Income · Interest Income · Withholding Tax · Foreign Tax · Currency
// Conversion · Transaction Summary · Open Positions · Corporate Actions.
//
// All monetary figures are converted to a single base currency (default EUR)
// using the supplied USD→base rate, so the report is internally consistent.
// FIFO matching records acquisition date, disposal date and holding period per
// lot. Pure core is unit-tested in test/tax-report.test.js.
// ============================================================================
(function () {
  'use strict';
// Translation lookup (i18n.js): __('key', 'English fallback', { slot: value }).
function __(k, f, v) { return (typeof window !== 'undefined' && window.MaerminI18n ? window.MaerminI18n : require('./i18n.js')).t(k, f, v); }

  function num(v) { var n = parseFloat(v); return isNaN(n) ? 0 : n; }
  // A written date keeps its day ("2027-01-01T00:30:00" is 1 January, not 31
  // December in UTC); other values: their local date, epoch numbers in UTC.
  function ymd(d) {
    if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d)) return d.slice(0, 10);
    try { var t = new Date(d); return isNaN(t.getTime()) ? '' : (typeof d === 'number' ? t.toISOString().slice(0, 10) : (typeof window !== 'undefined' && window.MaerminUtils ? window.MaerminUtils : require('./utils.js')).todayISO(t)); } catch (e) { return ''; }
  }
  // §23 EStG / US long-term: the holding period must EXCEED one year. The
  // period ends on the anniversary of the acquisition (§§187, 188 BGB; a
  // 29 Feb purchase ends on 28 Feb), so a sale ON the anniversary is still
  // short-term and the first long-term / tax-free day is the day after.
  function oneYearAnniversary(iso) {
    var s = String(iso || '').slice(0, 10);
    var y = parseInt(s.slice(0, 4), 10), m = parseInt(s.slice(5, 7), 10), d = parseInt(s.slice(8, 10), 10);
    if (!(y > 0 && m > 0 && d > 0)) return '';
    var last = new Date(Date.UTC(y + 1, m, 0)).getUTCDate();
    return (y + 1) + '-' + String(m).padStart(2, '0') + '-' + String(Math.min(d, last)).padStart(2, '0');
  }
  function heldOverOneYear(acquiredISO, disposedISO) {
    var ann = oneYearAnniversary(acquiredISO);
    return !!ann && String(disposedISO || '').slice(0, 10) > ann;
  }

  // Convert a per-unit price (or amount) in `cur` into the base currency. When
  // an `fxAt(dateISO)` resolver and a date are supplied, USD uses the rate AT
  // THAT DATE (ECB-style, correct for German tax); otherwise the single static
  // `rate` (backward-compatible).
  // Amount -> base (EUR) via the shared transaction converter (EUR, USD and
  // USD stablecoins at the date's rate, other fiat at the current cross rate,
  // unknown currencies unconverted - the ledger reports those).
  function fxMod() {
    if (typeof window !== 'undefined' && window.MaerminFxHistory) return window.MaerminFxHistory;
    try { return require('./fx-history.js'); } catch (e) { return null; }
  }
  function toBase(amount, cur, rate, dateISO, fxAt) {
    var F = fxMod();
    if (F && F.txToEUR) return F.txToEUR(amount, cur, dateISO, rate, fxAt).value;
    var a = num(amount);
    if (cur === 'USD') {
      var r = (fxAt && dateISO) ? (fxAt(dateISO) || rate) : rate; // rate = USD→base (EUR)
      if (r > 0) return a * r;
    }
    return a;
  }

  // Currency-correct FIFO. Returns realized disposals (one row per sell lot
  // match aggregated per sell) with acquisition/disposal dates + holding period.
  // `fxAt` (optional) prices each leg on its own transaction date.
  function ledger() {
    if (typeof window !== 'undefined' && window.MaerminLedger) return window.MaerminLedger;
    return require('./ledger.js');
  }
  function lossCarryMod() {
    if (typeof window !== 'undefined' && window.MaerminLossCarry) return window.MaerminLossCarry;
    try { return typeof require === 'function' ? require('./loss-carry.js') : null; } catch (e) { return null; }
  }
  // Disposals of the tax year from the ONE FIFO implementation (ledger.js).
  function optionsApi() {
    if (typeof window !== 'undefined' && window.MaerminOptions) return window.MaerminOptions;
    try { return typeof require === 'function' ? require('./options-engine.js') : null; } catch (e) { return null; }
  }
  // Options (category 'options': quantity = contracts, price = premium per
  // share) do not belong in the share FIFO - it ignored the contract size and
  // lost short positions (AUDIT BUG-022). The options engine books them per
  // contract, one row per closing trade or expiry; under German law the premium
  // of a written option counts on the day it is received.
  function optionDisposals(transactions, year, rate, fxAt, german) {
    var OE = optionsApi();
    if (!OE || !OE.optionLots) return [];
    var out = [];
    OE.optionLots(transactions, { exchangeRate: rate, fxAt: fxAt, premiumAtReceipt: german }).forEach(function (c) {
      c.disposals.forEach(function (d) {
        if (year && parseInt(d.date.slice(0, 4), 10) !== year) return;
        out.push({
          symbol: c.symbol.toUpperCase(), category: 'options', symbolName: '', quantity: d.qty,
          acquisitionDate: d.openDate, disposalDate: d.date,
          holdingPeriodDays: 0, longTerm: false,
          proceeds: d.proceeds, costBasis: d.costBasis, gain: d.gain
        });
      });
    });
    return out;
  }

  // P5-4.6: crypto FIFO per wallet (portfolio) - the BMF's wallet-based view
  // (6.3.2025) - when the German tax setting cryptoPerWallet is on (or
  // opts.cryptoPerWallet says so). Pooled across portfolios otherwise.
  function cryptoPerWallet(opts) {
    opts = opts || {};
    if ((opts.jurisdiction || 'de') !== 'de') return false;
    if (opts.cryptoPerWallet != null) return !!opts.cryptoPerWallet;
    var TSmod = opts.taxSettingsModule || (typeof window !== 'undefined' && window.MaerminTaxSettings) || null;
    var TS = opts.taxSettings || (TSmod && TSmod.load && TSmod.load()) || null;
    return !!(TS && TS.cryptoPerWallet);
  }
  // FINDINGS M-15: portfolios marked as a separate depot keep their own FIFO
  // pool for shares and funds (§ 20 Abs. 4 S. 7 EStG). German law, so only for
  // the German report; opt-in per portfolio, nothing marked = pooled as before.
  function separateDepots(opts) {
    opts = opts || {};
    if ((opts.jurisdiction || 'de') !== 'de') return [];
    if (Array.isArray(opts.separateDepots)) return opts.separateDepots.map(String);
    return ledger().depotsOf ? ledger().depotsOf(portfolioList(opts)) : [];
  }
  function portfolioList(opts) {
    if (opts && Array.isArray(opts.portfolios)) return opts.portfolios;
    try { var v = (typeof localStorage !== 'undefined') ? JSON.parse(localStorage.getItem('maermin_portfolios') || '[]') : []; return Array.isArray(v) ? v : []; } catch (e) { return []; }
  }
  function depotLabel(ids, portfolios) {
    if (!ids || !ids.length) return '';
    var names = ids.map(function (id) {
      var p = (portfolios || []).filter(function (x) { return x && String(x.id) === String(id); })[0];
      return (p && p.name) || id;
    });
    return __('trMethodDepots', 'Shares and funds: FIFO per depot for {names}; the other portfolios are one depot', { names: names.join(', ') });
  }
  function methodLabel(m) {
    return m === 'fifo-wallet' ? __('trMethodWallet', 'Crypto: FIFO per wallet (portfolio), BMF 6.3.2025')
      : __('trMethodPooled', 'Crypto: FIFO across all wallets');
  }

  // Splits are applied by the caller (build), so the ledger must not re-apply.
  function fifo(transactions, year, rate, fxAt, perWallet, depots, german) {
    var shares = (transactions || []).filter(function (tx) { return !(tx && tx.category === 'options'); });
    var L = ledger().build(shares, { exchangeRate: rate, fxAt: fxAt, applyCorporateActions: false, perWallet: perWallet ? ['crypto'] : undefined,
      depots: depots && depots.length ? depots : undefined });
    var disposals = [];
    L.list.forEach(function (g) {
      var symbol = String(g.symbol || '').toUpperCase();
      g.disposals.forEach(function (d) {
        if (year && parseInt(d.disposalDate.slice(0, 4), 10) !== year) return;
        disposals.push({
          symbol: symbol, category: g.category, symbolName: g.symbolName || '',
          quantity: d.qty,
          acquisitionDate: d.acquisitionDate, disposalDate: d.disposalDate,
          holdingPeriodDays: d.holdingPeriodDays, longTerm: d.longTerm,
          proceeds: d.proceeds, costBasis: d.costBasis, gain: d.gain
        });
      });
    });
    disposals = disposals.concat(optionDisposals(transactions, year, rate, fxAt, german));
    disposals.sort(function (a, b) { return a.disposalDate < b.disposalDate ? -1 : (a.disposalDate > b.disposalDate ? 1 : 0); });
    return disposals;
  }

  // US estimate over currency-correct disposals: short-term at an ordinary-
  // income estimate (24%), long-term at 15%; losses net across both buckets.
  function usEstimate(disposals) {
    var st = 0, lt = 0;
    (disposals || []).forEach(function (d) { if (d.longTerm) lt += d.gain; else st += d.gain; });
    var s2 = st, l2 = lt;
    if (s2 < 0) { l2 += s2; s2 = 0; }
    if (l2 < 0) { s2 = Math.max(0, s2 + l2); l2 = 0; }
    var shortTermTax = s2 * 0.24, longTermTax = l2 * 0.15;
    return { jurisdiction: 'us', shortTermGains: st, longTermGains: lt, shortTermTax: shortTermTax,
      longTermTax: longTermTax, totalTax: shortTermTax + longTermTax, shortTermRate: 24, longTermRate: 15 };
  }

  // Units of `symbol` held at the end of `year`: open lots of the one FIFO
  // ledger (txs are already split-adjusted by build(), so no second pass).
  // A unit bought during the year counts with its twelfths (sec. 18 (2)
  // InvStG), the share of the year's Vorabpauschale that belongs to it.
  function monthsFactor(date, year) {
    var GT = (typeof window !== 'undefined' && window.TaxCalculationEngine && window.TaxCalculationEngine.GermanTax) || require('./tax-calculation-engine.js').GermanTax;
    return GT.monthsFactorForPurchase(ymd(date), year);
  }
  function weightedUnitsAt(txs, symbol, year) {
    var iso = year + '-12-31';
    var f = (txs || []).filter(function (tx) {
      return tx && (tx.type === 'buy' || tx.type === 'sell') && String(tx.symbol || tx.name || '').toUpperCase() === symbol && ymd(tx.date) <= iso;
    });
    var q = 0;
    ledger().build(f, { exchangeRate: 1, applyCorporateActions: false }).list.forEach(function (g) {
      g.openLots.forEach(function (l) { q += l.qty * monthsFactor(l.date, year); });
    });
    return q > 1e-9 ? q : 0;
  }

  // Coins received as staking, mining or similar income (CoinTracking books them
  // as purchases at their value and keeps the kind in the note). They are income
  // under sec. 22 no. 3 EStG, which this report does not compute, so it names them.
  var CRYPTO_INCOME = /^CoinTracking · (staking|mining( \(commercial\))?|masternode|minting|lending income|interest income|zinseinnahme|zinsen|reward ?\/ ?bonus|belohnung ?\/ ?bonus)( ·|$)/i;
  function cryptoIncome(txs, year, rate, fxAt) {
    var out = { count: 0, value: 0, noValue: 0 };
    (txs || []).forEach(function (tx) {
      if (!tx || tx.type !== 'buy' || tx.category !== 'crypto' || ymd(tx.date).slice(0, 4) !== String(year) || !CRYPTO_INCOME.test(String(tx.notes || ''))) return;
      var v = toBase(num(tx.quantity) * num(tx.price), tx.currency, rate, tx.date, fxAt);
      out.count++;
      if (v > 0) out.value += v; else out.noValue++;
    });
    return out.count ? out : null;
  }
  function cryptoIncomeText(c, amount) {
    return __('trCryptoIncome', 'Not included: {n} {n:receipt|receipts} of staking, mining or similar crypto income, worth {amount} when received. In Germany this is usually other income (sec. 22 no. 3 EStG) and taxable once all such income of the year reaches 256 €.', { n: c.count, amount: amount })
      + (c.noValue ? ' ' + __('trCryptoIncomeNoValue', '{n} of them {n:has|have} no value in the file, so the sum is too low.', { n: c.noValue }) : '');
  }

  // Vorabpauschale credit for one disposal lot (see build()).
  function vapCreditForLot(txs, vapRecords, d) {
    var bySym = (vapRecords && vapRecords[d.symbol]) || {};
    var sellYear = parseInt(String(d.disposalDate).slice(0, 4), 10);
    var credit = 0;
    Object.keys(bySym).forEach(function (y) {
      var yr = parseInt(y, 10), amt = num(bySym[y]);
      if (!(yr < sellYear) || !(amt > 0)) return;
      var yearEnd = yr + '-12-31';
      if (String(d.acquisitionDate) > yearEnd) return; // lot not held at that year end
      var units = weightedUnitsAt(txs, d.symbol, yr);
      if (units > 0) credit += amt * Math.min(1, d.quantity * monthsFactor(d.acquisitionDate, yr) / units);
    });
    return credit;
  }

  // On-screen KPIs derived from a built report, so the Tax view and the
  // PDF/Excel export always show the same numbers.
  function kpis(report) {
    var empty = { realizedGains: 0, shortTerm: 0, longTerm: 0, taxLiability: 0, taxFree: 0 };
    if (!report || !report.summary) return empty;
    var st = 0, lt = 0;
    (report.realizedGains || []).concat(report.realizedLosses || []).forEach(function (d) {
      if (d.longTerm) lt += d.gain; else st += d.gain;
    });
    var g = report.summary.germanDetail;
    // Austria (P5-4.9): no short/long-term split; the cards show the taxable
    // realised result, the income at 27.5 % and the tax-free Altvermögen.
    var at = report.summary.austrianDetail;
    if (at) {
      return {
        realizedGains: at.gains + at.losses, shortTerm: at.pool27, longTerm: at.altvermoegenExempt,
        taxLiability: at.tax, taxFree: at.altvermoegenExempt,
        labels: { shortTerm: __('atPool', 'Income at 27.5 %'), longTerm: __('atAlt', 'Crypto Altvermögen, tax-free') }
      };
    }
    // Switzerland (P5-4.10): no tax amount (cantonal); the cards show the
    // year-end wealth and the VST to reclaim, converted back to the base currency.
    var ch = report.summary.swissDetail;
    if (ch) {
      var back = function (v) { return ch.chfPerEur > 0 ? v / ch.chfPerEur : 0; };
      return {
        realizedGains: report.summary.netRealized, shortTerm: back(ch.totals.valueCHF), longTerm: back(ch.totals.vstClaim),
        taxLiability: 0, taxFree: report.summary.netRealized,
        labels: { shortTerm: __('chValue', 'Securities and crypto at year-end (wealth)'), longTerm: __('chVst', 'Verrechnungssteuer to reclaim (35 % of A)') }
      };
    }
    return {
      realizedGains: report.summary.netRealized,
      shortTerm: st,
      longTerm: lt,
      taxLiability: report.summary.estimatedTaxLiability || 0,
      taxFree: g && g.crypto ? g.crypto.exemptLongTermGains : 0
    };
  }

  // ---- main builder --------------------------------------------------------
  function build(transactions, opts) {
    opts = opts || {};
    var year = opts.year || new Date().getFullYear();
    var rate = num(opts.exchangeRate) || 0; // USD→base (static fallback)
    var fxAt = (typeof opts.fxAt === 'function') ? opts.fxAt : null; // per-date USD→base
    var base = opts.baseCurrency || 'EUR';
    var jurisdiction = opts.jurisdiction || 'de';
    // Apply recorded stock splits before FIFO so realized gains/losses and open
    // positions use split-adjusted lots. Identity when no split is recorded, and
    // guarded for the engine being absent (e.g. headless Node tests).
    var txs = (typeof window !== 'undefined' && window.MaerminCorporateActions)
      ? window.MaerminCorporateActions.adjust(transactions || [])
      : (transactions || []);
    // Calendar year of the stored date string itself. getFullYear() would use
    // the device's time zone and move a 1 January item into the previous year
    // west of UTC (dates are stored as UTC 'YYYY-MM-DD').
    var inYear = function (d) { return parseInt(ymd(d).slice(0, 4), 10) === year; };

    var perWallet = cryptoPerWallet(opts);
    var depots = separateDepots(opts);
    var disposals = fifo(txs, year, rate, fxAt, perWallet, depots, jurisdiction === 'de');
    // P5-4.9: Austria has its own cost rule (moving average per depot and
    // wallet, no fees, crypto swaps not realised) - its disposals replace FIFO.
    var austrianDetail = null;
    if (jurisdiction === 'at') {
      var ATm = (typeof window !== 'undefined' && window.MaerminATTax) || (typeof require === 'function' ? require('./at-tax.js') : null);
      if (ATm) {
        austrianDetail = ATm.compute(txs, { year: year, exchangeRate: rate, fxAt: fxAt, funds: opts.atFunds || ATm.loadFunds(),
          priceHistory: opts.priceHistory || (typeof window !== 'undefined' && window.MaerminMarket && window.MaerminMarket.get ? window.MaerminMarket.get('priceHistory') : null) || {} });
        disposals = austrianDetail.disposals;
      }
    }
    // P5-4.10: Switzerland - the Wertschriftenverzeichnis in CHF; no tax amount.
    var swissDetail = null;
    if (jurisdiction === 'ch') {
      var CHm = (typeof window !== 'undefined' && window.MaerminCHTax) || (typeof require === 'function' ? require('./ch-tax.js') : null);
      if (CHm) {
        var chSt = opts.chSettings || CHm.loadSettings();
        swissDetail = CHm.compute(txs, { year: year, exchangeRate: rate, fxAt: fxAt, chfPerEur: opts.chfPerEur, today: opts.today, countryOf: opts.countryOf,
          funds: opts.chFunds || chSt.funds, settings: chSt,
          priceHistory: opts.priceHistory || (typeof window !== 'undefined' && window.MaerminMarket && window.MaerminMarket.get ? window.MaerminMarket.get('priceHistory') : null) || {} });
      }
    }
    var realizedGains = disposals.filter(function (d) { return d.gain >= 0; });
    var realizedLosses = disposals.filter(function (d) { return d.gain < 0; });
    var totalGains = realizedGains.reduce(function (s, d) { return s + d.gain; }, 0);
    var totalLosses = realizedLosses.reduce(function (s, d) { return s + d.gain; }, 0);

    // Dividend income — explicit dividend transactions, plus manual divevents.
    var dividends = [];
    txs.forEach(function (tx) {
      // Type only: a free-text note ("Dividend reinvestment" on a BUY) must
      // never turn a purchase into taxable dividend income.
      if (tx.type === 'dividend' && inYear(tx.date)) {
        var gross = toBase(num(tx.quantity) * num(tx.price) || num(tx.amount), tx.currency, rate, tx.date, fxAt);
        dividends.push({ symbol: (tx.symbol || '').toUpperCase(), date: ymd(tx.date), gross: gross,
          withholding: toBase(tx.withholdingTax, tx.currency, rate, tx.date, fxAt), currency: tx.currency || base });
      }
    });
    try {
      var events = (opts.dividendEvents) || JSON.parse((typeof localStorage !== 'undefined' && localStorage.getItem('maermin_divevents')) || '[]');
      // Manual calendar entries are skipped when the same payout (symbol +
      // day) is already booked as a dividend transaction (e.g. auto-booking),
      // otherwise it would be counted twice.
      var booked = {};
      dividends.forEach(function (d) { booked[d.symbol + '|' + d.date] = true; });
      // "Auto-fetch dividends" entries (ids auto-*) are a projected schedule,
      // and an entry dated after today has not been paid: neither is income
      // (audit 2026-10-24 BUG-1). Today is the local date unless given.
      var now = new Date();
      var today = opts.today || (now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0'));
      (events || []).forEach(function (e) {
        if (!e || String(e.id || '').indexOf('auto-') === 0 || ymd(e.date) > today) return;
        if (inYear(e.date) && !booked[(e.symbol || '').toUpperCase() + '|' + ymd(e.date)]) dividends.push({ symbol: (e.symbol || '').toUpperCase(), date: ymd(e.date),
          gross: toBase(e.amount, e.currency, rate, e.date, fxAt), withholding: toBase(e.withholding, e.currency, rate, e.date, fxAt), currency: e.currency || base });
      });
    } catch (e) {}
    var dividendIncome = dividends.reduce(function (s, d) { return s + d.gross; }, 0);
    var withholdingTax = dividends.reduce(function (s, d) { return s + (d.withholding || 0); }, 0);

    // Interest income — explicit interest transactions.
    var interest = [];
    txs.forEach(function (tx) {
      if (tx.type === 'interest' && inYear(tx.date)) {
        interest.push({ source: tx.symbol || tx.notes || 'Interest', date: ymd(tx.date),
          amount: toBase(num(tx.amount) || num(tx.quantity) * num(tx.price), tx.currency, rate, tx.date, fxAt) });
      }
    });
    var interestIncome = interest.reduce(function (s, i) { return s + i.amount; }, 0);

    // P5-3.9: accrued interest of bond trades (bonds.js) - paid on a purchase
    // is negative capital income of that year, received on a sale positive;
    // both sit in the 'other' pot like the bond's gain or loss.
    var BD = (typeof window !== 'undefined' && window.MaerminBonds) || (typeof require === 'function' ? require('./bonds.js') : null);
    var accruedInterest = (BD ? BD.accruedRows(txs, year) : []).map(function (r) {
      return { symbol: r.symbol, date: r.date, type: r.type, amount: toBase(r.amount, r.currency, rate, r.date, fxAt) };
    });
    var accruedInterestNet = accruedInterest.reduce(function (s, r) { return s + r.amount; }, 0);

    // Foreign tax — dividends/income in a non-base currency carry foreign tax
    // (withholding on foreign payers). We surface the withholding on USD payers.
    var foreignTax = dividends.filter(function (d) { return d.currency && d.currency !== base; })
      .reduce(function (s, d) { return s + (d.withholding || 0); }, 0);

    // Currency conversion details — every non-base transaction in the year.
    var currencyConversions = txs.filter(function (tx) { return tx.currency && tx.currency !== base && inYear(tx.date); })
      .map(function (tx) {
        var orig = ledger().isCash(tx) ? num(tx.amount) : num(tx.quantity) * num(tx.price);
        // The rate actually applied to THIS currency on that date (the USD
        // rate was printed for every currency, e.g. next to a CHF trade).
        var baseAmount = toBase(orig, tx.currency, rate, tx.date, fxAt);
        var txRate = orig ? baseAmount / orig : toBase(1, tx.currency, rate, tx.date, fxAt);
        return { date: ymd(tx.date), symbol: (tx.symbol || '').toUpperCase(), currency: tx.currency,
          originalAmount: orig, rate: txRate, baseAmount: baseAmount };
      });

    // P5-1.3: cash bookings of the year (EUR at each date), for information:
    // taxes already paid or refunded, stand-alone fees and interest charges.
    // They do not change the computed tax (Germany: costs are not deductible,
    // § 20 (9) EStG; withheld tax is credited by the tax office, not here).
    var cashYear = ledger().cashFlows(txs, { exchangeRate: rate, fxAt: fxAt }).byYear[String(year)] || {};
    var cashBookings = {};
    ['tax', 'tax_refund', 'fee', 'fee_refund', 'interest_charge'].forEach(function (k) { cashBookings[k] = Math.round((cashYear[k] || 0) * 100) / 100; });

    // Transaction summary — counts by type in the year.
    var txSummary = {};
    txs.filter(function (tx) { return inYear(tx.date); }).forEach(function (tx) {
      var k = tx.type || 'other'; txSummary[k] = (txSummary[k] || 0) + 1;
    });

    // Open positions overview — unrealized snapshot from the supplied portfolio.
    var openPositions = [];
    var portfolio = opts.portfolio || {};
    var prices = opts.prices || {};
    ['crypto', 'stocks', 'skins', 'commodities'].forEach(function (cls) {
      (portfolio[cls] || []).forEach(function (p) {
        var amt = num(p.amount); if (amt <= 0) return;
        var s = p.symbol || p.name || '';
        var price = prices[s] || prices[s.toLowerCase()] || prices[s.toUpperCase()] || num(p.purchasePrice);
        var cost = num(p.purchasePrice) * amt;
        var value = price * amt;
        openPositions.push({ symbol: s, category: cls, quantity: amt, costBasis: cost, marketValue: value, unrealized: value - cost });
      });
    });

    // Corporate actions — splits / reinvestments flagged on transactions.
    var corporateActions = txs.filter(function (tx) {
      return inYear(tx.date) && (tx.type === 'split' || tx.type === 'reinvest' || (tx.notes || '').toLowerCase().indexOf('split') > -1);
    }).map(function (tx) { return { date: ymd(tx.date), symbol: (tx.symbol || '').toUpperCase(), type: tx.type, detail: tx.notes || '' }; });

    // Tax liability estimate. Germany: the ordered computation below
    // (germanDetail). US: short/long-term rate estimate over THESE currency-
    // correct FIFO disposals (the legacy engine priced USD legs as EUR).
    var taxLiability = 0, summaryExtra = {};
    if (jurisdiction === 'us') {
      summaryExtra = usEstimate(disposals);
      taxLiability = summaryExtra.totalTax;
    }
    if (austrianDetail) taxLiability = austrianDetail.tax;

    // ---- German fund taxation detail (Vorabpauschale + Teilfreistellung) ----
    // Statutory order via TaxCalculationEngine.GermanTax: Teilfreistellung ->
    // Verrechnung -> Sparerpauschbetrag -> Abgeltungsteuer/Soli/Kirchensteuer.
    // GermanTax is injectable (opts.germanTax) so this stays Node-testable
    // without the browser global. Inputs the view gathers (fund types, recorded
    // Vorabpauschalen, current-year Vorabpauschalen, church-tax rate) arrive
    // through opts; browser callers fall back to the locally stored settings.
    var germanDetail = null;
    var GT = opts.germanTax || (typeof window !== 'undefined' && window.TaxCalculationEngine && window.TaxCalculationEngine.GermanTax);
    if (jurisdiction === 'de' && GT && typeof GT.computeGermanTaxDetailed === 'function') {
      try {
        var fundTypes = opts.fundTypes || (GT.loadFundTypes ? GT.loadFundTypes() : {});
        var vapRecords = opts.vapRecords || (GT.loadVapRecords ? GT.loadVapRecords() : {});
        // Current-year Vorabpauschalen: explicit, or derived from the records
        // the Tax view saved for the report year (one store, no extra plumbing).
        // The Vorabpauschale of value year Y is deemed received on the first
        // working day of Y+1 (sec. 18 (3) InvStG), so report year R taxes the
        // amounts recorded for R-1.
        var vorabpauschalen = opts.vorabpauschalen;
        if (!vorabpauschalen) {
          vorabpauschalen = [];
          Object.keys(vapRecords).forEach(function (sym) {
            var amt = vapRecords[sym] && parseFloat(vapRecords[sym][year - 1]);
            if (isFinite(amt) && amt > 0) vorabpauschalen.push({ symbol: sym, amount: amt });
          });
        }
        // Central user tax settings (rates/flags/allowance) + per-position
        // manual taxable overrides. Both fall back to defaults when absent.
        var TSmod = opts.taxSettingsModule || (typeof window !== 'undefined' && window.MaerminTaxSettings) || null;
        var TS = opts.taxSettings || (TSmod && TSmod.load && TSmod.load()) || null;
        // An explicit church-tax rate wins: the engine computes from the
        // settings object, so carry it there (it used to be passed only as
        // kirchensteuerRate, which the engine ignores once settings exist).
        if (TS && opts.kirchensteuerRate != null) TS = Object.assign({}, TS, { kirchensteuer: opts.kirchensteuerRate });
        // Make the engine's tax step honour custom rate / Soli toggle even in
        // the window-less Node path by carrying the resolver on the settings.
        if (TS && TSmod && TSmod.computeAbgeltung && !TS.__computeAbgeltung) {
          TS.__computeAbgeltung = TSmod.computeAbgeltung;
        }
        var posOverrides = opts.taxOverrides || (typeof window !== 'undefined' && window.MaerminTaxSettings && window.MaerminTaxSettings.loadOverrides && window.MaerminTaxSettings.loadOverrides()) || {};
        var lookupOverride = (typeof window !== 'undefined' && window.MaerminTaxSettings && window.MaerminTaxSettings.positionOverride)
          ? function (sym) { return window.MaerminTaxSettings.positionOverride(posOverrides, sym, year); }
          : function (sym) { var v = posOverrides[String(sym || '').toUpperCase() + '|' + year]; return (typeof v === 'number' && isFinite(v)) ? v : null; };
        var kirchensteuerRate = opts.kirchensteuerRate != null ? opts.kirchensteuerRate
          : (TS ? TS.kirchensteuer : (GT.loadKirchensteuerRate ? GT.loadKirchensteuerRate() : 0));
        // Capital income block: every non-crypto disposal (crypto follows the
        // private-sale rules below). Prior-year Vorabpauschalen recorded for a
        // symbol are credited against its disposals, oldest first. A manual
        // per-position taxable override, when set, REPLACES the computed gain.
        // Credit per UNIT sold (sec. 19 (1) InvStG): each recorded year's
        // Vorabpauschale is spread over the units held at the end of that
        // year, and a disposal lot is credited only for the years its units
        // were already held. The credit may turn a gain into a loss.
        // Loss pot per disposal: a direct share (category stocks, not a fund)
        // goes to the 'shares' pot (sec. 20 (6) S.4 EStG). Funds are the
        // user's fund-type classification or the X-Ray fund heuristic - the
        // same rule the Tax view uses for the advisor's pots.
        var LT = (typeof window !== 'undefined') && window.MaerminLookThrough;
        // A holding stored under its ISIN is known as a fund only by its name,
        // which dividends and Vorabpauschalen do not carry: look it up.
        var nameOf = {};
        txs.forEach(function (tx) { var s = String((tx && tx.symbol) || '').toUpperCase(), n = tx && (tx.symbolName || tx.name); if (s && n && !nameOf[s]) nameOf[s] = n; });
        var fundRule = (typeof opts.isFund === 'function') ? opts.isFund : function (sym, name) {
          if (fundTypes[sym] && fundTypes[sym] !== 'none') return true;
          return !!(LT && LT.isFundCandidate && LT.isFundCandidate(sym, name));
        };
        var isFund = function (sym, name) { return fundRule(sym, name || nameOf[sym]); };
        // Only foreign tax can be credited (sec. 32d (5) EStG): not the German
        // tax a bank withheld on a German share, and nothing on a fund payout
        // (the Teilfreistellung stands in for it since 2018).
        var WHT = (typeof window !== 'undefined' && window.MaerminWithholding) || null;
        var countryOf = (typeof opts.countryOf === 'function') ? opts.countryOf : function (sym) { return WHT && WHT.countryOf ? WHT.countryOf(sym) : null; };
        var isGerman = function (sym) { return /^DE[A-Z0-9]{9}\d$/.test(sym) || countryOf(sym) === 'DE'; };
        var kapDividends = dividends.map(function (d) {
          return { symbol: d.symbol, gross: d.gross, withholding: (fundTypes[d.symbol] && fundTypes[d.symbol] !== 'none') || isFund(d.symbol) || isGerman(d.symbol) ? 0 : d.withholding };
        });
        var CLS = (typeof window !== 'undefined' && window.MaerminTaxSettings) || require('./tax-settings.js');
        var potOf = function (d) { return (d.category === 'stocks' && !CLS.isGoldClaim(d.symbol, d.symbolName || nameOf[d.symbol]) && !isFund(d.symbol, d.symbolName)) ? 'shares' : 'other'; };
        // Private sales (sec. 23 EStG): crypto, CS2 skins, physical
        // commodities and Xetra-Gold by default; a per-symbol class override ("SYMBOL|class"
        // in the overrides store) moves e.g. a gold ETC to capital income or
        // any other non-crypto position into sec. 23.
        var isPrivateSale = function (d) {
          if (d.category === 'crypto') return true;
          var cls = posOverrides[String(d.symbol || '').toUpperCase() + '|class'];
          if (cls === 'private' || cls === 'capital') return cls === 'private';
          return CLS.defaultTaxClass(d.category, d.symbol, d.symbolName || nameOf[d.symbol]) === 'private';
        };
        // The override is THE taxable amount of the symbol for the year, so it
        // is applied once - FIFO emits one row per lot matched and per sale,
        // and the further rows of an overridden symbol are dropped.
        var overrideApplied = {};
        var capitalDisposals = disposals.filter(function (d) { return !isPrivateSale(d); }).map(function (d) {
          var sym = d.symbol;
          var override = lookupOverride(sym);
          if (override != null) {
            if (overrideApplied[sym]) return null;
            overrideApplied[sym] = true;
            return { symbol: sym, gain: override, vapCredit: 0, overridden: true, pot: potOf(d) };
          }
          return { symbol: sym, gain: d.gain, vapCredit: vapCreditForLot(txs, vapRecords, d), pot: potOf(d) };
        }).filter(Boolean).concat(accruedInterest.map(function (r) {
          return { symbol: r.symbol, gain: r.amount, vapCredit: 0, pot: 'other', accrued: true };
        }));
        // P5-4.1 loss carry-forward: an explicit carryIn wins (the year chain
        // passes it); otherwise the earlier years are run first (loss-carry.js),
        // unless the caller turns it off (lossCarry: false - Anlage KAP and the
        // per-broker allowance stay per year).
        var LC = lossCarryMod();
        var carryIn = { shares: 0, other: 0, private: 0 };
        if (opts.carryIn != null) carryIn = LC ? LC.pots(opts.carryIn) : carryIn;
        else if (opts.lossCarry !== false && LC) carryIn = LC.chain(transactions, opts, build).carryIn;
        var capital = GT.computeGermanTaxDetailed({
          carryIn: { shares: carryIn.shares, other: carryIn.other },
          disposals: capitalDisposals,
          dividends: kapDividends,
          interestIncome: interestIncome,
          vorabpauschalen: vorabpauschalen,
          fundTypes: fundTypes,
          sparerpauschbetrag: opts.sparerpauschbetrag != null ? opts.sparerpauschbetrag
            : (GT.sparerpauschbetragFor ? GT.sparerpauschbetragFor(year, TS && TS.freistellungsauftrag) : undefined),
          kirchensteuerRate: kirchensteuerRate,
          settings: TS
        });
        // Private sales (sec. 23 EStG: crypto, skins, physical commodities) -
        // > 1y exempt; otherwise ONE Freigrenze across all of them applies
        // (1000 EUR from 2024, 600 before): a net gain of LESS than it is
        // tax-free; at or above it the WHOLE amount is taxable
        // (sec. 23 (3) S.5 EStG: "weniger als 1 000 Euro").
        // The personal income-tax rate is unknown here; 25% is the documented
        // flat estimate, consistent with the legacy engine.
        // The 1-year crypto exemption can be turned off in the settings; then
        // long-term crypto gains are taxed alongside the short-term ones
        // (other private-sale assets keep the 1-year rule).
        // The result keeps the historic key `crypto` for its callers.
        var cryptoExemptionOn = TS ? TS.cryptoExemption !== false : true;
        var cryptoShort = 0, cryptoExempt = 0;
        disposals.forEach(function (d) {
          if (!isPrivateSale(d)) return;
          var exemptOn = d.category === 'crypto' ? cryptoExemptionOn : true;
          if (d.longTerm && exemptOn) cryptoExempt += d.gain; else cryptoShort += d.gain;
        });
        var freigrenze = year >= 2024 ? 1000 : 600;
        // Compare in cents: summed float gains of exactly 1,000.00 EUR read
        // 999.9999999999999 and fell under the Freigrenze (FINDINGS L-1).
        cryptoShort = Math.round(cryptoShort * 100) / 100;
        cryptoExempt = Math.round(cryptoExempt * 100) / 100;
        // Freigrenze first, then the carried sec. 23 losses (engine helper).
        var priv = GT.privateSalesWithCarry ? GT.privateSalesWithCarry(cryptoShort, freigrenze, carryIn.private)
          : { taxable: cryptoShort >= freigrenze ? cryptoShort : 0, used: 0, carryOut: carryIn.private };
        var cryptoTaxable = priv.taxable;
        var cryptoRate = TS && TS.abgeltungRate != null ? TS.abgeltungRate : 0.25;
        var cryptoTax = cryptoTaxable * cryptoRate;
        // The inputs of the capital block, for the Anlage KAP / KAP-INV
        // mapping (anlage-kap.js): which items are funds, of which type.
        capital.kapInputs = {
          disposals: capitalDisposals,
          dividends: kapDividends,
          interestIncome: interestIncome, vorabpauschalen: vorabpauschalen, fundTypes: fundTypes,
          fundSymbols: (function () { var m = {}; capitalDisposals.concat(dividends).concat(vorabpauschalen).forEach(function (x) { if (x && isFund(x.symbol)) m[x.symbol] = true; }); return m; })()
        };
        germanDetail = Object.assign({}, capital, {
          crypto: { netShortTermGains: cryptoShort, exemptLongTermGains: cryptoExempt, freigrenze: freigrenze, taxable: cryptoTaxable, estimatedTax: cryptoTax,
            carryIn: carryIn.private, carryUsed: priv.used, method: perWallet ? 'fifo-wallet' : 'fifo' },
          cryptoIncome: cryptoIncome(txs, year, rate, fxAt),
          depotsLabel: depotLabel(depots, portfolioList(opts)),
          carryIn: carryIn,
          carryUsed: { shares: (capital.carryUsed || {}).shares || 0, other: (capital.carryUsed || {}).other || 0, private: priv.used },
          carryOut: { shares: (capital.carryOut || {}).shares || 0, other: (capital.carryOut || {}).other || 0, private: priv.carryOut },
          totalTax: capital.totalTax + cryptoTax
        });
        taxLiability = germanDetail.totalTax;
      } catch (e) { germanDetail = null; }
    }

    return {
      meta: {
        generatedAt: new Date().toISOString(),
        year: year, jurisdiction: jurisdiction, baseCurrency: base,
        method: austrianDetail ? 'moving-average' : 'FIFO',
        separateDepots: austrianDetail ? [] : depots,
        owner: opts.owner || {}
      },
      summary: {
        realizedGains: totalGains,
        realizedLosses: totalLosses,
        netRealized: totalGains + totalLosses,
        dividendIncome: dividendIncome,
        interestIncome: interestIncome,
        withholdingTax: withholdingTax,
        foreignTax: foreignTax,
        accruedInterestNet: accruedInterestNet,
        totalTaxableIncome: totalGains + totalLosses + dividendIncome + interestIncome + accruedInterestNet,
        estimatedTaxLiability: taxLiability,
        jurisdictionDetail: summaryExtra,
        germanDetail: germanDetail,
        austrianDetail: austrianDetail,
        swissDetail: swissDetail,
        cashBookings: cashBookings
      },
      realizedGains: realizedGains,
      realizedLosses: realizedLosses,
      dividends: dividends,
      interest: interest,
      accruedInterest: accruedInterest,
      currencyConversions: currencyConversions,
      transactionSummary: txSummary,
      openPositions: openPositions,
      corporateActions: corporateActions
    };
  }

  // ---- formatting ----------------------------------------------------------
  function I18N() { return (typeof window !== 'undefined' && window.MaerminI18n) || require('./i18n.js'); }
  function money(v, cur) {
    return I18N().num(num(v), 2) + (cur ? ' ' + cur : '');
  }
  // Reports show dates and asset classes in the UI language.
  function d8(iso) { return iso ? I18N().date(iso) : ''; }
  function cls(c) { return I18N().category(c); }

  // P5-4.1: the loss carry-forward rows (PDF + Excel), only when there is any.
  // Losses are shown negative; value(v) formats for the PDF or passes the
  // number through for Excel.
  function carryRows(g, value) {
    var method = (g.depotsLabel ? [[g.depotsLabel, '']] : []).concat(g.crypto && g.crypto.method ? [[methodLabel(g.crypto.method), '']] : [])
      .concat(g.cryptoIncome ? [[cryptoIncomeText(g.cryptoIncome, money(g.cryptoIncome.value, 'EUR')), '']] : []);
    var cin = g.carryIn || {}, cout = g.carryOut || {};
    var pots = ['shares', 'other', 'private'];
    if (pots.every(function (k) { return !(cin[k] > 0) && !(cout[k] > 0); })) return method;
    var LC = lossCarryMod();
    var label = function (k) { return LC ? LC.potLabel(k) : k; };
    return pots.map(function (k) { return [__('trCarryIn', 'Losses brought forward: {pot}', { pot: label(k) }), value(-(cin[k] || 0))]; })
      .concat(pots.map(function (k) { return [__('trCarryOut', 'Carried to next year: {pot}', { pot: label(k) }), value(-(cout[k] || 0))]; }))
      .concat([[__('trCarryKap', 'Anlage KAP stays per year; the tax office applies the carry-forward itself.'), '']]).concat(method);
  }

  // Shared row set for the German fund-taxation section (PDF + Excel).
  function germanDetailRows(g, cur) {
    return [
      [__('trGainsAfterTf', 'Taxable gains after Teilfreistellung'), money(g.gainsTaxable, cur)],
      [__('trLossesAfterTf', 'Deductible losses after Teilfreistellung'), money(g.lossesTaxable, cur)],
      [__('trShareLossTopf', 'Share losses not offset (Aktienverlusttopf)'), money(g.shareLossCarried, cur)],
      [__('trFundDistributions', 'Taxable fund distributions'), money(g.dividendsTaxable, cur)],
      [__('trVapCurrent', 'Vorabpauschale (current year, taxable)'), money(g.vorabpauschaleTaxable, cur)],
      [__('trCreditedVap', 'Credited prior Vorabpauschalen'), money(-g.vapCreditTotal, cur)],
      [__('trTfExemptTotal', 'Teilfreistellung exempt total'), money(g.teilfreistellungExempt, cur)],
      [__('trNetCapitalIncome', 'Net capital income'), money(g.nettedIncome, cur)],
      [__('trSpbUsed', 'Sparerpauschbetrag used'), money(g.sparerpauschbetragUsed, cur)],
      [__('trTaxableCapital', 'Taxable capital income'), money(g.taxableIncome, cur)],
      ['Abgeltungsteuer', money(g.abgeltungsteuer, cur)],
      ['Solidaritätszuschlag', money(g.soli, cur)],
      ['Kirchensteuer', money(g.kirchensteuer, cur)],
      [__('trPrivShort', 'Private sales (sec. 23) net short-term gains (Freigrenze {limit})', { limit: money(g.crypto.freigrenze, cur) }), money(g.crypto.netShortTermGains, cur)],
      [__('trPrivLong', 'Private sales (sec. 23) tax-exempt long-term gains'), money(g.crypto.exemptLongTermGains, cur)],
      [__('trPrivTaxFlat', 'Private sales (sec. 23) estimated tax (flat-rate estimate)'), money(g.crypto.estimatedTax, cur)],
      [__('trTotalTax', 'Total estimated tax'), money(g.totalTax, cur)]
    ].concat(carryRows(g, function (v) { return money(v, cur); }));
  }

  // ---- PDF export ----------------------------------------------------------
  // jsPDF + autotable are loaded lazily on the first export (they used to be
  // render-blocking <script>s in <head> for a feature most sessions never use).
  var JSPDF_CDN = [
    { src: 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/4.2.1/jspdf.umd.min.js',
      integrity: 'sha384-qovJwSBbRDPP5cEjCp8S0UP66wrvnjaa60XMOGzTNanrThcrGfXfnZkvgY8N1KT3' },
    { src: 'https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/5.0.8/jspdf.plugin.autotable.min.js',
      integrity: 'sha384-5jk55M0XWoAw7LyhlXJe19ErOr3doBAPzxw9vahPFbvolqWa2yDk4fhHa2zuYeOa' }
  ];
  function jsPdfReady() { return typeof jspdf !== 'undefined' || typeof jsPDF !== 'undefined'; }
  // P5-4.8: the same pinned, SRI-checked jsPDF for other PDFs (statements).
  // Resolves to the jsPDF constructor.
  function loadJsPdf() {
    var ctor = function () { return (typeof jsPDF !== 'undefined') ? jsPDF : jspdf.jsPDF; };
    if (jsPdfReady()) return Promise.resolve(ctor());
    var U = (typeof window !== 'undefined') && window.MaerminUtils;
    if (!U || !U.loadScripts) return Promise.reject(new Error(__('trPdfMissing', 'PDF library not loaded.')));
    return U.loadScripts(JSPDF_CDN).then(ctor, function () { throw new Error(__('trPdfOffline', 'PDF library could not be loaded (offline?).')); });
  }
  function exportPDF(report) {
    if (!jsPdfReady()) {
      var U = (typeof window !== 'undefined') && window.MaerminUtils;
      if (!U || !U.loadScripts) { alert(__('trPdfMissing', 'PDF library not loaded.')); return Promise.resolve(false); }
      return U.loadScripts(JSPDF_CDN).then(function () { return exportPDF(report); },
        function () { alert(__('trPdfOffline', 'PDF library could not be loaded (offline?).')); return false; });
    }
    var JsPDF = (typeof jsPDF !== 'undefined') ? jsPDF : jspdf.jsPDF;
    var doc = new JsPDF();
    var cur = report.meta.baseCurrency;
    var W = doc.internal.pageSize.getWidth();

    // Cover header
    doc.setFillColor(126, 34, 206); doc.rect(0, 0, W, 38, 'F');
    doc.setTextColor(255, 255, 255); doc.setFontSize(22); doc.setFont('helvetica', 'bold');
    doc.text(__('trTitle', 'Tax Report {y}', { y: report.meta.year }), 14, 22);
    doc.setFontSize(11); doc.setFont('helvetica', 'normal');
    doc.text('MAERMIN Portfolio Tracker · ' + (report.meta.jurisdiction === 'de' ? __('germany', 'Germany') : report.meta.jurisdiction === 'at' ? __('austria', 'Austria') : report.meta.jurisdiction === 'ch' ? __('switzerland', 'Switzerland') : __('usa', 'USA')) + ' · ' + (report.meta.method === 'moving-average' ? __('trMovingAverage', 'moving average') : 'FIFO'), 14, 31);

    var owner = report.meta.owner || {};
    doc.setTextColor(30, 41, 59); doc.setFontSize(10);
    var oy = 48;
    if (owner.name) { doc.text(__('trTaxpayerLine', 'Taxpayer: {v}', { v: owner.name }), 14, oy); oy += 6; }
    if (owner.taxId) { doc.text(__('trTaxIdLine', 'Tax ID: {v}', { v: owner.taxId }), 14, oy); oy += 6; }
    doc.text(__('trGenerated', 'Generated: {v}', { v: I18N().date(report.meta.generatedAt, 'dateTime') }), 14, oy); oy += 8;

    var s = report.summary;
    function table(title, head, body, startY) {
      doc.setFontSize(13); doc.setFont('helvetica', 'bold'); doc.setTextColor(30, 41, 59);
      doc.text(title, 14, startY);
      doc.autoTable({ head: [head], body: body, startY: startY + 3, styles: { fontSize: 8 }, headStyles: { fillColor: [126, 34, 206] }, margin: { left: 14, right: 14 } });
      return doc.lastAutoTable.finalY + 8;
    }

    var y = oy + 2;
    // 1. Summary
    y = table(__('trSec1', '1. Tax-Year Summary'), ['Item', __('amount', 'Amount')], [
      [__('realizedGains', 'Realised gains'), money(s.realizedGains, cur)],
      [__('trRealizedLosses', 'Realised losses'), money(s.realizedLosses, cur)],
      [__('trNetRealized', 'Net realised'), money(s.netRealized, cur)],
      [__('trDividendIncome', 'Dividend Income'), money(s.dividendIncome, cur)],
      [__('trInterestIncome', 'Interest Income'), money(s.interestIncome, cur)],
      [__('trAccruedNet', 'Accrued interest of bonds (net)'), money(s.accruedInterestNet || 0, cur)],
      [__('trWhtPaid', 'Withholding Tax Paid'), money(s.withholdingTax, cur)],
      [__('trForeignPaid', 'Foreign Tax Paid'), money(s.foreignTax, cur)],
      [__('trTotalTaxable', 'Total Taxable Income'), money(s.totalTaxableIncome, cur)],
      [__('trEstLiability', 'Estimated Tax Liability'), money(s.estimatedTaxLiability, cur)]
    ], y);

    // German fund taxation detail (when computed for jurisdiction 'de').
    if (s.germanDetail) {
      y = table(__('trSec1a', '1a. German Fund Taxation (Vorabpauschale + Teilfreistellung)'), ['Item', __('amount', 'Amount')],
        germanDetailRows(s.germanDetail, cur), y);
      doc.setFontSize(8); doc.setTextColor(120, 120, 120);
      doc.text(__('trHelperNote', 'Helper computation under InvStG/EStG rules (simplified loss netting; private sales at flat-rate estimate). Not tax advice.'), 14, y - 4);
    }

    // Austrian computation (jurisdiction 'at', P5-4.9).
    if (s.austrianDetail && window.MaerminATTax) {
      y = table(__('trSecAt', '1a. Austria: tax on capital income'), ['Item', __('amount', 'Amount')],
        window.MaerminATTax.reportRows(s.austrianDetail, function (v) { return money(v, cur); }), y);
    }

    // Swiss Wertschriftenverzeichnis (jurisdiction 'ch', P5-4.10), in CHF.
    if (s.swissDetail && window.MaerminCHTax) {
      y = table(__('trSecCh', '1a. Switzerland: Wertschriftenverzeichnis (CHF)'), [__('trItem', 'Item'), __('amount', 'Amount')],
        window.MaerminCHTax.reportRows(s.swissDetail, function (v) { return money(v, 'CHF'); }), y);
    }

    function lots(rows) {
      return rows.map(function (d) { return [d.symbol, cls(d.category), I18N().num(d.quantity, 4), d.acquisitionDate ? d8(d.acquisitionDate) : '–', d8(d.disposalDate), (d.holdingPeriodDays == null ? '–' : __('trHeldDays', '{n} d', { n: d.holdingPeriodDays })) + (d.longTerm ? ' ' + __('trLongTermShort', '(LT)') : ''), money(d.proceeds, ''), money(d.costBasis, ''), money(d.gain, '')]; });
    }
    var lotHead = [__('symbol', 'Symbol'), __('trClass', 'Class'), __('colQty', 'Qty'), __('trAcquired', 'Acquired'), __('trDisposed', 'Disposed'), __('trHeld', 'Held'), __('trProceeds', 'Proceeds'), __('trCost', 'Cost'), __('trGainLoss', 'Gain/Loss')];

    if (report.realizedGains.length) { doc.addPage(); y = table(__('trSec2', '2. Realised capital gains'), lotHead, lots(report.realizedGains), 20); }
    if (report.realizedLosses.length) { y = table(__('trSec3', '3. Realised capital losses'), lotHead, lots(report.realizedLosses), y); }
    if (report.dividends.length) { doc.addPage(); y = table(__('trSec4', '4. Dividend Income'), [__('symbol', 'Symbol'), __('date', 'Date'), __('trGross', 'Gross'), __('trWithholding', 'Withholding'), __('trCur', 'Cur')], report.dividends.map(function (d) { return [d.symbol, d8(d.date), money(d.gross, ''), money(d.withholding, ''), d.currency]; }), 20); }
    if ((report.accruedInterest || []).length) { y = table(__('trSecAccrued', 'Accrued interest of bonds (paid negative, received positive)'), [__('symbol', 'Symbol'), __('date', 'Date'), __('amount', 'Amount')], report.accruedInterest.map(function (i) { return [i.symbol, d8(i.date), money(i.amount, '')]; }), y); }
    if (report.interest.length) { y = table(__('trSec5', '5. Interest Income'), [__('trSource', 'Source'), __('date', 'Date'), __('amount', 'Amount')], report.interest.map(function (i) { return [i.source, d8(i.date), money(i.amount, '')]; }), y); }
    if (report.currencyConversions.length) { doc.addPage(); y = table(__('trSec8', '8. Currency Conversion Details'), [__('date', 'Date'), __('symbol', 'Symbol'), __('trCur', 'Cur'), __('trOriginal', 'Original'), __('rate', 'Rate'), __('trBase', 'Base')], report.currencyConversions.map(function (c) { return [d8(c.date), c.symbol, c.currency, I18N().num(c.originalAmount, 2), (c.rate >= 0.1 ? I18N().num(c.rate, 4) : I18N().num(Number(c.rate.toPrecision(4)), { min: 0, max: 10 })), money(c.baseAmount, '')]; }), 20); }
    var txRows = Object.keys(report.transactionSummary).map(function (k) { return [(typeof window !== 'undefined' && window.MaerminUtils) ? window.MaerminUtils.txTypeInfo(k).label : k, String(report.transactionSummary[k])]; });
    if (txRows.length) { y = table(__('trSec9', '9. Transaction Summary'), [__('type', 'Type'), __('trCount', 'Count')], txRows, y); }
    if (report.openPositions.length) { doc.addPage(); y = table(__('trSec10', '10. Open Positions Overview'), [__('symbol', 'Symbol'), __('trClass', 'Class'), __('colQty', 'Qty'), __('trCost', 'Cost'), __('colValue', 'Value'), __('healthUnrealized', 'Unrealised')], report.openPositions.map(function (p) { return [p.symbol, cls(p.category), I18N().num(p.quantity, 4), money(p.costBasis, ''), money(p.marketValue, ''), money(p.unrealized, '')]; }), 20); }
    if (report.corporateActions.length) { y = table(__('trSec11', '11. Tax-Relevant Corporate Actions'), [__('date', 'Date'), __('symbol', 'Symbol'), __('type', 'Type'), __('trDetail', 'Detail')], report.corporateActions.map(function (a) { return [d8(a.date), a.symbol, a.type, a.detail]; }), y); }

    // Page numbers + footer on every page
    var pages = doc.internal.getNumberOfPages();
    for (var i = 1; i <= pages; i++) {
      doc.setPage(i);
      doc.setFontSize(8); doc.setTextColor(120, 120, 120);
      doc.text(__('trPageOf', 'Page {i} of {n}', { i: i, n: pages }), W - 14, doc.internal.pageSize.getHeight() - 8, { align: 'right' });
      doc.text(__('trFooter', 'For informational purposes only — consult a tax advisor.'), 14, doc.internal.pageSize.getHeight() - 8);
    }
    doc.save('maermin-tax-report-' + report.meta.year + '.pdf');
  }

  // ---- Excel export (SpreadsheetML 2003; real multi-sheet workbook) ----------
  // Was a single HTML table; now a proper workbook with one sheet per section,
  // a styled header row, real Number cells with a currency format, and column
  // widths. SpreadsheetML opens natively in Excel/LibreOffice as .xls.
  function xmlEsc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  // A cell: numbers become Number cells (with the currency style when money),
  // everything else a String cell.
  function xlCell(value, opts) {
    opts = opts || {};
    // Strict numeric check: a STRING in a money/number column (e.g. a metadata
    // value like "Germany") must stay a String cell, not coerce to 0.
    var isRealNumber = (typeof value === 'number' && isFinite(value));
    if (opts.type === 'Number' && isRealNumber) {
      var nstyle = opts.style ? ' ss:StyleID="' + opts.style + '"' : '';
      return '<Cell' + nstyle + '><Data ss:Type="Number">' + value + '</Data></Cell>';
    }
    // A money column that received a non-number: drop the currency style too.
    var style = (opts.style && opts.style !== 'cur') ? ' ss:StyleID="' + opts.style + '"' : '';
    return '<Cell' + style + '><Data ss:Type="String">' + xmlEsc(value) + '</Data></Cell>';
  }
  // sheet = { name, columns:[width], headers:[...], rows:[[...]], money:[colIdx bools] }
  function xlSheet(sheet) {
    var cols = (sheet.columns || []).map(function (w) { return '<Column ss:Width="' + w + '"/>'; }).join('');
    var header = '<Row>' + (sheet.headers || []).map(function (h) { return xlCell(h, { style: 'hdr' }); }).join('') + '</Row>';
    var body = (sheet.rows || []).map(function (r) {
      return '<Row>' + r.map(function (c, i) {
        var isMoney = sheet.money && sheet.money[i];
        var isNum = isMoney || (sheet.number && sheet.number[i]);
        return xlCell(c, { type: isNum ? 'Number' : 'String', style: isMoney ? 'cur' : null });
      }).join('') + '</Row>';
    }).join('');
    return '<Worksheet ss:Name="' + xmlEsc(sheet.name.slice(0, 31)) + '"><Table>' + cols + header + body + '</Table>' +
      '<WorksheetOptions xmlns="urn:schemas-microsoft-com:office:excel"><FreezePanes/><SplitHorizontal>1</SplitHorizontal><TopRowBottomPane>1</TopRowBottomPane></WorksheetOptions></Worksheet>';
  }

  // Build the full workbook XML (pure; dual-exported + tested).
  function buildExcelWorkbook(report) {
    var cur = report.meta.baseCurrency;
    var s = report.summary;
    var owner = report.meta.owner || {};
    var sheets = [];

    var summaryRows = [
      [__('trTaxYear', 'Tax year'), report.meta.year], [__('jurisdiction', 'Jurisdiction'), (report.meta.jurisdiction === 'de' ? __('germany', 'Germany') : report.meta.jurisdiction === 'at' ? __('austria', 'Austria') : report.meta.jurisdiction === 'ch' ? __('switzerland', 'Switzerland') : __('usa', 'USA'))],
      [__('trMethod', 'Method'), report.meta.method || 'FIFO'], [__('trBaseCurrency', 'Base currency'), cur]
    ];
    if (owner.name) summaryRows.push([__('trTaxpayer', 'Taxpayer'), owner.name]);
    if (owner.taxId) summaryRows.push([__('trTaxId', 'Tax ID'), owner.taxId]);
    summaryRows.push(['', '']);
    var sm = [
      [__('realizedGains', 'Realised gains'), num(s.realizedGains)], [__('trRealizedLosses', 'Realised losses'), num(s.realizedLosses)],
      [__('trNetRealized', 'Net realised'), num(s.netRealized)], [__('trDividendIncome', 'Dividend Income'), num(s.dividendIncome)],
      [__('trInterestIncome', 'Interest Income'), num(s.interestIncome)], [__('trAccruedNet', 'Accrued interest of bonds (net)'), num(s.accruedInterestNet || 0)], [__('trWht', 'Withholding Tax'), num(s.withholdingTax)],
      [__('trForeign', 'Foreign Tax'), num(s.foreignTax)], [__('trTotalTaxable', 'Total Taxable Income'), num(s.totalTaxableIncome)],
      [__('trEstLiability', 'Estimated Tax Liability'), num(s.estimatedTaxLiability)]
    ];
    sheets.push({ name: __('trSheetSummary', 'Summary'), columns: [200, 120], headers: [__('trItem', 'Item'), __('trAmountCur', 'Amount ({cur})', { cur: cur })],
      rows: summaryRows.concat(sm), money: [false, true] });

    if (s.austrianDetail) {
      var ATx = (typeof window !== 'undefined' && window.MaerminATTax) || require('./at-tax.js');
      sheets.push({ name: __('trSheetAustria', 'Austrian Tax'), columns: [320, 120], headers: [__('trItem', 'Item'), __('trAmountCur', 'Amount ({cur})', { cur: cur })],
        money: [false, true], rows: ATx.reportRows(s.austrianDetail, function (v) { return num(v); }) });
    }
    if (s.swissDetail) {
      var CHx = (typeof window !== 'undefined' && window.MaerminCHTax) || require('./ch-tax.js');
      sheets.push({ name: __('trSheetSwiss', 'Swiss Statement'), columns: [320, 120], headers: [__('trItem', 'Item'), __('trAmountCur', 'Amount ({cur})', { cur: 'CHF' })],
        money: [false, true], rows: CHx.reportRows(s.swissDetail, function (v) { return num(v); }) });
    }
    if (s.germanDetail) {
      var g = s.germanDetail;
      sheets.push({ name: __('trSheetGerman', 'German Tax'), columns: [320, 120], headers: [__('trItem', 'Item'), __('trAmountCur', 'Amount ({cur})', { cur: cur })],
        money: [false, true], rows: [
          [__('trGainsAfterTf', 'Taxable gains after Teilfreistellung'), num(g.gainsTaxable)],
          [__('trLossesAfterTf', 'Deductible losses after Teilfreistellung'), num(g.lossesTaxable)],
          [__('trShareLossTopf', 'Share losses not offset (Aktienverlusttopf)'), num(g.shareLossCarried)],
          [__('trFundDistributions', 'Taxable fund distributions'), num(g.dividendsTaxable)],
          [__('trVapCurrent', 'Vorabpauschale (current year, taxable)'), num(g.vorabpauschaleTaxable)],
          [__('trCreditedVap', 'Credited prior Vorabpauschalen'), -num(g.vapCreditTotal)],
          [__('trTfExemptTotal', 'Teilfreistellung exempt total'), num(g.teilfreistellungExempt)],
          [__('trNetCapitalIncome', 'Net capital income'), num(g.nettedIncome)],
          [__('trSpbUsed', 'Sparerpauschbetrag used'), num(g.sparerpauschbetragUsed)],
          [__('trTaxableCapital', 'Taxable capital income'), num(g.taxableIncome)],
          ['Abgeltungsteuer', num(g.abgeltungsteuer)],
          ['Solidaritätszuschlag', num(g.soli)],
          ['Kirchensteuer', num(g.kirchensteuer)],
          [__('trPrivShort', 'Private sales (sec. 23) net short-term gains (Freigrenze {limit})', { limit: money(g.crypto.freigrenze, cur) }), num(g.crypto.netShortTermGains)],
          [__('trPrivLong', 'Private sales (sec. 23) tax-exempt long-term gains'), num(g.crypto.exemptLongTermGains)],
          [__('trPrivTax', 'Private sales (sec. 23) estimated tax'), num(g.crypto.estimatedTax)],
          [__('trTotalTax', 'Total estimated tax'), num(g.totalTax)]
        ].concat(carryRows(g, function (v) { return v; })) });
    }

    var lotHead = [__('symbol', 'Symbol'), __('trClass', 'Class'), __('colQty', 'Qty'), __('trAcquired', 'Acquired'), __('trDisposed', 'Disposed'), __('trHolding', 'Holding (days)'), __('trLongTerm', 'Long-term'), __('trProceeds', 'Proceeds'), __('trCostBasis', 'Cost Basis'), __('trGainLoss', 'Gain/Loss')];
    var lotCols = [110, 90, 80, 95, 95, 95, 80, 100, 100, 100];
    var lotMoney = [false, false, false, false, false, false, false, true, true, true];
    function lotRows(rows) { return rows.map(function (d) { return [d.symbol, cls(d.category), d.quantity, d.acquisitionDate, d.disposalDate, d.holdingPeriodDays, d.longTerm ? __('yes', 'Yes') : __('no', 'No'), d.proceeds, d.costBasis, d.gain]; }); }
    if (report.realizedGains.length) sheets.push({ name: __('realizedGains', 'Realised gains'), columns: lotCols, headers: lotHead, rows: lotRows(report.realizedGains), money: lotMoney, number: [false, false, true, false, false, true, false, true, true, true] });
    if (report.realizedLosses.length) sheets.push({ name: __('trRealizedLosses', 'Realised losses'), columns: lotCols, headers: lotHead, rows: lotRows(report.realizedLosses), money: lotMoney, number: [false, false, true, false, false, true, false, true, true, true] });
    if (report.dividends.length) sheets.push({ name: __('trSheetDividends', 'Dividends'), columns: [110, 95, 100, 100, 80], headers: [__('symbol', 'Symbol'), __('date', 'Date'), __('trGross', 'Gross'), __('trWithholding', 'Withholding'), __('currency', 'Currency')], rows: report.dividends.map(function (d) { return [d.symbol, d.date, num(d.gross), num(d.withholding), d.currency]; }), money: [false, false, true, true, false] });
    if ((report.accruedInterest || []).length) sheets.push({ name: __('trSheetAccrued', 'Accrued interest'), columns: [120, 95, 100], headers: [__('symbol', 'Symbol'), __('date', 'Date'), __('amount', 'Amount')], rows: report.accruedInterest.map(function (i) { return [i.symbol, i.date, num(i.amount)]; }), money: [false, false, true] });
    if (report.interest.length) sheets.push({ name: __('trSheetInterest', 'Interest'), columns: [200, 95, 100], headers: [__('trSource', 'Source'), __('date', 'Date'), __('amount', 'Amount')], rows: report.interest.map(function (i) { return [i.source, i.date, num(i.amount)]; }), money: [false, false, true] });
    if (report.currencyConversions.length) sheets.push({ name: __('trSheetFx', 'FX Conversions'), columns: [95, 110, 80, 100, 90, 100], headers: [__('date', 'Date'), __('symbol', 'Symbol'), __('currency', 'Currency'), __('trOriginal', 'Original'), __('rate', 'Rate'), __('trBaseCur', 'Base ({cur})', { cur: cur })], rows: report.currencyConversions.map(function (c) { return [c.date, c.symbol, c.currency, num(c.originalAmount), num(c.rate), num(c.baseAmount)]; }), money: [false, false, false, true, false, true], number: [false, false, false, true, true, true] });
    if (report.openPositions.length) sheets.push({ name: __('trSheetOpen', 'Open Positions'), columns: [110, 90, 80, 100, 100, 100], headers: [__('symbol', 'Symbol'), __('trClass', 'Class'), __('colQty', 'Qty'), __('trCostBasis', 'Cost Basis'), __('trMarketValue', 'Market Value'), __('healthUnrealized', 'Unrealised')], rows: report.openPositions.map(function (p) { return [p.symbol, cls(p.category), p.quantity, p.costBasis, p.marketValue, p.unrealized]; }), money: [false, false, false, true, true, true], number: [false, false, true, true, true, true] });

    var styles = '<Styles>' +
      '<Style ss:ID="Default"><Alignment ss:Vertical="Center"/></Style>' +
      '<Style ss:ID="hdr"><Font ss:Bold="1" ss:Color="#FFFFFF"/><Interior ss:Color="#7E22CE" ss:Pattern="Solid"/><Alignment ss:Horizontal="Center"/></Style>' +
      '<Style ss:ID="cur"><NumberFormat ss:Format="#,##0.00"/></Style>' +
      '</Styles>';
    return '<?xml version="1.0"?>\n<?mso-application progid="Excel.Sheet"?>\n' +
      '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">' +
      styles + sheets.map(xlSheet).join('') + '</Workbook>';
  }

  function exportExcel(report) {
    var xml = buildExcelWorkbook(report);
    var blob = new Blob([xml], { type: 'application/vnd.ms-excel' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'maermin-tax-report-' + report.meta.year + '.xls';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  var api = { build: build, kpis: kpis, usEstimate: usEstimate, vapCreditForLot: vapCreditForLot, cryptoIncomeText: cryptoIncomeText, fifo: fifo, cryptoPerWallet: cryptoPerWallet, separateDepots: separateDepots, depotLabel: depotLabel, methodLabel: methodLabel, oneYearAnniversary: oneYearAnniversary, heldOverOneYear: heldOverOneYear, exportPDF: exportPDF, loadJsPdf: loadJsPdf, exportExcel: exportExcel, buildExcelWorkbook: buildExcelWorkbook };
  if (typeof window !== 'undefined') window.MaerminTaxReport = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
