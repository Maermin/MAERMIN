// ============================================================================
// MAERMIN — Overview  (window.MaerminOverviewView)
// ----------------------------------------------------------------------------
// The first page: value, today's change, what happened, holdings, returns and
// the sections the user can switch and order (MaerminDashboard). Moved out of
// renderer.js as it was (C-02). A plain function, not a component: it runs in
// every render of the app and calls no hooks, so the app keeps the state and
// hands in everything it shows and every action it may trigger.
//
//   render(ctx) -> React element     ctx: the names in the first statement
//   ctx.memoBy(key, deps, fn)        the app's cache for the expensive parts
// Browser-only; checked by the app tests (test/e2e/app.e2e.mjs).
// ============================================================================
(function () {
  'use strict';
  const React = window.React;
// Translation lookup (i18n.js): __('key', 'English fallback', { slot: value }).
function __(k, f, v) { return window.MaerminI18n.t(k, f, v); }

  function render(ctx) {
    const {
      demoMode, portfolios, activePortfolioId, transactions, workerStatus, workerVersion, fetchedPrices, priceHistory, loading, lastRefresh,
      storedFx, exchangeRate, memoBy, fxAt, corpActionsRev, setCorpActionsRev, allPortfoliosPortfolio, setBondsRev, prices, clearingByPf, cashOf,
      portfolio, activeClearing, setActiveView, language, overviewMode, marketWorker, marketApiKeys, closeSeriesEUR, pathInputs, buildValuePath,
      valuePath, setShowApiSettings, recoveryBusy, recoveryNudgeDismissed, setFirstStepsRev, taxJurisdiction, setPositionDetail, positionDetail,
      setResearchSymbol, openCharts, posTab, setPosTab, privacyMode, lastVisitDay, sinceVisitClosed, setSinceVisitClosed, whatsNew, setWhatsNew, t,
      currentTheme, formatPrice, getCurrencySymbol, allPortfoliosStats, moneyInEUR, pushCtx, fetchPrices, enterDemo, openOnboarding,
      createRecoveryKit, dismissRecoveryNudge, downloadVaultBackup, openTransactionModal, renderMisfiledSkins, renderCryptoPairs,
      renderDividendDuplicates, renderDividendUnits
    } = ctx;
    // Compute per-portfolio stats for single-portfolio mode
    const selectedPortfolio  = portfolios.find(p => p.id === overviewMode) || portfolios[0];
    const isAllMode          = overviewMode === 'all';

    // v10.x: Overview section visibility (MaerminDashboard / "Customize Overview").
    // Read once per render; an unknown/absent id defaults to visible so a section
    // is never hidden by accident.
    const dashVisSet = window.MaerminDashboard ? window.MaerminDashboard.visibleSet() : null;
    const dashVis = (id) => !dashVisSet || dashVisSet[id] !== false;

    // Nudge pre-existing vaults (created before recovery codes shipped) to add one.
    const _vaultStatus = (window.MaerminAuth && window.MaerminAuth.getStatus) ? window.MaerminAuth.getStatus() : {};
    const showRecoveryNudge = !demoMode && _vaultStatus.hasVault && !_vaultStatus.hasRecovery && !recoveryNudgeDismissed;

    const singleStats = (() => {
      if (isAllMode) return null;
      // Delegate to the shared SSOT so single-portfolio mode uses the SAME
      // FIFO cost basis as "All" mode (was a separate average-cost reducer that
      // diverged from buildPositions after partial sells).
      const filtered = transactions.filter(tx => (tx.portfolioId || 'default') === overviewMode);
      const pf = window.MaerminMetrics.buildPositions(filtered, { exchangeRate, fxAt });
      return window.MaerminMetrics.computeStats(pf, prices);
    })();

    const stats  = isAllMode ? allPortfoliosStats : singleStats || allPortfoliosStats;
    const ovCash = cashOf(isAllMode ? 'all' : overviewMode); // P5-1.4: null without a clearing account
    const pctStr = window.MaerminI18n.pct(stats.totalProfitPercent, 2, true);

    // Label names depend on mode
    // VIS-006: value minus the open cost basis - the unrealised part only
    // (Returns → "Total return" also counts sales and dividends).
    const labelReturn = __('ovUnrealisedGain', 'Unrealised gain');

    // R3.1: an answer tile is the shared Stat on a card (a link for the
    // keyboard when it leads somewhere); the figure keeps its currency on one line.
    const UIC = window.MaerminComponents;
    const cxs = (...parts) => parts.filter(Boolean).join(" ");
    const toneName = (color) => color === currentTheme.success ? 'gain' : color === currentTheme.danger ? 'loss' : color === currentTheme.warning ? 'warning' : null;
    const statCard = (label, value, sub, color, onClick) =>
      React.createElement(UIC.Card, { variant: 'answer', className: 'ui-ov-tile' },
        React.createElement(UIC.Stat, { label, value: React.createElement('span', { className: 'mx-kpi-value' }, value), sub, tone: toneName(color), onClick }));

    // Transactions and portfolio for chart — filtered by mode
    const overviewTransactions = isAllMode
      ? transactions
      : memoBy('ovTx', [transactions, overviewMode], () => transactions.filter(tx => (tx.portfolioId || 'default') === overviewMode));

    // Single-portfolio mode delegates to the shared SSOT (FIFO cost basis) too,
    // so the Overview chart/allocation match "All" mode and the stat cards.
    const overviewPortfolio = isAllMode
      ? allPortfoliosPortfolio
      : memoBy('ovPf', [overviewTransactions, exchangeRate, fxAt, corpActionsRev], () => window.MaerminMetrics.buildPositions(overviewTransactions, { exchangeRate, fxAt }));

    // Worker status → the header's green/red dot + a plain-language explanation
    // (never a silent failure when prices can't be fetched).
    const wsState = demoMode || !workerStatus ? 'idle'
      : workerStatus.ok ? 'ok'
      : workerStatus.reachable ? 'warn' : 'bad';
    const wsLabel = demoMode ? __('wsDemo', 'Demo')
      : !workerStatus ? __('wsChecking', 'Worker…')
      : workerStatus.ok ? __('wsLive', 'Live')
      : workerStatus.error === 'no-worker-url' ? __('wsNoWorker', 'No worker') : (t.noData || 'No data');
    const wsTitle = demoMode ? __('wsDemoTitle', 'Demo mode — sample prices, no worker needed')
      : !workerStatus ? __('wsCheckingTitle', 'Checking worker reachability…')
      : workerStatus.ok ? __('wsLiveTitle', 'Price worker online — live quotes')
      : workerStatus.error === 'no-worker-url' ? __('wsNoUrlTitle', 'No worker URL set. Stock/CS2 prices need a Cloudflare Worker — click to set it up in API settings.')
      : workerStatus.reachable ? __('wsErrorTitle', 'Worker reachable but returned an error ({err}). Click to review API settings.', { err: workerStatus.error })
      : __('wsDownTitle', 'Worker not reachable — stock/CS2 prices unavailable. Click to check your worker URL.');

    // FX transparency — the converted-value rate, its source and age, on hover.
    const _fxMeta = window.MaerminDataQuality ? (window.MaerminDataQuality.readMeta()['__fx__'] || {}) : {};
    const fxInfo = window.MaerminDataQuality
      ? window.MaerminDataQuality.fx(exchangeRate, { pair: 'USD→EUR', ...(storedFx && storedFx.date && !demoMode
        ? { fetchedAt: Date.parse(storedFx.date + 'T12:00:00'), source: __('fxStored', 'last stored daily rate') }
        : { fetchedAt: _fxMeta.at, source: _fxMeta.source || 'open.er-api.com' }) })
      : null;

    // Data-health summary across ALL holdings → the top-bar "N prices stale" chip.
    const dqHealth = (function () {
      const Q = window.MaerminDataQuality;
      if (!Q || demoMode) return null;
      const meta = Q.readMeta();
      const items = [];
      ['crypto', 'stocks', 'skins', 'commodities'].forEach((cls) => {
        (allPortfoliosPortfolio[cls] || []).forEach((p) => {
          const sym = p.symbol;
          const e = meta[sym] || meta[String(sym).toUpperCase()] || meta[String(sym).toLowerCase()] || {};
          // A cost-basis fallback is not a price: count it as missing.
          const px = window.MaerminMarket.isCostFallback(sym) ? null
            : (prices[sym] != null ? prices[sym] : (prices[String(sym).toUpperCase()] != null ? prices[String(sym).toUpperCase()] : (prices[String(sym).toLowerCase()] != null ? prices[String(sym).toLowerCase()] : p.currentPrice)));
          items.push({ category: cls, price: px, fetchedAt: e.at });
        });
      });
      return Q.summarize(items);
    })();

    // P5-1.5: return figures of this view (one module with Analysis → Returns).
    // TWR: the active portfolio's path when the view is that portfolio, else a
    // path for the view; it includes cash only when every portfolio in the view
    // keeps a clearing account (P5-1.4).
    const ovClearing = () => overviewMode === activePortfolioId ? activeClearing
      : memoBy('ovClearing', [clearingByPf, overviewMode, portfolios], () => window.MaerminLedger.viewClearing(clearingByPf, isAllMode ? (portfolios || []).map(p => p.id) : [overviewMode]));
    const ovFigures = () => memoBy('ovFigures', [overviewTransactions, stats.totalValue, clearingByPf, closeSeriesEUR, fetchedPrices, exchangeRate, fxAt, corpActionsRev, overviewMode, activePortfolioId, valuePath], () => {
      const RF = window.MaerminReturnFigures;
      if (!RF) return null;
      const vc = ovClearing();
      const path = overviewMode === activePortfolioId ? valuePath : buildValuePath(overviewTransactions, vc.merged);
      return RF.compute(overviewTransactions, { securitiesValueEUR: stats.totalValue, exchangeRate, fxAt, today: window.MaerminUtils.todayISO(),
        valuePath: path, clearings: vc.clearings });
    });

    // R3.1: the open positions of this view (category colours from the chart
    // tokens), shared by the holdings map and the allocation section.
    const ovListData = () => {
      const CLASS = {
        crypto:      { label: t.crypto || 'Crypto',        color: 'var(--chart-1)' },
        stocks:      { label: __('catStocksEtfs', 'Stocks & ETFs'), color: 'var(--chart-2)' },
        commodities: { label: __('catCommodities', 'Commodities'),   color: 'var(--chart-3)' },
        skins:       { label: t.cs2Skins || 'CS2 Skins',     color: 'var(--chart-4)' },
      };
      // v10.x: include user-defined custom categories (custom-categories.js) so
      // they show in the Overview donut + legend. catMeta resolves label/colour.
      const customCatIds = window.MaerminCategories ? window.MaerminCategories.ids() : [];
      const catList = ['crypto', 'stocks', 'commodities', 'skins', 'bonds'].concat(customCatIds); // P5-3.9: bonds
      const catMeta = (cat) => CLASS[cat] || (window.MaerminCategories
        ? { label: window.MaerminCategories.label(cat), color: window.MaerminCategories.color(cat) }
        : { label: cat, color: 'var(--text-dim)' });
      // Theme tokens, not fixed dark-theme colours: on the light theme the
      // fixed green read 1.9:1 and the grey 3:1 (Phase 3 contrast pass).
      const green = currentTheme.success, red = currentTheme.danger, gray = currentTheme.textSecondary;
      const glyph = s => (s || '').replace(/\.[A-Za-z]{1,3}$/, '').replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase(); // the tile: ALV.DE -> ALV
      // Letters on a category tile: the pastel category colours read only on dark (2.2:1 on light)
      const tileInk = c => currentTheme.mode === 'light' ? currentTheme.text : c;
      const money = v => `${formatPrice(v)} ${getCurrencySymbol()}`;
      const fmtPct = n => window.MaerminI18n.pct(n, 2, true);
      const pxv = p => {
        const sym = (p.symbol || p.name || '');
        return prices[sym] ?? prices[sym.toLowerCase()] ?? prices[sym.toUpperCase()] ?? p.currentPrice ?? 0;
      };
      const list = [];
      catList.forEach(cat =>
        (overviewPortfolio[cat] || []).forEach(p => {
          const price = pxv(p), amount = p.amount || 0, value = amount * price;
          const cost = p.totalCostEUR != null ? p.totalCostEUR : (p.purchasePrice || 0) * amount;
          const pnl = value - cost, pnlPct = cost > 0 ? pnl / cost * 100 : 0;
          list.push({ cat, sym: (p.symbol || p.name || ''), name: p.symbolName || p.name || (p.symbol || ''), amount, price, value, cost, pnl, pnlPct, color: catMeta(cat).color });
        })
      );
      const totalVal = list.reduce((s, p) => s + p.value, 0) || stats.totalValue || 0;
      return { CLASS, catList, catMeta, green, red, gray, glyph, tileInk, money, fmtPct, pxv, list, totalVal };
    };

    // F-01: why the value changed, from the same daily closes as the value path.
    // It belongs to the value chart: shown and hidden with it, right below it
    // (below the pair when "What it is made of" stands next to the chart).
    const whatHappened = () => {
      const VA = window.MaerminValueAttribution;
      if (!VA || !overviewTransactions.length || !Object.keys(closeSeriesEUR).length) return null;
      const find = (h) => ovListData().list.find((p) => p.cat === h.category && String(p.sym).toUpperCase() === String(h.symbol).toUpperCase());
      const nameOf = (h) => { const p = find(h), tx = p ? null : overviewTransactions.find((x) => x.symbolName && String(x.symbol || '').toUpperCase() === String(h.symbol).toUpperCase()); return (p && p.name) || (tx && tx.symbolName) || h.symbol; };
      return React.createElement(VA.WhatHappened, {
        transactions: overviewTransactions, series: closeSeriesEUR, live: pathInputs.live, splits: pathInputs.splits, events: pathInputs.events,
        clearings: ovClearing().clearings, exchangeRate, fxAt, privacy: privacyMode, nameOf,
        onPick: (h) => { const p = find(h); setPositionDetail({ sym: h.symbol, name: nameOf(h), cat: h.category, amount: p ? p.amount : 0, avgPrice: p && p.amount > 0 ? p.cost / p.amount : 0 }); },
        onMore: overviewMode === activePortfolioId ? () => setActiveView('returns') : null
      });
    };

    // P4-7: the Overview sections as thunks, rendered in the saved order.
    const ovSections = {
      // Audit 2026-10-24 feature 4: what a new vault still needs (first-steps.js).
      firstSteps: () => {
        const FS = window.MaerminFirstSteps;
        if (!FS || demoMode) return null;
        const state = FS.read(null, transactions.length, marketWorker);
        if (!FS.shouldShow(state)) return null;
        return React.createElement(FS.Card, {
          state,
          onAction: (id) => {
            if (id === 'prices') setShowApiSettings(true);
            else if (id === 'backup') downloadVaultBackup();
            else if (id === 'tax') setActiveView('tax');
          },
          onHide: () => {
            const D = window.MaerminDashboard;
            if (D) D.save(D.toggle(D.load(), FS.WIDGET_ID));
            setFirstStepsRev(n => n + 1);
          }
        });
      },
      valueChart: () => (
      window.MaerminFeatures6 && stats.totalPositions > 0 &&
        React.createElement(window.MaerminFeatures6.PortfolioHistoryChart, {
          portfolio:          overviewPortfolio,
          prices,
          transactions:       overviewTransactions,
          apiKeys: marketApiKeys,
          exchangeRate,
          fxAt,
          currentValue:       stats.totalValue,
          totalInvested:      stats.totalInvested,
          totalProfit:        stats.totalProfit,
          totalProfitPercent: stats.totalProfitPercent,
          // demo: drawn from the sample daily closes instead of fetched
          pathPoints:         demoMode && valuePath ? valuePath.points : null,
          theme: currentTheme, formatPrice, getCurrencySymbol
        })
      ),
      statCards: () => (
      (() => {
        const M = window.MaerminMetrics;
        const divOv = M ? memoBy('ovDiv', [overviewPortfolio, prices, exchangeRate], () => M.computeExpectedAnnualDividends(overviewPortfolio, prices, { exchangeRate })) : null;
        const healthOv = M ? memoBy('ovHealth', [overviewPortfolio, prices, t, priceHistory, overviewTransactions], () => M.healthScore(overviewPortfolio, prices, t, { priceHistory, transactions: overviewTransactions })) : null;
        const hColor = (s) => s >= 70 ? currentTheme.success : s >= 40 ? currentTheme.warning : currentTheme.danger;
        const hScore = healthOv && !healthOv.empty ? healthOv.score : null;
        return React.createElement('div', { className: 'ui-ov-tiles' },
          statCard(__('ovCostBasisOpen', 'Cost basis (open)'), `${formatPrice(stats.totalInvested)} ${getCurrencySymbol()}`,
            __('ovAcrossPositions', 'across {n} {n:position|positions}', { n: stats.totalPositions })),
          // P5-1.4: the clearing account(s) of this view, with the total incl. cash
          ovCash !== null && statCard(__('ovCash', 'Cash (clearing account)'), `${formatPrice(ovCash)} ${getCurrencySymbol()}`,
            __('ovTotalInclCash', 'Total incl. cash: {amount}', { amount: `${formatPrice(stats.totalValue + ovCash)} ${getCurrencySymbol()}` }),
            ovCash < 0 ? currentTheme.danger : undefined, () => setActiveView('portfolios')),
          statCard(labelReturn,
            `${stats.totalProfit > 0 ? '+' : ''}${formatPrice(stats.totalProfit)} ${getCurrencySymbol()}`,
            __('ovAllTime', '{pct} all time', { pct: pctStr }),
            stats.totalProfit > 0 ? currentTheme.success : stats.totalProfit < 0 ? currentTheme.danger : undefined),
          statCard(__('ovDivExpected12m', 'Expected dividends (12m)'),
            (divOv && divOv.available) ? `${formatPrice(divOv.totalAnnual)} ${getCurrencySymbol()}` : '—',
            (divOv && divOv.available) ? __('perMonthYield', '{amount}/mo · {yield}', { amount: `${formatPrice(divOv.monthly)} ${getCurrencySymbol()}`, yield: window.MaerminI18n.pct(divOv.yield, 1) }) : (t.kpiDividendsNone || 'No dividend payers'),
            (divOv && divOv.available) ? currentTheme.success : undefined,
            () => setActiveView('dividends')),
          statCard(t.kpiHealth || 'Health Score',
            hScore != null ? String(hScore) : '—',
            hScore != null ? __('ovGrade', 'Grade {g}', { g: healthOv.grade }) : __('ovAddToScore', 'Add positions to score'),
            hScore != null ? hColor(hScore) : undefined,
            () => setActiveView('health'))
        );
      })()
      ),
      returnFigures: () => {
        const f = ovFigures();
        if (!f || !overviewTransactions.length) return null;
        const I = window.MaerminI18n, cur = getCurrencySymbol();
        const money = (v) => v === null ? '—' : `${formatPrice(v)} ${cur}`;
        const pct = (v) => v === null ? '—' : I.pct(v * 100, 2, true);
        const tone = (v) => v === null ? undefined : v > 0 ? currentTheme.success : v < 0 ? currentTheme.danger : undefined;
        const go = () => setActiveView('returns');
        return React.createElement('section', { 'data-testid': 'ov-returns', className: 'ui-ov-block' },
          React.createElement('div', { className: 'ui-ov-block__head' },
            React.createElement('h2', { className: 'ui-ov-block__title' }, __('ovReturnsTitle', 'Returns')),
            React.createElement(UIC.Button, { variant: 'quiet', size: 'sm', onClick: go }, __('ovToReturns', 'Returns →'))),
          React.createElement('div', { className: 'ui-ov-tiles' },
            statCard((window.MaerminGlossary ? React.createElement(window.MaerminGlossary.Term, { id: 'xirr' }, __('retXirr', 'XIRR (annualized)')) : __('retXirr', 'XIRR (annualized)')), pct(f.xirr), (f.cash !== null ? __('retXirrSubCash', 'Money-weighted p.a., from deposits and withdrawals') : __('retXirrSub', 'Money-weighted return p.a.')) + (f.xirrShortDays !== null ? ' · ' + __('retXirrShort', 'only {n} {n:day|days} of data, scaled to a year', { n: f.xirrShortDays }) : ''), tone(f.xirr), go),
            statCard((window.MaerminGlossary ? React.createElement(window.MaerminGlossary.Term, { id: 'twr' }, 'TWR') : 'TWR'), pct(f.twr), f.twr === null ? __('retNoHistory', 'No price history yet')
              : [f.twrAnnualized !== null ? __('retPa', '{pct} p.a.', { pct: I.pct(f.twrAnnualized * 100, 2, true) }) : '', f.twrCash ? __('retInclCash', 'incl. cash account') : ''].filter(Boolean).join(' · '), tone(f.twr), go),
            statCard(__('ovRealized', 'Realised gains'), (f.realized > 0 ? '+' : '') + money(f.realized), __('ovRealizedSub', 'From sales (FIFO)'), tone(f.realized), go),
            statCard(__('ovDividendsReceived', 'Dividends received'), money(f.dividendsNet), __('ovDividendsGross', '{amount} gross', { amount: money(f.dividendsGross) }), undefined, go),
            statCard(__('ovTaxes', 'Taxes'), money(f.taxes), __('ovTaxesSub', 'Withholding + tax bookings − refunds'), undefined, go),
            statCard(__('retTotalFees', 'Total Fees'), money(f.fees), __('ovFeesSub', 'Trade fees + fee bookings'), undefined, go),
            statCard(__('ovNetReturn', 'Net return'), (f.netReturn > 0 ? '+' : '') + money(f.netReturn), f.netReturnPct === null ? '' : pct(f.netReturnPct), tone(f.netReturn), go)));
      },
      // Phase 6 B-4: what the total is made of - money still invested, the
      // unrealised gain (or loss) and cash, adding up to the total.
      composition: () => {
        if (!stats.totalPositions && !(ovCash > 0)) return null;
        const cur = getCurrencySymbol();
        const money = (v) => `${formatPrice(v)} ${cur}`;
        const cash = ovCash || 0, inv = stats.totalInvested || 0, gain = stats.totalProfit || 0;
        const sec = stats.totalValue || 0, total = sec + cash;
        const segs = (gain >= 0
          ? [{ k: 'inv', v: inv, cls: 'is-cost', label: __('ovMadeInvested', 'Still invested') }, { k: 'gain', v: gain, cls: 'is-gain', label: __('ovUnrealisedGain', 'Unrealised gain') }]
          : [{ k: 'sec', v: sec, cls: 'is-cost', label: __('ovMadeSecurities', 'Securities') }])
          .concat(cash > 0 ? [{ k: 'cash', v: cash, cls: 'is-cash', label: __('ovMadeCash', 'Cash') }] : [])
          .filter((x) => x.v > 0);
        const legend = [
          { k: 'inv', cls: 'is-cost', label: __('ovMadeInvested', 'Still invested'), v: money(inv) },
          { k: 'gain', cls: gain >= 0 ? 'is-gain' : 'is-loss', label: gain >= 0 ? __('ovUnrealisedGain', 'Unrealised gain') : __('ovMadeLoss', 'Unrealised loss'),
            v: (gain > 0 ? '+' : '') + money(gain), tone: gain > 0 ? 'tone-gain' : gain < 0 ? 'tone-loss' : '' }
        ].concat(ovCash !== null ? [{ k: 'cash', cls: 'is-cash', label: __('ovMadeCash', 'Cash'), v: money(cash) }] : []);
        return React.createElement(UIC.Card, { title: __('ovMadeOf', 'What it is made of'), className: 'ui-ov-made', 'data-testid': 'ov-made' },
          React.createElement('div', { className: 'ui-made', role: 'img', 'aria-label': segs.map((x) => x.label + ' ' + money(x.v)).join(', ') },
            segs.map((x) => React.createElement('span', { key: x.k, className: 'ui-made__seg ' + x.cls, style: { flexGrow: x.v } },
              total > 0 && x.v / total > 0.2 ? React.createElement('span', { className: 'num' }, money(x.v)) : null))),
          React.createElement('ul', { className: 'ui-made__legend' },
            legend.map((l) => React.createElement('li', { key: l.k },
              React.createElement('span', { className: 'ui-made__dot ' + l.cls, 'aria-hidden': 'true' }),
              React.createElement('span', null, l.label),
              React.createElement('b', { className: 'num ' + (l.tone || '') }, l.v)))),
          React.createElement('div', { className: 'ui-made__eq' },
            React.createElement('span', null, ovCash !== null
              ? __('ovMadeEq', 'Securities {sec} + cash {cash}', { sec: money(sec), cash: money(cash) })
              : __('ovMadeEqNoCash', 'Securities (no clearing account)')),
            React.createElement('b', { className: 'num' }, '= ' + money(total))));
      },
      // B-4: the next five dated events from local data only (dividend schedule,
      // savings plans, splits, tax dates) - no extra network call on the Overview.
      nextUp: () => {
        const EF = window.MaerminEventFeed;
        if (!EF || !EF.build) return null;
        const I = window.MaerminI18n;
        const list = memoBy('ovNext', [overviewPortfolio, transactions, prices, privacyMode, taxJurisdiction, language, exchangeRate], () => {
          const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || d); } catch (e) { return JSON.parse(d); } };
          const CA = window.MaerminCorporateActions;
          const inp = pushCtx().input || {};
          const held = ((overviewPortfolio && overviewPortfolio.stocks) || []).filter((x) => (parseFloat(x.amount) || 0) > 0).map((x) => x.symbol).filter(Boolean);
          try {
            return EF.build({ today: window.MaerminUtils.todayISO(), held, watched: [], earnings: [], dividends: inp.dividends, splits: CA && CA.load ? (CA.load().actions || []) : [],
              plans: read('maermin_savings_plans', '[]') || [], vap: inp.vap, crypto: inp.crypto, ira: inp.ira, jurisdiction: taxJurisdiction },
              { days: 120, amounts: !privacyMode, money: moneyInEUR, num: (v, d) => I.num(v, d), date: (d) => I.date(d) })
              .filter((ev) => transactions.length || ev.kind !== 'macro').slice(0, 5); // rate decisions say nothing to an empty portfolio
          } catch (e) { return []; }
        });
        return React.createElement(UIC.Card, {
          title: __('ovNextUp', 'Next up'), className: 'ui-ov-next', 'data-testid': 'ov-next',
          action: React.createElement(UIC.Button, { variant: 'quiet', size: 'sm', onClick: () => setActiveView('events') }, __('ovToEvents', 'Events →'))
        },
          list.length
            ? React.createElement('ul', { className: 'ui-next' }, list.map((ev) => React.createElement('li', { key: ev.uid },
                React.createElement('span', { className: cxs('ui-next__date', 'num') }, I.date(ev.date)),
                React.createElement('span', { className: 'ui-next__text' },
                  React.createElement('span', null, ev.title),
                  ev.detail ? React.createElement('span', { className: 'ui-next__detail' }, ev.detail) : null))))
            : React.createElement('p', { className: 'ui-muted' }, transactions.length ? __('ovNextNone', 'Nothing in the next 120 days.')
              : __('ovNextEmpty', 'Dividends, savings plans and tax dates appear here once you have bookings.')));
      },
      // B-4: the holdings map - area = value, colour = return since purchase.
      holdingsMap: () => {
        const d = ovListData();
        const items = d.list.filter((p) => p.value > 0).map((p) => ({
          key: p.cat + '|' + p.sym, label: (p.cat === 'skins' ? d.glyph(p.sym) : p.sym) || p.name, value: p.value, p, // audit V-3: the ticker, not the 4-letter avatar glyph (ALV.DE, not ALVD)
          pct: p.cost > 0 ? p.pnlPct : null, pctText: p.cost > 0 ? window.MaerminI18n.pct(Math.abs(p.pnlPct), 1) : null,
          title: p.name + ' · ' + d.money(p.value) + (p.cost > 0 ? ' · ' + d.fmtPct(p.pnlPct) : '')
        }));
        if (items.length < 2) return null;
        return React.createElement(UIC.Card, {
          title: __('ovHoldingsMap', 'Holdings map'), subtitle: __('ovMapLegend', 'Area = value · colour = return since purchase'), className: 'ui-ov-map', 'data-testid': 'ov-map'
        },
          React.createElement(UIC.HoldingsMap, {
            label: __('ovHoldingsMap', 'Holdings map'), items,
            onPick: (it) => setPositionDetail({ sym: it.p.sym, name: it.p.name, cat: it.p.cat, amount: it.p.amount, avgPrice: it.p.amount > 0 ? it.p.cost / it.p.amount : 0 })
          }));
      },
      allocation: () => (
      stats.totalPositions > 0 && (() => {
        const { catList, catMeta, glyph, tileInk, money, fmtPct, list, totalVal } = ovListData();

        // Allocation by asset class → donut + legend
        const classes = catList.map(c => {
          const v = list.filter(p => p.cat === c).reduce((s, p) => s + p.value, 0);
          return { c, label: catMeta(c).label, color: catMeta(c).color, value: v, pct: totalVal > 0 ? v / totalVal * 100 : 0 };
        }).filter(x => x.value > 0).sort((a, b) => b.value - a.value);
        const CIRC = 2 * Math.PI * 70; let off = 0;
        const donutSegs = classes.map(ct => {
          const dash = ct.pct / 100 * CIRC;
          const el = React.createElement('circle', { key: ct.c, cx: 90, cy: 90, r: 70, fill: 'none', stroke: ct.color, strokeWidth: 18, strokeDasharray: `${dash.toFixed(2)} ${(CIRC - dash).toFixed(2)}`, strokeDashoffset: (-off).toFixed(2) });
          off += dash; return el;
        });

        const performers = [...list].filter(p => p.cost > 0).sort((a, b) => b.pnlPct - a.pnlPct).slice(0, 4);
        const positions = [...list].sort((a, b) => b.value - a.value);
        // R3.1: holdings as the shared asset cell (tile + name + symbol)
        const avatar = (sym, color) => React.createElement('span', { className: 'ui-asset__av', 'aria-hidden': 'true', style: { background: window.MaerminTokens.alpha(color, 0x22), color: tileInk(color) } }, glyph(sym));
        const asset = (name, sym, color, sub) => React.createElement('span', { className: 'ui-asset' }, avatar(sym, color),
          React.createElement('span', { className: 'ui-asset__text' },
            React.createElement('span', { className: 'ui-asset__name' }, name),
            sub ? React.createElement('span', { className: 'ui-asset__sub' }, sub) : null));
        const toneCls = (v) => v > 0 ? 'tone-gain' : v < 0 ? 'tone-loss' : '';
        const signedMoney = (v) => `${v > 0 ? '+' : ''}${money(v)}`;
        const mark = (v) => v > 0 ? '▲ ' : v < 0 ? '▼ ' : ''; // zero is neutral: no sign, no mark, no colour

        const allocCard = React.createElement(UIC.Card, { title: __('ovAllocByClass', 'Allocation by asset class'), className: 'ui-ov-alloc' },
          React.createElement('div', { className: 'ui-donut' },
            React.createElement('div', { className: 'ui-donut__chart' },
              React.createElement('svg', { role: 'img', 'aria-label': __('ovAllocAria', 'Allocation: {list}', { list: classes.map(ct => ct.label + ' ' + window.MaerminI18n.pct(ct.pct, 1)).join(', ') }), width: 160, height: 160, viewBox: '0 0 180 180', className: 'ui-donut__svg' },
                React.createElement('circle', { cx: 90, cy: 90, r: 70, fill: 'none', stroke: 'var(--surface-2)', strokeWidth: 18 }),
                ...donutSegs
              ),
              React.createElement('div', { className: 'ui-donut__center' },
                React.createElement('b', { className: 'num' }, String(stats.totalPositions)),
                React.createElement('span', null, __('ovPositionsWord', 'positions')))
            ),
            React.createElement('ul', { className: 'ui-donut__legend' },
              ...classes.map(ct => React.createElement('li', { key: ct.c },
                React.createElement('span', { className: 'ui-swatch', 'aria-hidden': 'true', style: { background: ct.color } }),
                React.createElement('span', { className: 'ui-donut__label' }, ct.label),
                React.createElement('b', { className: 'num' }, window.MaerminI18n.pct(ct.pct, 1)),
                React.createElement('span', { className: cxs('num', 'ui-donut__money') }, money(ct.value))
              ))
            )
          )
        );

        const perfCard = React.createElement(UIC.Card, { title: __('ovTopPerformers', 'Top performers'), className: 'ui-ov-perf' },
          performers.length
            ? React.createElement('ul', { className: 'ui-rank' },
                performers.map(p => React.createElement('li', { key: p.cat + p.sym },
                  asset(p.name, p.sym, p.color, p.cat === 'skins' ? glyph(p.sym) : p.sym),
                  React.createElement('span', { className: 'ui-rank__side' },
                    React.createElement('b', { className: 'num ' + toneCls(p.pnlPct) }, mark(p.pnlPct) + fmtPct(p.pnlPct)),
                    React.createElement('span', { className: 'num' }, money(p.value))))))
            : React.createElement('p', { className: 'ui-muted' }, __('ovNoPriced', 'No priced positions yet — refresh prices to populate.'))
        );

        // P4-2: fully sold positions from the one FIFO ledger (same cost basis
        // as the tax report and the FIFO tab), for the transactions shown here.
        const closedRows = memoBy('ovClosed', [overviewTransactions, exchangeRate, fxAt, corpActionsRev], () => {
          const L = window.MaerminLedger;
          try { return L && L.closedPositions ? L.closedPositions(L.build(overviewTransactions, { exchangeRate, fxAt, perPortfolio: true })) : []; } catch (e) { return []; }
        });
        const showClosed = posTab === 'closed';
        const openDetail = (p) => setPositionDetail({ sym: p.sym, name: p.name, cat: p.cat, amount: p.amount, avgPrice: p.amount > 0 ? p.cost / p.amount : 0 });
        const openCols = [
          { key: 'asset', label: __('colAsset', 'Asset'), phone: 'title', render: (p) => asset(p.name, p.sym, p.color, p.cat === 'skins' ? glyph(p.sym) : p.sym) },
          { key: 'qty', label: __('colQty', 'Qty'), align: 'right', priority: 2, phone: 'meta', render: (p) => window.MaerminI18n.num(p.amount, p.amount % 1 === 0 ? 0 : 4) },
          { key: 'price', label: t.price || 'Price', align: 'right', priority: 2, render: (p) => React.createElement(React.Fragment, null,
              p.price > 0 ? (p.cat === 'bonds' ? window.MaerminI18n.num(p.price * 100, 2) + ' %' : money(p.price)) : '—', // P5-3.9: a bond's price in % of nominal
              // Valued at cost because no quote has ever been fetched for it.
              window.MaerminMarket.isCostFallback(p.sym) && React.createElement('span', { className: 'ui-cell-note', 'data-testid': 'no-price', title: __('noPriceTitle', 'No market price available yet — valued at cost basis.') }, __('noPriceAtCost', 'no price · at cost'))) },
          { key: 'value', label: __('colValue', 'Value'), align: 'right', phone: 'value', render: (p) => money(p.value) },
          { key: 'weight', label: __('colWeight', 'Weight'), priority: 3, render: (p) => {
              const w = totalVal > 0 ? (p.value / totalVal * 100) : 0;
              return React.createElement('span', { className: 'ui-weight' },
                React.createElement('span', { className: 'ui-weight__bar', 'aria-hidden': 'true' }, React.createElement('span', { style: { width: w + '%', background: p.color } })),
                React.createElement('span', { className: 'num' }, window.MaerminI18n.pct(w, 1)));
            } },
          { key: 'pnl', label: __('colPnl', 'P&L'), align: 'right', phone: 'sub', render: (p) => React.createElement('span', { className: 'ui-pnl ' + toneCls(p.pnl) },
              React.createElement('b', null, signedMoney(p.pnl)), React.createElement('span', null, mark(p.pnl) + fmtPct(p.pnlPct))) }
        ];
        const closedCols = [
          { key: 'asset', label: __('colAsset', 'Asset'), phone: 'title', render: (c) => asset(c.symbolName || c.symbol, c.symbol, catMeta(c.category).color, __('ovClosedOn', 'sold {date}', { date: window.MaerminI18n.date(c.closed) })) },
          { key: 'cost', label: __('colDisposedCost', 'Cost basis sold'), align: 'right', priority: 2, phone: 'meta', render: (c) => money(c.cost) },
          { key: 'proceeds', label: __('colProceeds', 'Proceeds'), align: 'right', phone: 'value', render: (c) => money(c.proceeds) },
          { key: 'gain', label: __('colRealizedPnl', 'Realised P&L'), align: 'right', phone: 'sub', render: (c) => React.createElement('span', { className: 'ui-pnl ' + toneCls(c.gain) },
              React.createElement('b', null, signedMoney(c.gain)), React.createElement('span', null, c.ret === null ? '—' : mark(c.ret) + fmtPct(c.ret * 100))) }
        ];
        const posTable = showClosed
          ? React.createElement(UIC.Table, {
              'data-testid': 'closed-positions', caption: __('ovPosClosedAria', 'Closed positions'), columns: closedCols, rows: closedRows,
              rowKey: (c) => c.key,
              rowProps: (c) => Object.assign({ 'data-closed-key': c.key, 'aria-label': __('ovPosDetails', '{name} details', { name: c.symbolName || c.symbol }) },
                window.MaerminUtils.clickable(() => setPositionDetail({ sym: c.symbol, name: c.name, cat: c.category, amount: 0, avgPrice: 0, closed: true, closedRow: c }))),
              empty: React.createElement('p', { className: 'ui-muted ui-pad' }, __('ovNoClosed', 'No closed positions yet. A position appears here once it is sold completely.'))
            })
          : React.createElement(UIC.Table, {
              'data-testid': 'open-positions', caption: t.positions || 'Positions', columns: openCols, rows: positions,
              rowKey: (p) => p.cat + '|' + p.sym,
              rowProps: (p) => Object.assign({ 'aria-label': __('ovPosDetails', '{name} details', { name: p.name }) }, window.MaerminUtils.clickable(() => openDetail(p)))
            });
        const positionsCard = React.createElement(UIC.Card, {
          variant: 'plain', className: 'ui-ov-positions',
          title: t.positions || 'Positions',
          action: React.createElement('div', { className: 'ui-ov-positions__tools' },
            React.createElement(UIC.Segmented, {
              size: 'sm', label: __('ovPosShow', 'Show positions'), value: posTab, onChange: setPosTab,
              options: [
                { value: 'open', label: __('ovPosOpen', 'Open'), attrs: { 'data-pos-tab': 'open' } },
                { value: 'closed', label: __('ovPosClosed', 'Closed ({n})', { n: closedRows.length }), attrs: { 'data-pos-tab': 'closed' } }
              ]
            }),
            React.createElement(UIC.Button, { variant: 'quiet', size: 'sm', onClick: () => setActiveView('transactions') }, __('ovViewAll', 'View all →')))
        }, posTable);

        // Return attribution: which holdings drove the total return (reuses the
        // already-computed `list` with per-position value + cost — no recompute).
        const attributionPanel = window.MaerminAttribution && window.MaerminAttribution.Panel
          ? React.createElement(window.MaerminAttribution.Panel, {
              positions: list.map(p => ({ symbol: p.sym, name: p.name, value: p.value, invested: p.cost })),
              theme: currentTheme, formatPrice, getCurrencySymbol
            })
          : null;

        return React.createElement('div', { className: 'ui-stack' },
          // Two columns where they fit, one on phones ('1fr 1fr' could not shrink
          // below the allocation card's content and pushed the page 390px wide).
          React.createElement('div', { className: 'ui-ov-pair' }, allocCard, perfCard),
          positionsCard,
          attributionPanel

        );
      })()
      )
    };
    // The position dialog (opened from the positions table and the holdings map).
    const renderPositionModal = () => (
      positionDetail && window.MaerminFeatures3 && window.MaerminFeatures3.PositionDetailModal &&
        React.createElement(window.MaerminFeatures3.PositionDetailModal, {
          position: positionDetail, transactions: overviewTransactions, prices,
          theme: currentTheme, formatPrice, getCurrencySymbol, t,
          workerUrl: marketWorker,
          // P5-5.4: open the Research page for this position
          onResearch: window.MaerminResearch && positionDetail.cat !== 'crypto' && positionDetail.cat !== 'skins' ? () => { setResearchSymbol(String(positionDetail.sym || '').toUpperCase()); setPositionDetail(null); setActiveView('research'); } : null,
          // CH-3a: open the Charts view for this position
          onCharts: window.MaerminCharts && positionDetail.cat !== 'crypto' && positionDetail.cat !== 'skins' ? () => { const s = positionDetail.sym; setPositionDetail(null); openCharts(s); } : null,
          closeSeries: window.MaerminCloseHistory ? closeSeriesEUR[window.MaerminCloseHistory.keyOf(positionDetail.cat, positionDetail.sym)] : null,
          buildPath: buildValuePath, // P5-2.4: the holding's own monthly returns
          // A split may have been added/removed inside the modal — re-run
          // the positions overlay so values and cost basis update.
          onClose: () => { setPositionDetail(null); setCorpActionsRev(n => n + 1); }
        })
    );
    const ovOrder = window.MaerminDashboard ? window.MaerminDashboard.sectionOrder(window.MaerminDashboard.load(), Object.keys(ovSections)) : Object.keys(ovSections);
    const ovSlot = (i) => { const id = ovOrder[i]; if (!id || !dashVis(id)) return null; const el = ovSections[id](); return el ? React.createElement('div', { key: 'ov-' + id, 'data-ov-section': id }, el) : null; };

    return React.createElement('div', { className: 'ui-ov' },
      // R3.1: the view's toolbar. Title, portfolio scope and Add Transaction are
      // in the page header (R2.1); here: freshness, price service, FX, Import, Refresh.
      React.createElement('div', { className: 'ui-ov-toolbar', 'data-testid': 'ov-toolbar' },
        React.createElement('span', { className: 'ui-ov-toolbar__meta' },
          isAllMode
            ? `${__('ovAllCombined', 'All {n} {n:portfolio|portfolios} combined', { n: portfolios.length })} · ${lastRefresh ? __('ovLastRefresh', 'Last refresh {time}', { time: window.MaerminI18n.date(lastRefresh, 'time') }) : __('ovRefreshToUpdate', 'Refresh to update')}`
            : `${selectedPortfolio?.name || t.portfolio || 'Portfolio'} · ${lastRefresh ? __('ovLastRefresh', 'Last refresh {time}', { time: window.MaerminI18n.date(lastRefresh, 'time') }) : __('ovRefreshToUpdate', 'Refresh to update')}`),
        React.createElement('div', { className: 'ui-ov-toolbar__actions' },
          // Price service status - opens API settings.
          React.createElement('button', { type: 'button', className: 'ui-status', 'data-state': wsState, onClick: () => setShowApiSettings(true), title: wsTitle },
            React.createElement('span', { className: 'ui-status__dot', 'aria-hidden': 'true' }), wsLabel),
          // Outdated Worker: one notice that leads to the update steps.
          !demoMode && workerVersion && workerVersion.state === 'outdated' && React.createElement('button', {
            type: 'button', className: 'ui-status', 'data-state': 'warn', 'data-testid': 'worker-outdated', onClick: () => setShowApiSettings(true),
            title: __('wvOutdatedTitle', 'Your Worker is older than this app expects ({e}). Some features may fail until you update it.', { e: workerVersion.expected })
          }, __('wvOutdated', 'Worker outdated → update')),
          // Data health - only when something is stale or missing.
          dqHealth && (dqHealth.stale + dqHealth.missing) > 0 && React.createElement('button', {
            type: 'button', className: 'ui-status', 'data-state': 'warn', onClick: () => fetchPrices(), title: [
              dqHealth.stale ? __('dqPricesStale', '{n} {n:price|prices} stale', { n: dqHealth.stale }) : '',
              dqHealth.missing ? __('dqPricesMissing', '{n} {n:price|prices} missing', { n: dqHealth.missing }) : ''
            ].filter(Boolean).join(' · ') + ' — ' + __('dqClickRefresh', 'click to refresh prices')
          },
            React.createElement('span', { 'aria-hidden': 'true' }, '!'),
            dqHealth.stale ? __('dqStaleChip', '{n} stale', { n: dqHealth.stale + dqHealth.missing }) : __('dqMissingChip', '{n} missing', { n: dqHealth.missing })
          ),
          // FX transparency - the USD→EUR rate, source and age on hover.
          fxInfo && fxInfo.rate && React.createElement('span', {
            className: 'ui-status num', title: __('fxChipTitle', 'FX: {label} (source: {source})', { label: fxInfo.label, source: fxInfo.source })
          }, `$→€ ${window.MaerminI18n.num(fxInfo.rate, 3)}`),
          fxInfo && !fxInfo.rate && !loading && transactions.length > 0 && React.createElement('button', {
            type: 'button', className: 'ui-status', 'data-state': 'warn', 'data-testid': 'fx-missing', onClick: () => fetchPrices(),
            title: __('fxMissingTitle', 'No exchange rate for US dollars could be loaded yet. Until then dollar amounts count as euros. Click to try again.')
          }, React.createElement('span', { 'aria-hidden': 'true' }, '!'), __('fxMissingChip', 'No $ rate')),
          // Sample data for a first run (hidden once the vault has its own transactions).
          !demoMode && transactions.length === 0 && React.createElement(UIC.Button, { size: 'sm', icon: 'sparkle', onClick: enterDemo, title: __('demoTryTitle', 'Load sample data to explore the app instantly — no setup') }, __('demoTry', 'Try demo')),
          // Phase 6 B-6: Import leads to Import / Export (Broker import); the paste dialog stays on "i" and the palette
          React.createElement(UIC.Button, { size: 'sm', icon: 'upload', 'data-testid': 'ov-import', onClick: () => setActiveView('data') }, __('importBtn', 'Import')),
          React.createElement(UIC.Button, { size: 'sm', icon: 'refresh', onClick: fetchPrices, loading }, loading ? __('refreshing', 'Refreshing...') : __('refreshPrices', 'Refresh prices')),
          portfolios.length > 1 && React.createElement(UIC.Button, { size: 'sm', variant: 'quiet', onClick: () => setActiveView('portfolios') }, __('managePortfolios', 'Manage portfolios →'))
        )
      ),


      // CS2 banner
      !demoMode && portfolio.skins && portfolio.skins.length > 0 && !(marketWorker||'').trim() &&
        // R5.4: the shared warning callout
        React.createElement('div', { role: 'status', className: ['ui-callout', 'ui-callout--warn', 'ui-dq-fix', 'ui-ov-banner'].join(' ') },
          React.createElement('div', { className: 'ui-dq-fix__text' },
            React.createElement('strong', null, '! ' + __('cs2WorkerNeeded', 'CS2 skin prices need a Cloudflare Worker URL')),
            React.createElement('span', { className: 'ui-dq-fix__hint' }, __('cs2WorkerDeploy', 'Deploy the worker.js and paste the URL in API Settings.'))
          ),
          React.createElement(UIC.Button, { variant: 'primary', onClick: () => setShowApiSettings(true) }, __('addWorkerUrl', 'Add Worker URL →'))
        ),

      // CS2 skins filed as stocks (see renderMisfiledSkins)
      !demoMode && renderMisfiledSkins(),
      !demoMode && renderCryptoPairs(),
      !demoMode && renderDividendDuplicates(),
      !demoMode && renderDividendUnits(),

      // Audit 2026-10-24 feature 7: what's new after an update.
      whatsNew && window.MaerminWhatsNew && React.createElement(window.MaerminWhatsNew.Card, {
        notes: whatsNew, onClose: () => { window.MaerminWhatsNew.markSeen(localStorage, whatsNew.version); setWhatsNew(null); }
      }),

      // Audit 2026-10-24 feature 5: what changed since the last visit day.
      !demoMode && lastVisitDay && !sinceVisitClosed && window.MaerminSinceVisit && window.MaerminSnapshots && (() => {
        const SV = window.MaerminSinceVisit;
        const summary = SV.summarize({ since: lastVisitDay, today: window.MaerminUtils.todayISO(), snapshots: window.MaerminSnapshots, snapshotState: window.MaerminSnapshots.load(), transactions });
        return summary && React.createElement(SV.Card, { summary, masked: privacyMode, formatValue: (v) => formatPrice(v) + ' ' + getCurrencySymbol(), onClose: () => setSinceVisitClosed(true) });
      })(),

      // Recovery-kit nudge for vaults created before recovery codes existed
      showRecoveryNudge && React.createElement('div', { role: 'status', className: ['ui-callout', 'ui-callout--warn', 'ui-dq-fix', 'ui-ov-banner'].join(' ') },
        React.createElement('div', { className: 'ui-dq-fix__text' },
          React.createElement('strong', null, '! ' + __('rcNudgeTitle', 'Add a recovery code')),
          React.createElement('span', { className: 'ui-dq-fix__hint' }, __('rcNudgeBody', 'Your vault has no recovery code. Without one, a forgotten password cannot be reset — generate a printable code now.'))
        ),
        React.createElement(UIC.Button, { variant: 'primary', onClick: createRecoveryKit, loading: recoveryBusy }, recoveryBusy ? __('creating', 'Creating…') : __('rcCreate', 'Create recovery code')),
        React.createElement(UIC.Button, { variant: 'quiet', onClick: dismissRecoveryNudge }, __('dismiss', 'Dismiss'))
      ),

      // First run (R3.4): one card with the three ways in; Import leads to
      // Import / Export (Phase 6 B-6), the paste dialog stays on "i".
      stats.totalPositions === 0 && React.createElement(UIC.Card, { className: 'ui-first-run', 'data-testid': 'first-run' },
        React.createElement('h3', { className: 'ui-first-run__title' }, t.welcomeTitle || 'Welcome to MAERMIN'),
        React.createElement('p', { className: 'ui-muted' }, t.welcomeHint || 'Start by adding your first transaction.'),
        React.createElement('div', { className: 'ui-actions' },
          window.MaerminOnboarding && window.MaerminOnboarding.Wizard && React.createElement(UIC.Button, { variant: 'primary', onClick: openOnboarding }, __('guidedSetup', 'Guided setup')),
          React.createElement(UIC.Button, { onClick: () => openTransactionModal() }, '+ ' + (t.addTransaction || 'Add Transaction')),
          React.createElement(UIC.Button, { onClick: () => setActiveView('data') }, t.importData || 'Import Data')
        )
      ),

      // The sections, in the order set in Customize Overview (P4-7). B-4: the hero
      // and "What it is made of" sit side by side when they follow each other.
      React.createElement('div', { className: 'ui-ov-grid' }, ovOrder.map((id, i) => {
        const chart = ovOrder.indexOf('valueChart'), at = dashVis('composition') && ovOrder[chart + 1] === 'composition' ? chart + 1 : chart;
        const why = i === at && dashVis('valueChart') ? whatHappened() : null;
        return why ? React.createElement(React.Fragment, { key: 'ov-w-' + id }, ovSlot(i), React.createElement('div', null, why)) : ovSlot(i);
      })),
      renderPositionModal(),

      // Options book (no new tab): tracked separately from the shared positions
      // engine — buildPositions ignores the 'options' category by design. The
      // panel renders nothing when no option transactions exist.
      // P5-3.9: bonds - terms, manual price, next coupon, accrued interest, yield
      window.MaerminBonds && portfolio && (portfolio.bonds || []).length > 0 &&
        React.createElement('div', { className: 'ui-ov-extra' },
          React.createElement(window.MaerminBonds.Panel, {
            theme: currentTheme, positions: portfolio.bonds, today: window.MaerminUtils.todayISO(),
            formatMoney: (v, cur) => window.MaerminI18n.money(v, cur || 'EUR'), onChange: () => setBondsRev(v => v + 1)
          })
        ),
      window.MaerminOptions && window.MaerminOptions.Panel &&
        React.createElement('div', { className: 'ui-ov-extra' },
          React.createElement(window.MaerminOptions.Panel, {
            transactions: overviewTransactions, prices, exchangeRate, fxAt,
            theme: currentTheme, t, formatPrice, getCurrencySymbol
          })
        )
    );
  }

  window.MaerminOverviewView = { render: render };
})();
