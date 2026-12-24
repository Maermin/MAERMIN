/**
 * MAERMIN - Backup Engine
 * ------------------------------------------------------------------
 * Single source of truth for the full-vault JSON backup: which
 * localStorage keys count as user data, how a backup file is built
 * (snapshot) and how it is restored. Kept as a standalone, pure module
 * so the round-trip can be unit-tested headlessly (test/backup.test.js)
 * without React or a browser.
 *
 * The backup stores each key's RAW localStorage string, so a restore
 * reproduces exactly what was entered — including positions that have no
 * price / fees / optional fields set. Nothing is parsed or coerced, so
 * a price-less item round-trips losslessly.
 *
 * Exposes window.MaerminBackup. 'apiKeys' is intentionally NOT included:
 * the backup file is plain, unencrypted JSON and must not carry secrets.
 */
(function () {
  'use strict';

  var FORMAT = 'maermin-full';
  var VERSION = '12.2.0';

  // Every localStorage key that holds user-entered data. UI-only flags
  // (onboarding, last view, debug, recovery nudge) are NOT data and are
  // excluded, as is 'apiKeys' (secret → never written to a plain-text file).
  var KEYS = [
    'transactions',
    'priceHistory',
    'maermin_portfolios',
    'maermin_active_portfolio',
    'maermin_watchlist',
    'maermin_alerts',          // legacy Price Alerts — kept so old backups restore; folded into maermin_rules on load
    'maermin_divevents',
    'maermin_targets',
    'maermin_notes',
    'maermin_journal',
    'maermin_savings_plans',
    'maermin_networth_accounts',
    'investmentGoals',
    'maermin_fire_settings',
    'maermin_tax_owner',
    'taxJurisdiction',
    // v10 feature stores (see portfolio-snapshots.js / tags.js / dashboard-layout.js)
    'maermin_snapshots',
    'maermin_tags',
    'maermin_dashboard_layout',
    // v10.x roadmap stores (see rebalancing-planner.js / rules-engine.js / custom-categories.js)
    'maermin_rebalance_targets',
    'maermin_rebalance_prefs',   // Rebalancing view: mode, tolerance bands, never-sell holdings (P4-4)
    'maermin_chart_prefs',       // Charts view: last symbol, type, timeframe, scale, EUR, volume (CH-3a)
    'maermin_chart_drawings',    // Charts view: your drawings per symbol (CH-4)
    'maermin_rules',
    'maermin_custom_categories',
    'maermin_div_autobook',
    // corporate-action store (see corporate-actions.js — stock/reverse splits)
    'maermin_corporate_actions',
    // symbol / ISIN changes, mergers and spin-offs (P5-3.10)
    'maermin_corporate_events',
    'maermin_loss_carry',
    'maermin_tax_certs',
    'maermin_at_funds',
    'maermin_ch_settings',
    'maermin_us_retirement',
    'maermin_budget',
    'maermin_datev_accounts',
    // competitive-gap stores (see real-assets.js — property/valuables with cashflows;
    // interest-engine.js — per-year accrued-interest ledger for cash/time deposits)
    'maermin_real_assets',
    'maermin_interest_ledger',
    // exchange read-only sync (see exchange-sync.js) — connection METADATA only;
    // the API keys live encrypted in the vault and are never written to a backup
    'maermin_exchange_sync',
    // FinTS bank connections and their last balances / depot (P5-3.4); no PIN or TAN
    'maermin_bank_sync',
    // GoCardless / SnapTrade connection metadata (P5-3.5); the API keys are never in a backup
    'maermin_aggregators',
    // watched public crypto addresses and their last balances (P5-3.6)
    'maermin_wallets',
    // which portfolio each bank account is compared with (P5-3.7)
    'maermin_reconcile',
    // bond terms and manual quotes (P5-3.9)
    'maermin_bonds',
    // reusable CSV import presets (see import-mapping.js — saved column mappings)
    'maermin_import_presets',
    // German fund taxation + tax settings (tax-settings.js, tax-calculation-
    // engine.js): without these a restore silently lost fund types, recorded
    // Vorabpauschale, church tax, manual overrides and the user's tax settings.
    'maermin_fund_types',
    'maermin_vap_records',
    'maermin_kirchensteuer',
    'maermin_tax_overrides',
    'maermin_tax_settings',
    'maermin_basiszins_overrides',
    // ongoing-cost (TER) overrides + risk-monitor thresholds
    'maermin_ter_overrides',
    'maermin_risk_monitor',
    // fund holdings files the user imported for the look-through (P5-2.3)
    'maermin_fund_holdings',
    // classification trees with their assigned holdings (P5-2.10)
    'maermin_taxonomies',
    // employee equity (PLAN-EQUITY): plans, grants, events and the income timeline
    'maermin_equity',
    'maermin_income',
    // deleted auto-dividends (so a restore doesn't re-book them)
    'maermin_div_skipped',
    // daily EUR rates of the non-EUR/USD currencies traded (fx-history.js): with
    // them a restored vault costs CHF/GBP trades at the rate of their date offline
    'maermin_fx_currencies',
    // daily close history per holding (close-history.js): re-fetchable, but with
    // it a restored vault shows TWR / risk figures offline and right away
    'maermin_close_history',
    'theme',
    'currency',
    'privacyMode',
    'maermin_language',
    // Simple/Advanced navigation mode (nav-model.js)
    'maermin_ui_mode',
    // returns and dividends gross or net of taxes and fees (prefs-store.js, P5-2.5)
    'maermin_gross_net',
    // region of the consumer prices for real returns (prefs-store.js, P5-2.9)
    'maermin_hicp_geo',
    // use the shared price service without an own Worker (prefs-store.js, P5-3.1)
    'maermin_shared_prices',
    // deleted records kept 30 days for restore (trash.js)
    'maermin_trash',
    // import runs for 'Undo this import' (import-runs.js)
    'maermin_import_log',
    // Freistellungsaufträge per broker (fsa.js)
    'maermin_fsa',
    // portfolios at brokers without German withholding (anlage-kap.js)
    'maermin_kap_foreign'
  ];

  // How the app looks, not what it calculates: an encrypted restore keeps the
  // device's own choice when the backup has none (storage.js).
  var DISPLAY_KEYS = ['theme', 'currency', 'privacyMode', 'maermin_language', 'maermin_ui_mode', 'maermin_dashboard_layout'];

  function defaultStore() {
    return (typeof localStorage !== 'undefined') ? localStorage : null;
  }

  // Build a backup object from a Storage-like source. `opts.overlay` lets the
  // caller inject already-current values (e.g. live React state that can be a
  // tick ahead of localStorage), keyed by storage key → raw JSON string.
  function snapshot(opts) {
    opts = opts || {};
    var src = opts.storage || defaultStore();
    var overlay = opts.overlay || {};
    var store = {};
    KEYS.forEach(function (key) {
      // An explicit overlay value always wins (even '' / 'null' strings).
      if (Object.prototype.hasOwnProperty.call(overlay, key)) {
        if (typeof overlay[key] === 'string') store[key] = overlay[key];
        return;
      }
      if (!src) return;
      try {
        var raw = src.getItem(key);
        if (raw !== null && raw !== undefined) store[key] = raw;
      } catch (e) { /* skip an unreadable key, keep backing up the rest */ }
    });
    return {
      format: FORMAT,
      version: VERSION,
      timestamp: new Date().toISOString(),
      store: store
    };
  }

  var SCHEMA_VERSION_KEY = 'maermin_schema_version'; // migrations.js VERSION_KEY

  function isFullBackup(obj) {
    return !!(obj && typeof obj === 'object' && obj.store && typeof obj.store === 'object');
  }

  // Restore a backup object into a Storage-like target. Only whitelisted keys
  // are written and values must be strings, so a tampered/foreign file cannot
  // inject arbitrary keys. Keys absent from the backup are left untouched (so a
  // restore never wipes e.g. the user's apiKeys). Returns the count restored;
  // throws on a malformed backup so the caller can surface an error.
  function restore(backup, opts) {
    if (!isFullBackup(backup)) throw new Error('bad-backup: missing store');
    opts = opts || {};
    var dst = opts.storage || defaultStore();
    if (!dst) throw new Error('bad-backup: no storage target');
    var restored = 0;
    var Vs = !opts.storage && typeof window !== 'undefined' && window.MaerminStorage;
    Object.keys(backup.store).forEach(function (key) {
      if (KEYS.indexOf(key) === -1) return; // ignore unknown / legacy keys
      var val = backup.store[key];
      if (typeof val !== 'string') return;
      if (Vs && Vs.releaseDamaged) Vs.releaseDamaged(key); // the backup replaces a record that cannot be read
      try { dst.setItem(key, val); restored++; } catch (e) { /* keep going */ }
    });
    // The restored data may be older than this device's schema: start the
    // schema over so every (idempotent) migration runs on it at the next load,
    // behind the pre-migration copy (AUDIT BUG-023). Kept the device's version
    // before, so an old backup's rows never got ids, categories etc.
    if (restored > 0) { try { dst.setItem(SCHEMA_VERSION_KEY, '0'); } catch (e) { /* non-fatal */ } }
    return restored;
  }

  // What a restore would write, for the confirmation shown before it:
  // { timestamp, transactionCount (null when unreadable), keyCount }.
  function summary(backup) {
    var store = (backup && backup.store && typeof backup.store === 'object') ? backup.store : {};
    var count = null;
    try {
      var txs = JSON.parse(store.transactions);
      if (Array.isArray(txs)) count = txs.length;
    } catch (e) { count = null; }
    var keyCount = Object.keys(store).filter(function (k) { return KEYS.indexOf(k) > -1 && typeof store[k] === 'string'; }).length;
    return { timestamp: (backup && typeof backup.timestamp === 'string') ? backup.timestamp : null, transactionCount: count, keyCount: keyCount };
  }

  var api = {
    FORMAT: FORMAT,
    VERSION: VERSION,
    KEYS: KEYS,
    DISPLAY_KEYS: DISPLAY_KEYS,
    snapshot: snapshot,
    isFullBackup: isFullBackup,
    restore: restore,
    summary: summary
  };

  if (typeof window !== 'undefined') window.MaerminBackup = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
