// ============================================================================
// MAERMIN — Encrypted Storage  (window.MaerminStorage)
// ----------------------------------------------------------------------------
// Epic 4 "encrypted local database" + the local half of Epic 1 (sync blob).
//
// The app reads/writes localStorage directly in hundreds of places across
// renderer.js + features*.js. To encrypt data AT REST without touching every
// call site, this module transparently re-routes a fixed set of SENSITIVE keys:
//
//   - At rest: only ONE ciphertext blob  localStorage["maermin_vault_data"]
//     (AES-256-GCM via MaerminVault). The individual plaintext keys are removed.
//   - While unlocked: their plaintext lives in an in-memory Map. A thin shim on
//     Storage.prototype.getItem/setItem/removeItem serves those keys from memory
//     (synchronously, as the app expects) and re-encrypts the blob on a debounce.
//   - On lock: the in-memory plaintext is wiped (the shim then returns null until
//     re-hydrated), so a locked/closed app exposes only ciphertext.
//
// SAFETY (this migrates real financial data, so it is defensive + reversible):
//   - Default is OFF. Nothing changes until enableAtRest() is called.
//   - Before the first migration it writes a full PLAINTEXT backup to
//     localStorage["maermin_preenc_backup"] so the move is reversible.
//   - If the vault is locked or a decrypt fails, it FALLS BACK to native
//     storage and never deletes plaintext — fail-safe, never lose data.
//   - disableAtRest() restores individual plaintext keys and removes the blob.
//
// Requires crypto-vault.js loaded first. UI-free.
// ============================================================================
(function () {
  'use strict';

  var Vault = (typeof window !== 'undefined') && window.MaerminVault;

  var BLOB_KEY    = 'maermin_vault_data';
  var BACKUP_KEY  = 'maermin_preenc_backup';
  var ATREST_FLAG = 'maermin_vault_atrest';   // plaintext '1' marker so we know to hydrate on next load

  // Keys whose VALUES are user financial data and must be encrypted at rest.
  // (Derived from the real localStorage usage across the codebase.) UI prefs
  // like theme/currency/privacyMode are intentionally NOT here — non-sensitive
  // and sometimes read before unlock.
  var SENSITIVE_KEYS = [
    'transactions',
    'priceHistory',
    'apiKeys',
    'investmentGoals',
    'maermin_active_portfolio',
    'maermin_portfolios',
    'maermin_networth_accounts',
    'maermin_journal',
    'maermin_notes',
    'maermin_savings_plans',
    'maermin_targets',
    'maermin_watchlist',
    'maermin_alerts',
    'maermin_divevents',
    'maermin_fire_settings',
    // German fund taxation: the fund-type map reveals held symbols, the
    // Vorabpauschale records hold EUR amounts per year, the church-tax rate
    // reveals a religious affiliation.
    'maermin_fund_types',
    'maermin_vap_records',
    'maermin_kirchensteuer',
    // Per-position manual taxable overrides reveal held symbols + amounts.
    // (The global tax settings maermin_tax_settings are rates/flags only and
    // intentionally NOT sensitive.)
    'maermin_tax_overrides',
    // Sync change log (tombstones/edit stamps) — reveals transaction ids.
    'maermin_tx_meta',
    // Deleted auto-dividend markers (symbol|date|portfolio).
    'maermin_div_skipped',
    // v10+ user data stores. These were plaintext at rest AND therefore never
    // synced (the sync snapshot is the sensitive set). Existing plaintext is
    // adopted into the encrypted store on the next unlock (adoptPlaintext()).
    'maermin_real_assets',        // property values, financing
    'maermin_snapshots',          // daily total-wealth history
    'maermin_interest_ledger',    // interest bookings (amounts)
    'maermin_tags',               // held symbols
    'maermin_rules',              // symbols + price/weight thresholds
    'maermin_rebalance_targets',  // allocation targets
    'maermin_rebalance_prefs',    // never-sell holdings (symbols) + tolerance bands (P4-4)
    'maermin_chart_prefs',        // Charts view: names the last symbol (CH-3a)
    'maermin_chart_drawings',     // Charts view: drawings per symbol, with notes (CH-4)
    'maermin_corporate_actions',  // held symbols + splits
    'maermin_corporate_events',   // symbol / ISIN changes, mergers, spin-offs of held symbols (P5-3.10)
    'maermin_loss_carry',         // opening loss carry-forward balances per year and pot (P5-4.1)
    'maermin_tax_certs',          // the banks' annual tax certificates: income, losses, taxes withheld (P5-4.7)
    'maermin_at_funds',           // Austrian fund settings: held fund symbols, reported fund income (P5-4.9)
    'maermin_ch_settings',        // Swiss settings: other income, debt answer, accumulating funds' income (P5-4.10)
    'maermin_us_retirement',      // US retirement accounts: account types, birth year, MAGI, employer money (P5-4.11)
    'maermin_push',               // web push on this device: subscription, relay box and token, options (P5-5.1; device-local, not synced or backed up)
    'maermin_budget',             // budget and spending: bank bookings, categories, rules, budgets (P5-5.3)
    'maermin_webdav',             // WebDAV sync login: folder, user, app password (P5-5.6; device-local, not synced or backed up)
    'maermin_import_presets',     // broker column mappings
    'maermin_exchange_sync',      // exchange connection metadata
    'maermin_reconcile',          // which portfolio each bank account is compared with (reconcile.js, P5-3.7)
    'maermin_wallets',            // watched public crypto addresses and their last balances (crypto-wallets.js, P5-3.6)
    'maermin_aggregators',        // GoCardless / SnapTrade connection metadata and last balances (aggregators.js, P5-3.5); the keys themselves are vault-encrypted apart, never synced
    'maermin_bonds',              // bond terms and manual quotes of held bonds (bonds.js, P5-3.9)
    'maermin_bank_sync',          // FinTS bank connections: bank code, login name if kept, last balances and depot (bank-sync.js, P5-3.4); never PIN or TAN
    'maermin_custom_categories',
    'maermin_trash',              // deleted records (transactions, plans, accounts …) for 30 days
    'maermin_import_log',         // import runs: source, time, row count (import-runs.js)
    'maermin_fsa',                // Freistellungsaufträge: broker names + amounts
    'maermin_ter_overrides',      // held fund symbols
    'maermin_fund_holdings',      // imported fund holdings files per held fund (fund-holdings-import.js, P5-2.3)
    'maermin_taxonomies',         // classification trees and the held symbols assigned to them (taxonomies.js, P5-2.10)
    'maermin_equity',             // employee equity plans, grants, tranches, vest and purchase events (equity-model.js, PLAN-EQUITY)
    'maermin_income',             // salary and one-off income for ESPP contributions (equity-model.js); never sent anywhere in plaintext
    'maermin_tax_owner',          // taxpayer name + TAX ID
    'maermin_fmp_api_key',        // legacy: FMP integration removed; kept so an old stored key stays encrypted
    'maermin_fx_currencies',      // daily EUR rates of the currencies traded (fx-history.js): which, and since when; device-local, not synced
    'maermin_sync_base',          // per-key sync merge base (hashes of the above)
    'maermin_close_history',      // daily closes per held symbol (close-history.js); device-local cache, not synced
    // Market-data caches keyed by held symbols. Device-local, not synced
    // (sync-engine LOCAL_ONLY_KEYS); older plaintext is adopted on unlock.
    'maermin_price_meta',         // per-symbol fetch times (data-quality.js)
    'maermin_equity_meta_cache',  // sector/country per symbol (equity-metadata.js)
    'maermin_dividend_cache',     // dividend data per symbol (dividend-data-service.js)
    'maermin_marketcap_cache',    // market cap per symbol (market-cap.js)
    'maermin_symbol_suffix',      // resolved exchange suffixes (renderer.js)
    'maermin_div_notified',       // dividend reminders sent, symbol@date (dividend-reminder.js)
    'maermin_no_listing',         // symbols with no listing, skipped for 6 h (close-history.js); typed holding names
    // The sync destination: the Worker URL or the WebDAV folder (server host
    // and account name). Device-local, not synced or backed up.
    'maermin_sync_config'
  ];
  var sensitiveSet = {};
  SENSITIVE_KEYS.forEach(function (k) { sensitiveSet[k] = true; });

  // Infra keys that must always stay native plaintext (never rerouted).
  var SCHEMA_VERSION_KEY = 'maermin_schema_version'; // migrations.js VERSION_KEY
  var INFRA_KEYS = {};
  [BLOB_KEY, BACKUP_KEY, ATREST_FLAG, 'maermin_auth_session',
   (Vault && Vault.META_KEY) || 'maermin_vault_meta'].forEach(function (k) { INFRA_KEYS[k] = true; });

  function isSensitive(key) { return !!sensitiveSet[key] && !INFRA_KEYS[key]; }

  // ---- in-memory plaintext store -------------------------------------------
  var mem = null;             // null = not hydrated; object = unlocked plaintext map
  var installed = false;
  var nativeGet, nativeSet, nativeRemove;

  // v12 per-key (IndexedDB only): dirty-key tracking so persist re-encrypts and
  // writes ONLY the keys that changed instead of the whole blob, and a name→
  // random-recordId map (the "manifest") so at rest there is one small encrypted
  // record per sensitive key. Key NAMES never appear in plaintext (the manifest
  // itself is AES-GCM encrypted and record ids are random) — preserving the
  // zero-knowledge property that even key names like maermin_kirchensteuer leak
  // nothing at rest. All of this is inert without IndexedDB (Node → blob path).
  var dirty = {};             // { sensitiveKey: true } since the last persist
  var _manifest = null;       // { name: recordId } | null = not loaded
  var _migrateBlobPending = false; // true → an old monolithic blob to delete after first per-key write

  function isEnabled() {
    try { return localStorage.getItem(ATREST_FLAG) === '1'; } catch (e) { return false; }
  }

  // ---- shim ----------------------------------------------------------------
  function installShim() {
    if (installed || typeof Storage === 'undefined') return;
    nativeGet    = Storage.prototype.getItem;
    nativeSet    = Storage.prototype.setItem;
    nativeRemove = Storage.prototype.removeItem;
    var ls = window.localStorage;

    Storage.prototype.getItem = function (key) {
      if (this === ls && mem && isSensitive(key)) {
        return Object.prototype.hasOwnProperty.call(mem, key) ? mem[key] : null;
      }
      return nativeGet.call(this, key);
    };
    Storage.prototype.setItem = function (key, value) {
      if (this === ls && isSensitive(key)) {
        if (!mem) { if (isEnabled()) return; }  // locked: drop, never persist plaintext
        else {
          mem[key] = String(value);
          dirty[key] = true;
          schedulePersist();
          return;
        }
      }
      return nativeSet.call(this, key, value);
    };
    Storage.prototype.removeItem = function (key) {
      if (this === ls && isSensitive(key)) {
        if (!mem) { if (isEnabled()) return; }
        else {
          delete mem[key];
          dirty[key] = true;
          schedulePersist();
          return;
        }
      }
      return nativeRemove.call(this, key);
    };
    installed = true;
  }

  function uninstallShim() {
    if (!installed) return;
    Storage.prototype.getItem = nativeGet;
    Storage.prototype.setItem = nativeSet;
    Storage.prototype.removeItem = nativeRemove;
    installed = false;
  }

  // ---- persist (debounced, async) ------------------------------------------
  // The delay only collects the writes of one user action; until the save has
  // finished, closing the tab loses the change - so it is short.
  var PERSIST_MS = 40;
  var persistTimer = null;
  var persisting = false;
  var running = Promise.resolve();   // settles with the save under way
  var batch = [];                    // the keys that save writes
  var rotation = Promise.resolve();  // settles with a key rotation under way
  var closing = Promise.resolve();   // settles with the final save of a lock
  function schedulePersist() {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(function () { persist(); }, PERSIST_MS);
  }
  function persist() {
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    if (!mem || !Vault || !Vault.isUnlocked()) return Promise.resolve(false);
    if (persisting || rotating) { schedulePersist(); return Promise.resolve(false); }
    return (running = save(null));
  }
  // Encrypts right away (a lock wipes the key after this call returns) and
  // writes once `after` has settled.
  function save(after) {
    persisting = true;
    var IDB = idbBackend();
    var p = IDB
      ? persistPerKey(IDB, after)                            // v12: per-key records
      : Vault.encryptJSON(withoutDamaged(mem), CTX_BLOB).then(function (env) { return Promise.resolve(after).then(function () { return blobSet(env); }); }); // blob (LS)
    return p
      .then(function () { persisting = false; reportSave(true); return true; })
      .catch(function (err) {
        persisting = false;
        // The batch was taken off the dirty list before it failed: mark every
        // key again so the next save retries it, and tell the app (feature 2,
        // audit 2026-10-24: a full or blocked store used to fail silently).
        if (mem) Object.keys(mem).forEach(function (k) { dirty[k] = true; });
        reportSave(false, err);
        return false;
      });
  }
  function reportSave(ok, err) {
    var H = typeof window !== 'undefined' && window.MaerminStorageHealth;
    if (H && typeof H.reportSave === 'function') { try { H.reportSave(ok, err); } catch (e) { /* reporting must not break saving */ } }
  }
  function flush() { return persist(); }
  // flush() starts one save and is refused while another one runs. This one
  // waits for it and goes on until nothing is left to write: resolves true when
  // every change made so far is stored, false when saving keeps failing.
  function settle() {
    var fails = 0;
    var unsaved = function () {
      return !!persistTimer || (idbBackend() && Object.keys(dirty).some(function (n) { return !damaged[n]; }));
    };
    function step() {
      if (!mem) return closing.then(function () { return true; });
      if (persisting) return running.then(step, step);
      if (rotating) return rotation.then(step, step);
      if (!fails && !unsaved()) return Promise.resolve(true);
      return persist().then(function (ok) {
        if (ok) { fails = 0; return step(); }
        if (!Vault || !Vault.isUnlocked() || ++fails >= 3) return false;
        return new Promise(function (r) { setTimeout(r, 50); }).then(step);
      });
    }
    return step();
  }

  // ---- hydrate (unlock → memory) -------------------------------------------
  // Reads the ciphertext blob and decrypts into `mem`, then installs the shim.
  // Fail-safe: any error leaves storage in native mode untouched.
  // Unlocking right after a lock waits for the final save, or it would read
  // the data from before it.
  function hydrate() { return closing.then(readStore); }
  function readStore() {
    if (!Vault || !Vault.isUnlocked()) return Promise.resolve(false);
    damaged = {};
    var IDB = idbBackend();
    if (IDB) {
      // v12: prefer per-key records; fall back to a Phase-1 blob and migrate it.
      return hydratePerKey(IDB).then(function (perKey) {
        if (perKey) {
          mem = perKey; installShim();
          if (_upgradePending) { _upgradePending = false; schedulePersist(); } else dirty = {};
          return true;
        }
        return blobGet().catch(function () { return null; }).then(function (env) {
          if (!env) { mem = {}; _manifest = {}; dirty = {}; installShim(); return true; }
          return Vault.decryptJSON(env, CTX_BLOB).then(function (obj) {
            mem = obj && typeof obj === 'object' ? obj : {};
            _manifest = {}; dirty = {};
            Object.keys(mem).forEach(function (k) { dirty[k] = true; });
            _migrateBlobPending = true;   // first per-key write drops the old blob
            installShim();
            schedulePersist();
            return true;
          }, function () { mem = null; return false; });
        });
      }).catch(function () { mem = null; return false; });
    }
    // No IndexedDB → the localStorage blob path.
    return finishRotationBlob().then(function () { return blobGet(); }).catch(function () { return null; }).then(function (env) {
      if (!env) { mem = {}; installShim(); return true; } // empty vault
      return Vault.decryptJSON(env, CTX_BLOB)
        .then(function (obj) {
          mem = obj && typeof obj === 'object' ? obj : {}; installShim();
          if (Vault.envelopeVersion && Vault.envelopeVersion(env) < 2) schedulePersist(); // rewrite in the current format
          return true;
        })
        .catch(function () { mem = null; return false; }); // fail-safe: stay native
    });
  }

  // ---- blob backend (IndexedDB for large vaults, localStorage fallback) ------
  // The encrypted data blob is the ONE record that grows with the user's data;
  // localStorage's ~5 MB cap is the real scaling ceiling for 10k+ transactions.
  // When IndexedDB (MaerminIDB) is available the blob lives there (no practical
  // size limit) and an existing localStorage blob is migrated on first read.
  // Node / no-IDB → the localStorage path, byte-identical to before, so the
  // at-rest tests are unaffected. All blob I/O goes through blobGet/Set/Del.
  function idbBackend() {
    var IDB = (typeof window !== 'undefined') && window.MaerminIDB;
    return (IDB && typeof IDB.isSupported === 'function' && IDB.isSupported()) ? IDB : null;
  }
  function lsBlobRead() { return (nativeGet || Storage.prototype.getItem).call(window.localStorage, BLOB_KEY); }
  function lsBlobWrite(env) { (nativeSet || Storage.prototype.setItem).call(window.localStorage, BLOB_KEY, env); }
  function lsBlobRemove() { (nativeRemove || Storage.prototype.removeItem).call(window.localStorage, BLOB_KEY); }

  function blobGet() {
    var IDB = idbBackend();
    if (!IDB) return Promise.resolve(lsBlobRead());
    return IDB.get(BLOB_KEY).then(function (v) {
      if (v != null) return v;
      // Transparent migration: an existing localStorage blob moves into IDB once.
      var ls = lsBlobRead();
      if (ls != null) return IDB.set(BLOB_KEY, ls).then(function () { try { lsBlobRemove(); } catch (e) {} return ls; });
      return null;
    }).catch(function () { return lsBlobRead(); }); // IDB read failed → fall back to LS
  }
  function blobSet(env) {
    var IDB = idbBackend();
    if (!IDB) { lsBlobWrite(env); return Promise.resolve(true); }
    return IDB.set(BLOB_KEY, env).then(function () {
      try { lsBlobRemove(); } catch (e) {} // keep a single source of truth
      return true;
    }).catch(function () { lsBlobWrite(env); return true; }); // IDB write failed → LS; when that is full too, the caller must know
  }
  function blobDel() {
    var IDB = idbBackend();
    try { lsBlobRemove(); } catch (e) {}
    if (!IDB) return Promise.resolve(true);
    return IDB.del(BLOB_KEY).then(function () { return true; }, function () { return true; });
  }

  // ---- per-key encrypted records (IndexedDB only) --------------------------
  // One small AES-GCM record per sensitive key instead of one growing blob, so a
  // single edit re-encrypts/writes only that key. The name→id map (manifest) is
  // itself encrypted and record ids are random, so NO key name is exposed at
  // rest. Inert without IndexedDB (Node uses the blob path above).
  var MANIFEST_KEY = 'maermin_vault_manifest'; // IDB key of the encrypted name→id map
  // SEC-007: each record is bound to what it is (AES-GCM associated data), so a
  // record put under another name fails to decrypt. Manifest v2 = every record
  // is in that format; older (v1) records are read until they are rewritten.
  var CTX_BLOB = 'blob', CTX_MANIFEST = 'manifest', CTX_SETTINGS = 'backup-settings';
  function recCtx(name) { return 'rec:' + name; }
  var MANIFEST_V = 2;
  // SEC-017: a key rotation stages the new data next to the old one; the vault
  // meta write is the commit point, and the next unlock finishes (or drops) it.
  var MANIFEST_NEXT = MANIFEST_KEY + ':next', BLOB_NEXT = BLOB_KEY + ':next';
  var rotating = false;
  function recId() {
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      var a = crypto.getRandomValues(new Uint8Array(8)), s = '';
      for (var i = 0; i < a.length; i++) s += ('0' + a[i].toString(16)).slice(-2);
      return s;
    }
    return 'r' + Math.random().toString(16).slice(2, 18);
  }
  function recKey(id) { return 'r:' + id; }
  // Persist only the dirty keys as individual encrypted records + the manifest.
  function persistPerKey(IDB, after) {
    if (!_manifest) _manifest = {};
    // A damaged record is kept as it is (see damagedKeys): never written over.
    var names = Object.keys(dirty).filter(function (n) { return !damaged[n]; });
    var write = function (fn) { return after ? after.then(fn) : fn(); };
    if (!names.length && !_migrateBlobPending) return Promise.resolve(); // nothing to write
    dirty = {}; // capture this batch; writes during the await re-dirty + re-persist
    batch = names;
    var ops = names.map(function (name) {
      if (Object.prototype.hasOwnProperty.call(mem, name)) {
        if (!_manifest[name]) _manifest[name] = recId();
        var rid = _manifest[name];
        return Vault.encrypt(mem[name], recCtx(name)).then(function (env) { return write(function () { return IDB.set(recKey(rid), env); }); });
      }
      var id = _manifest[name];           // removed key → drop its record + entry
      delete _manifest[name];
      return id ? write(function () { return IDB.del(recKey(id)); }) : Promise.resolve();
    });
    // Encrypt the manifest now (same tick as the records) so a lock() right
    // after this call cannot leave the batch without a readable manifest.
    var manifestEnv = Vault.encryptJSON({ v: MANIFEST_V, map: _manifest }, CTX_MANIFEST);
    return Promise.all(ops)
      .then(function () { return manifestEnv; })
      .then(function (env) { return IDB.set(MANIFEST_KEY, env); })
      .then(function () { batch = []; if (_migrateBlobPending) { _migrateBlobPending = false; return blobDel(); } });
  }
  // Records that exist but cannot be decrypted (B-17). The app sees such a key
  // as empty, so its next save would replace the record for good. It stays
  // untouched and out of sync and backups until the user restores a backup or
  // a sync brings the data back (releaseDamaged). The app shows a message.
  var damaged = {};
  function damagedKeys() { return Object.keys(damaged); }
  function releaseDamaged(key) { if (!damaged[key]) return false; delete damaged[key]; return true; }
  function withoutDamaged(obj) {
    if (!damagedKeys().length) return obj;
    var out = Object.assign({}, obj);
    damagedKeys().forEach(function (k) { delete out[k]; });
    return out;
  }
  // Read mem from the per-key records; resolves null when there is no manifest
  // yet (caller then tries the Phase-1 blob).
  function hydratePerKey(IDB) {
    return finishRotationIdb(IDB).then(function () { return IDB.get(MANIFEST_KEY); }).then(function (menv) {
      if (!menv) return null;
      return Vault.decryptJSON(menv, CTX_MANIFEST).then(function (obj) {
        var map = (obj && obj.map) || {};
        var strict = obj && obj.v >= MANIFEST_V;
        return Promise.all(Object.keys(map).map(function (name) {
          return IDB.get(recKey(map[name])).then(function (env) {
            if (!env) return null;
            return Vault.decrypt(env, recCtx(name), { strict: strict }).then(function (plain) { return { name: name, value: plain }; }, function () { damaged[name] = true; return null; });
          });
        })).then(function (rows) {
          var out = {};
          rows.forEach(function (r) { if (r) out[r.name] = r.value; });
          _manifest = map;
          // An older store: rewrite every record (and the manifest) in the
          // current format on the next save.
          if (!strict) { Object.keys(out).forEach(function (k) { dirty[k] = true; }); _upgradePending = true; }
          return out;
        });
      }, function () { throw new Error('manifest-undecryptable'); }); // never fall back to an empty vault
    });
  }
  var _upgradePending = false;
  // A staged rotation (SEC-017) the last session did not finish: if the staged
  // manifest opens with the current key, the rotation was committed - make it
  // the manifest. If not, it was never committed - drop it.
  function finishRotationIdb(IDB) {
    return IDB.get(MANIFEST_NEXT).then(function (next) {
      if (!next) return;
      return Vault.decryptJSON(next, CTX_MANIFEST).then(
        function () { return IDB.set(MANIFEST_KEY, next).then(function () { return IDB.del(MANIFEST_NEXT); }); },
        function () { return IDB.del(MANIFEST_NEXT); });
    }, function () {});
  }
  function finishRotationBlob() {
    var next = (nativeGet || Storage.prototype.getItem).call(window.localStorage, BLOB_NEXT);
    if (!next) return Promise.resolve();
    var drop = function () { try { (nativeRemove || Storage.prototype.removeItem).call(window.localStorage, BLOB_NEXT); } catch (e) {} };
    return Vault.decryptJSON(next, CTX_BLOB).then(
      function () { lsBlobWrite(next); drop(); },
      function () { drop(); });
  }
  // Remove every per-key record + the manifest (disable / restore).
  function perKeyClear(IDB) {
    if (!_manifest) return Promise.resolve();
    var ops = Object.keys(_manifest).map(function (n) { return IDB.del(recKey(_manifest[n])); });
    ops.push(IDB.del(MANIFEST_KEY));
    _manifest = {};
    return Promise.all(ops).then(function () {});
  }

  // ---- enable / migrate ----------------------------------------------------
  // First-time turn-on: snapshot plaintext → backup, load into memory, write the
  // encrypted blob, then remove the individual plaintext keys. Reversible.
  function enableAtRest() {
    if (!Vault || !Vault.isUnlocked()) return Promise.reject(new Error('locked'));
    var ls = window.localStorage;
    var snapshot = {};
    SENSITIVE_KEYS.forEach(function (k) {
      var v = (nativeGet || Storage.prototype.getItem).call(ls, k);
      if (v !== null && v !== undefined) snapshot[k] = v;
    });
    // 1) plaintext backup (reversibility) — only if not already backed up.
    try {
      if (!(nativeGet || Storage.prototype.getItem).call(ls, BACKUP_KEY)) {
        (nativeSet || Storage.prototype.setItem).call(ls, BACKUP_KEY,
          JSON.stringify({ at: Date.now(), data: snapshot }));
      }
    } catch (e) { /* backup best-effort; continue */ }

    mem = {};
    Object.keys(snapshot).forEach(function (k) { mem[k] = snapshot[k]; });

    // 2) write encrypted data (per-key records when IndexedDB is available, else
    //    one blob), then 3) remove plaintext originals, 4) install shim.
    var IDB = idbBackend();
    var writeP;
    if (IDB) {
      _manifest = {}; dirty = {};
      Object.keys(mem).forEach(function (k) { dirty[k] = true; });
      writeP = persistPerKey(IDB).then(function () { return blobDel(); }); // no stale blob
    } else {
      writeP = Vault.encryptJSON(mem, CTX_BLOB).then(function (env) { return blobSet(env); });
    }
    return writeP.then(function () {
      SENSITIVE_KEYS.forEach(function (k) {
        (nativeRemove || Storage.prototype.removeItem).call(ls, k);
      });
      (nativeSet || Storage.prototype.setItem).call(ls, ATREST_FLAG, '1');
      // The ciphertext is durable now; a plaintext copy would defeat at-rest encryption.
      (nativeRemove || Storage.prototype.removeItem).call(ls, BACKUP_KEY);
      installShim();
      return true;
    });
  }

  // Turn off: write current plaintext back as individual keys, drop the blob.
  function disableAtRest() {
    if (damagedKeys().length) return Promise.reject(new Error('damaged-data')); // would delete the records
    var ls = window.localStorage;
    if (mem) {
      uninstallShim();
      Object.keys(mem).forEach(function (k) {
        if (isSensitive(k)) Storage.prototype.setItem.call(ls, k, mem[k]);
      });
    }
    Storage.prototype.removeItem.call(ls, ATREST_FLAG);
    mem = null;
    var IDB = idbBackend();
    var clearP = IDB ? perKeyClear(IDB) : Promise.resolve();
    return Promise.all([clearP, blobDel()]).then(function () { dirty = {}; return true; });
  }

  // Called by auth.js right after a successful unlock. If at-rest was previously
  // enabled, hydrate + install the shim so the app reads decrypted data.
  function resume() {
    if (!isEnabled()) return Promise.resolve(false);
    return hydrate().then(function (ok) {
      // Remove plaintext backups left behind by earlier versions.
      if (ok) { try { (nativeRemove || Storage.prototype.removeItem).call(window.localStorage, BACKUP_KEY); } catch (e) {} }
      if (ok) adoptPlaintext();
      return ok;
    });
  }

  // Keys added to SENSITIVE_KEYS after a vault was encrypted still sit in
  // native plaintext. Once the shim serves sensitive keys from memory that
  // data would look LOST (getItem -> null), so on every unlock any sensitive
  // key missing from the decrypted set is moved in: copied into memory,
  // persisted encrypted, then the plaintext original is removed. Idempotent.
  function adoptPlaintext() {
    if (!mem || typeof window === 'undefined') return 0;
    var ls = window.localStorage, moved = [];
    Object.keys(sensitiveSet).forEach(function (k) {
      if (!isSensitive(k)) return;
      var v = (nativeGet || Storage.prototype.getItem).call(ls, k);
      if (v === null || v === undefined || damaged[k]) return;
      if (Object.prototype.hasOwnProperty.call(mem, k)) {
        // Already encrypted (this runs right after hydrate, so memory holds the
        // durable ciphertext's contents): the plaintext is a stale leftover
        // from an earlier, interrupted adoption - drop it.
        try { (nativeRemove || Storage.prototype.removeItem).call(ls, k); } catch (e) {}
        return;
      }
      mem[k] = String(v);
      dirty[k] = true;
      moved.push(k);
    });
    if (!moved.length) return 0;
    persist().then(function (okPersist) {
      if (!okPersist) return; // keep plaintext until the ciphertext is durable
      moved.forEach(function (k) { try { (nativeRemove || Storage.prototype.removeItem).call(ls, k); } catch (e) {} });
    });
    return moved.length;
  }

  // Wipe in-memory plaintext (called from the vault's onLock).
  function onLock() {
    // Final save so the latest session writes are encrypted. While another save
    // or a key rotation is running, this one encrypts now (the key is wiped next)
    // and writes after it - including the keys of that save, should it fail.
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    var p;
    if (mem && Vault && Vault.isUnlocked() && (persisting || rotating)) {
      if (persisting) batch.forEach(function (k) { dirty[k] = true; });
      var idle = function () {};
      p = save(Promise.all([running.then(idle, idle), rotation.then(idle, idle)]));
    } else p = persist();
    mem = null;
    closing = p.then(function () {}, function () {});
    return p;
  }

  // SEC-017: re-encrypt the whole store under a NEW data key (see
  // MaerminVault.prepareRotation). Crash-safe in this order:
  //   1. the data under the new key is STAGED next to the current data
  //      (per-key: new random record ids + MANIFEST_NEXT; blob: BLOB_NEXT);
  //   2. handle.commit() writes the vault meta - the one commit point;
  //   3. the staged copy becomes the current one, old records are deleted.
  // A crash before 2 leaves the old vault (the staged copy is dropped on the
  // next unlock); a crash after 2 is finished on the next unlock (hydrate).
  // Edits made meanwhile stay dirty and are saved under the new key after.
  // Resolves with the handle (already committed).
  function rekey(handle) {
    if (!handle || typeof handle.commit !== 'function') return Promise.reject(new Error('no-rotation'));
    if (damagedKeys().length) return Promise.reject(new Error('damaged-data')); // the old records are deleted at the end
    return replaceStore(handle, function () { return mem ? Object.assign({}, mem) : null; }, function () {
      if (Object.keys(dirty).length) schedulePersist();
    });
  }
  // The staged write used by rekey() and an encrypted restore: `source()` gives
  // the data to store under the handle's key, `committed()` runs in the same
  // tick as the commit. Fails without a trace before the commit point.
  function replaceStore(handle, source, finished, committed) {
    var wait = function () { return persisting ? new Promise(function (r) { setTimeout(r, 50); }).then(wait) : Promise.resolve(); };
    return (rotation = wait().then(function () {
      rotating = true;
      var IDB = idbBackend();
      var snapshot = source();
      var staged, newMap = {}, done = false;
      if (snapshot && IDB) {
        staged = Promise.all(Object.keys(snapshot).map(function (name) {
          var id = recId(); newMap[name] = id;
          return handle.encrypt(snapshot[name], recCtx(name)).then(function (env) { return IDB.set(recKey(id), env); });
        })).then(function () { return handle.encryptJSON({ v: MANIFEST_V, map: newMap }, CTX_MANIFEST); })
          .then(function (env) { return IDB.set(MANIFEST_NEXT, env).then(function () { return { kind: 'idb', map: newMap, env: env }; }); });
      } else if (snapshot) {
        staged = handle.encryptJSON(snapshot, CTX_BLOB).then(function (env) {
          (nativeSet || Storage.prototype.setItem).call(window.localStorage, BLOB_NEXT, env);
          return { kind: 'blob', env: env };
        });
      } else staged = Promise.resolve({ kind: 'none' });
      return staged.then(function (st) {
        handle.commit();                                   // <- commit point
        done = true;
        var oldMap = _manifest || {};
        if (st.kind === 'idb') _manifest = st.map;         // a lock from here on saves under the new ids
        if (committed) committed();
        var after;
        if (st.kind === 'idb') {
          after = IDB.set(MANIFEST_KEY, st.env).then(function () { return IDB.del(MANIFEST_NEXT); }).then(function () {
            return Promise.all(Object.keys(oldMap).map(function (n) { return IDB.del(recKey(oldMap[n])); }));
          }).then(function () { return blobDel(); });
        } else if (st.kind === 'blob') {
          lsBlobWrite(st.env);
          try { (nativeRemove || Storage.prototype.removeItem).call(window.localStorage, BLOB_NEXT); } catch (e) {}
          after = Promise.resolve();
        } else after = Promise.resolve();
        return after.then(function () {
          rotating = false;
          finished();
          return handle;
        });
      }).catch(function (e) {
        rotating = false;
        if (!done && committed) { // a restore: free the space now (a rotation leaves its copy to the next unlock)
          if (IDB) Object.keys(newMap).map(function (n) { return recKey(newMap[n]); }).concat(MANIFEST_NEXT).forEach(function (k) { IDB.del(k).catch(function () {}); });
          else { try { (nativeRemove || Storage.prototype.removeItem).call(window.localStorage, BLOB_NEXT); } catch (x) {} }
        }
        throw e;
      });
    }));
  }

  // Export the current decrypted snapshot (for sync-engine.js to wrap+upload).
  function snapshotPlaintext() {
    if (mem) {
      var copy = {};
      Object.keys(mem).forEach(function (k) { if (!damaged[k]) copy[k] = mem[k]; });
      return copy;
    }
    // at-rest off: read native plaintext
    var out = {};
    SENSITIVE_KEYS.forEach(function (k) {
      var v = Storage.prototype.getItem.call(window.localStorage, k);
      if (v !== null && v !== undefined) out[k] = v;
    });
    return out;
  }

  // Restore the backup (manual recovery path).
  function restoreBackup() {
    var ls = window.localStorage;
    var raw = Storage.prototype.getItem.call(ls, BACKUP_KEY);
    if (!raw) return false;
    try {
      var b = JSON.parse(raw);
      uninstallShim(); mem = null;
      Object.keys(b.data || {}).forEach(function (k) {
        Storage.prototype.setItem.call(ls, k, b.data[k]);
      });
      var IDB = idbBackend();
      if (IDB) perKeyClear(IDB);   // drop per-key records + manifest (best-effort)
      blobDel();                   // and the blob from whichever backend holds it
      Storage.prototype.removeItem.call(ls, ATREST_FLAG);
      dirty = {};
      return true;
    } catch (e) { return false; }
  }

  // ---- portable encrypted backup (disaster recovery) -----------------------
  // The vault has no password recovery by design; if the browser store is wiped
  // and there is no backup, data is lost. These produce/restore a SELF-CONTAINED
  // encrypted backup file = { vault meta, AES-256-GCM data blob }. It stays
  // zero-knowledge: the file is useless without the password, and can be
  // restored on any device. Pair with the plaintext data export in
  // import-export-engine.js for a non-encrypted escape hatch.
  function metaKeyName() { return (Vault && Vault.META_KEY) || 'maermin_vault_meta'; }

  // Settings are not financial data and stay plaintext on the device, but tax
  // country, tax settings and the like decide what the figures say. The backup
  // carries them in an encrypted part of its own (`settings`, optional): files
  // without it, and app versions that do not know it, work as before. Which keys
  // these are follows from the full backup's list (backup-engine.js).
  function settingKeys() {
    var B = window.MaerminBackup;
    return ((B && B.KEYS) || []).filter(function (k) { return !isSensitive(k) && !INFRA_KEYS[k]; });
  }
  function readSettings() {
    var out = {};
    settingKeys().forEach(function (k) {
      var v = (nativeGet || Storage.prototype.getItem).call(window.localStorage, k);
      if (v !== null && v !== undefined) out[k] = v;
    });
    return out;
  }
  // keep: the device's settings win, only missing ones are added. Otherwise a
  // setting the backup does not have goes back to its default, except display.
  function writeSettings(settings, keep) {
    var ls = window.localStorage, display = (window.MaerminBackup && window.MaerminBackup.DISPLAY_KEYS) || [];
    settingKeys().forEach(function (k) {
      var has = typeof settings[k] === 'string';
      try {
        if (has && !(keep && (nativeGet || Storage.prototype.getItem).call(ls, k) !== null)) (nativeSet || Storage.prototype.setItem).call(ls, k, settings[k]);
        else if (!has && !keep && display.indexOf(k) === -1) (nativeRemove || Storage.prototype.removeItem).call(ls, k);
      } catch (e) { /* the bookings are restored; keep going */ }
    });
  }

  function exportEncryptedBackup() {
    var ls = window.localStorage;
    var metaRaw = (nativeGet || Storage.prototype.getItem).call(ls, metaKeyName());
    if (!metaRaw) return Promise.reject(new Error('no-vault'));
    return blobGet().then(function (existingBlob) {
      var blobP;
      // the data as it is now; a stored blob can be older than the last change
      if (Vault && Vault.isUnlocked() && (mem || !isEnabled())) blobP = Vault.encryptJSON(snapshotPlaintext(), CTX_BLOB);
      else if (existingBlob) blobP = Promise.resolve(existingBlob);
      else return Promise.reject(new Error('locked'));
      return blobP.then(function (blob) {
        var meta;
        try { meta = JSON.parse(metaRaw); } catch (e) { meta = null; }
        var out = { format: 'maermin-vault-backup', v: 1, exportedAt: Date.now(), meta: meta, blob: blob };
        if (!Vault || !Vault.isUnlocked() || !settingKeys().length) return out; // locked: no key to encrypt them with
        return Vault.encryptJSON(readSettings(), CTX_SETTINGS).then(function (env) { out.settings = env; return out; });
      });
    });
  }

  function backupProblem(obj) {
    if (!obj || obj.format !== 'maermin-vault-backup' || !obj.meta || typeof obj.blob !== 'string') return true;
    // SEC-004: only a meta the vault can safely use replaces the current one.
    if (Vault && Vault.validateMeta && !Vault.validateMeta(obj.meta).ok) return true;
    return !Vault || !Vault.envelopeVersion || !Vault.envelopeVersion(obj.blob);
  }

  // Open a backup file with its password or recovery code. Changes nothing.
  // Resolves { exportedAt, data (storage key -> string), settings (the same, or
  // null when the file has none or they cannot be read: settingsDamaged),
  // handle }; rejects 'bad-backup' or 'bad-password'.
  function openEncryptedBackup(obj, secret) {
    if (backupProblem(obj)) return Promise.reject(new Error('bad-backup'));
    return Vault.openMeta(obj.meta, secret).then(function (handle) {
      return handle.decryptJSON(obj.blob, CTX_BLOB).then(function (data) {
        if (!data || typeof data !== 'object') throw new Error('bad-backup');
        var res = { exportedAt: obj.exportedAt, data: data, settings: null, settingsDamaged: false, handle: handle };
        if (obj.settings === undefined) return res;
        // damaged settings must not keep the bookings from being restored
        return Promise.resolve().then(function () { return handle.decryptJSON(obj.settings, CTX_SETTINGS); }).then(function (st) {
          if (st && typeof st === 'object') res.settings = st; else res.settingsDamaged = true;
          return res;
        }, function () { res.settingsDamaged = true; return res; });
      }, function () { throw new Error('bad-backup'); });
    });
  }

  // Replace this device's vault by a backup. With `secret` (the backup's password
  // or recovery code; the app always asks for it) the backup is opened first and
  // written with the staged write of the key rotation: until its commit point the
  // current vault stays as it is, whatever fails. Afterwards this page holds no
  // data and saves nothing: reload.
  // Older data goes through the (idempotent) migrations again at the next start.
  // opts.keepSettings: settings of this device win over the backup's.
  function importEncryptedBackup(obj, secret, opts) {
    if (backupProblem(obj)) return Promise.reject(new Error('bad-backup'));
    var ls = window.localStorage;
    var native = function (k, v) { (nativeSet || Storage.prototype.setItem).call(ls, k, v); };
    var switched = function () {
      native(ATREST_FLAG, '1');
      try { native(SCHEMA_VERSION_KEY, '0'); } catch (e) { /* the migrations can run later */ }
      installShim();           // with no data in memory it drops every write of this page
      mem = null; dirty = {}; damaged = {}; batch = [];
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
      // Unencrypted data of this device (encryption at rest was off) is replaced too.
      SENSITIVE_KEYS.forEach(function (k) { try { (nativeRemove || Storage.prototype.removeItem).call(ls, k); } catch (e) {} });
    };
    if (secret !== undefined) {
      return openEncryptedBackup(obj, secret).then(function (b) {
        var data = {};
        Object.keys(b.data).forEach(function (k) { if (isSensitive(k) && typeof b.data[k] === 'string') data[k] = b.data[k]; });
        return replaceStore(b.handle, function () { return data; }, function () {}, function () {
          switched();
          if (b.settings) writeSettings(b.settings, !!(opts && opts.keepSettings));
        });
      }).then(function () { return true; });
    }
    // Without a password the file cannot be checked. The new data is stored
    // first; when that fails nothing was replaced.
    return settle().then(function () { return blobSet(obj.blob); }).then(function () {
      native(metaKeyName(), JSON.stringify(obj.meta));
      switched();
      // Drop the per-key manifest so the next unlock reads THIS blob (which then
      // moves to fresh per-key records). Old records are encrypted and unreferenced.
      _manifest = null;
      var IDB = idbBackend();
      return IDB ? IDB.del(MANIFEST_KEY).then(function () {}, function () {}) : undefined;
    }).then(function () { return true; });
  }

  // Best-effort flush when the tab is hidden/closed.
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') flush();
    });
    window.addEventListener('pagehide', function () { flush(); });
    window.addEventListener('beforeunload', function () { flush(); }); // a head start on pagehide
  }

  // Wire the vault's auto-lock to wipe memory.
  if (Vault && typeof Vault.onLock === 'function') Vault.onLock(onLock);

  var api = {
    SENSITIVE_KEYS: SENSITIVE_KEYS,
    isSensitive: isSensitive,
    adoptPlaintext: adoptPlaintext,
    isEnabled: isEnabled,
    enableAtRest: enableAtRest,
    disableAtRest: disableAtRest,
    resume: resume,
    hydrate: hydrate,
    persist: persist,
    flush: flush,
    settle: settle,
    rekey: rekey,
    damagedKeys: damagedKeys,
    releaseDamaged: releaseDamaged,
    onLock: onLock,
    snapshotPlaintext: snapshotPlaintext,
    restoreBackup: restoreBackup,
    exportEncryptedBackup: exportEncryptedBackup,
    openEncryptedBackup: openEncryptedBackup,
    importEncryptedBackup: importEncryptedBackup,
    BLOB_KEY: BLOB_KEY,
    BACKUP_KEY: BACKUP_KEY,
    ATREST_FLAG: ATREST_FLAG
  };

  if (typeof window !== 'undefined') window.MaerminStorage = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
