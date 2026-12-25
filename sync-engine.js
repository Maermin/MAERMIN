// ============================================================================
// MAERMIN — End-to-End Encrypted Cloud Sync  (window.MaerminSync)
// ----------------------------------------------------------------------------
// Epic 1. Multi-device sync where the server (your Cloudflare Worker) only ever
// sees CIPHERTEXT. It docks onto the security foundation:
//   - MaerminVault.encryptJSON / deriveSubKey  → AES-256-GCM blob + account id
//   - MaerminStorage.snapshotPlaintext         → the data to sync
//   - MaerminPWA.requestBackgroundSync         → retry trigger
//
// Identity model (zero-knowledge): the account id is HKDF(vaultKey,'sync-account')
// hashed — derived from the PASSWORD, never sent. Same password on another
// device ⇒ same account ⇒ same decryption key. No login/email/server account.
//
// Concurrency: optimistic, revision-based. push() sends baseRev; the backend
// rejects with 409 if its rev moved on (another device wrote). On conflict we
// PULL, MERGE (transactions are unioned so entries are never lost; lists
// are merged by entry, sync-lists.js; other keys use last-write-wins by blob
// timestamp) and re-push. A conflict report is
// surfaced for the UI.
//
// The settings that decide what the figures say (SETTINGS) travel along in a
// part of their own; copies without it (older versions) leave them alone.
//
// Local data is written once, after the upload, in one step: the result is
// merged with what is stored at that moment (rebase), only keys that differ are
// written, and the 'applied' event lets the app read the new data before
// anything else can run. While a form is being filled in (setApplyGate) that
// step waits.
//
// Transports are pluggable; network is injected (fetchImpl)
// so the core is fully unit-testable in Node. UI stays in the views.
// ============================================================================
(function () {
  'use strict';
  // Translation lookup (i18n.js): __('key', 'English fallback', { slot: value }).
  function __(k, f, v) { return (typeof window !== 'undefined' && window.MaerminI18n ? window.MaerminI18n : require('./i18n.js')).t(k, f, v); }

  var Vault   = (typeof window !== 'undefined') && window.MaerminVault;
  var Storage = (typeof window !== 'undefined') && window.MaerminStorage;

  var STATE_KEY  = 'maermin_sync_state';   // { rev, lastHash, lastSyncAt }
  var DEVICE_KEY = 'maermin_device_id';
  var CONFIG_KEY = 'maermin_sync_config';  // { provider, endpoint } (encrypted, device-local)

  // ---- small utils ---------------------------------------------------------
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  function uuid() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    return 'd-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
  function deviceId() {
    var id = lsGet(DEVICE_KEY);
    if (!id) { id = uuid(); lsSet(DEVICE_KEY, id); }
    return id;
  }

  // Stable, fast content hash (FNV-1a) for change detection (not security).
  function contentHash(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }

  function loadState() {
    try { return JSON.parse(lsGet(STATE_KEY) || '{"rev":0,"lastHash":null,"lastSyncAt":0}'); }
    catch (e) { return { rev: 0, lastHash: null, lastSyncAt: 0 }; }
  }
  function saveState(s) { lsSet(STATE_KEY, JSON.stringify(s)); }

  // ---- account id (zero-knowledge) ----------------------------------------
  function bytesToHex(buf) {
    var b = new Uint8Array(buf), out = '';
    for (var i = 0; i < b.length; i++) out += ('0' + b[i].toString(16)).slice(-2);
    return out;
  }
  function accountId() {
    if (!Vault || !Vault.isUnlocked()) return Promise.reject(new Error('locked'));
    return Vault.deriveSubKey('sync-account').then(function (bits) {
      // bits is an ArrayBuffer(32). The account id is its hex — opaque to server.
      return bytesToHex(bits).slice(0, 32);
    });
  }

  // ---- write authorization (HMAC proof of vault possession) ----------------
  // The sync blob is zero-knowledge ciphertext, but the WorkerTransport's writes
  // are authenticated so a third party who learns the opaque account id cannot
  // overwrite/wipe a vault. authKey = HKDF(vaultKey,'sync-auth') — independent of
  // the data key, deterministic across a user's devices. Everything here is
  // best-effort: if the vault/WebCrypto is unavailable it resolves to null and
  // the client simply sends no auth (legacy/open behaviour), so it never breaks
  // sync or the in-memory test transport.
  function hexToBytes(hex) {
    var s = String(hex || ''); var out = new Uint8Array(s.length >> 1);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
    return out;
  }
  function authKeyHex() {
    if (!Vault || !Vault.isUnlocked() || typeof Vault.deriveSubKey !== 'function') return Promise.resolve(null);
    return Vault.deriveSubKey('sync-auth').then(function (bits) { return bytesToHex(bits); }, function () { return null; });
  }
  function syncMac(keyHex, account, baseRev, blob) {
    if (!keyHex || typeof crypto === 'undefined' || !crypto.subtle) return Promise.resolve(null);
    return crypto.subtle.importKey('raw', hexToBytes(keyHex), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
      .then(function (k) { return crypto.subtle.sign('HMAC', k, new TextEncoder().encode(account + '.' + baseRev + '.' + blob)); })
      .then(function (sig) { return bytesToHex(sig); }, function () { return null; });
  }
  // Build the { mac, key? } auth object. `key` (for TOFU registration) is only
  // included when `register` is set (account creation), so the raw key is sent
  // at most once.
  function buildAuth(account, baseRev, blob, register) {
    return authKeyHex().then(function (ak) {
      if (!ak) return null;
      return syncMac(ak, account, baseRev, blob).then(function (mac) {
        var auth = {};
        if (mac) auth.mac = mac;
        if (register) auth.key = ak;
        return (auth.mac || auth.key) ? auth : null;
      });
    }, function () { return null; });
  }

  // ---- snapshot / blob -----------------------------------------------------
  // The plaintext snapshot we sync = the sensitive data keys. We wrap it with a
  // payload envelope carrying updatedAt + deviceId so merges can reason about it.
  // Merge base (per-key hashes of the last synced state). Kept in its own
  // SENSITIVE key - never in the plaintext sync state - because a hash of a
  // low-entropy value (e.g. the church-tax rate) could be brute-forced. It is
  // device-local bookkeeping, so it is excluded from the synced snapshot.
  var BASE_KEY = 'maermin_sync_base';
  var LOCAL_ONLY_KEYS = [BASE_KEY, 'maermin_close_history', 'maermin_fx_currencies',
    // re-fetchable market-data caches (encrypted at rest, kept per device)
    'maermin_price_meta', 'maermin_equity_meta_cache', 'maermin_dividend_cache',
    'maermin_marketcap_cache', 'maermin_symbol_suffix', 'maermin_div_notified',
    // P5-5.1: the push subscription belongs to this browser
    'maermin_push',
    // P5-5.6: the WebDAV login belongs to this device
    'maermin_webdav',
    // where this device syncs to, and its unlisted-symbol cache
    'maermin_sync_config', 'maermin_no_listing'];
  // SEC-019: the keys a snapshot may carry - encrypted data keys that are not
  // device-local. Vault infrastructure (meta, at-rest flag), the Worker URL and
  // everything else is never taken from a remote snapshot.
  function syncableKey(k) {
    if (LOCAL_ONLY_KEYS.indexOf(k) !== -1) return false;
    if (isSetting(k)) return true;
    return (Storage && typeof Storage.isSensitive === 'function') ? Storage.isSensitive(k) : true;
  }
  // Settings that decide what the figures say. They are plaintext on the device
  // and travel in a part of the snapshot of their own (`settings`), so an app
  // version that does not know it reads and writes `data` as always. Inside this
  // module they sit among the other keys; '' is a setting that was never made or
  // was reset. The value is what the app takes for ''.
  // Not here: how the app looks (theme, language, layout ...) and hidden amounts
  // are a choice per device, and so is the consent to the shared price service.
  var SETTINGS = { taxJurisdiction: 'de', maermin_tax_settings: '', maermin_basiszins_overrides: '', maermin_kap_foreign: '',
    maermin_div_autobook: '', maermin_risk_monitor: '', maermin_datev_accounts: '', maermin_gross_net: '', maermin_hicp_geo: '' };
  function isSetting(k) { return Object.prototype.hasOwnProperty.call(SETTINGS, k); }
  // The value stored here, as it is in a snapshot.
  function stored(k) { var v = lsGet(k); return isSetting(k) ? v || SETTINGS[k] : v; }
  function toWire(snapshot) {
    var out = Object.assign({}, snapshot, { data: {}, settings: {} }), data = snapshot.data || {};
    Object.keys(data).forEach(function (k) { out[isSetting(k) ? 'settings' : 'data'][k] = data[k]; });
    return out;
  }
  function fromWire(snapshot) {
    var part = snapshot && snapshot.settings;
    if (!part || typeof part !== 'object') return snapshot; // written by an older version
    var out = Object.assign({}, snapshot, { data: Object.assign({}, snapshot.data) });
    delete out.settings;
    Object.keys(SETTINGS).forEach(function (k) { if (typeof part[k] === 'string') out.data[k] = part[k] || SETTINGS[k]; });
    return out;
  }
  function loadBase() {
    try { var b = JSON.parse(lsGet(BASE_KEY) || 'null'); return (b && typeof b === 'object') ? b : null; } catch (e) { return null; }
  }
  function saveBase(h) { lsSet(BASE_KEY, JSON.stringify(h || {})); }

  // Keys that were synced BEFORE the v10 stores joined the snapshot
  // (storage.js SENSITIVE_KEYS up to 8d67845). Used once per device to seed
  // the merge base on upgrade, see seedBase().
  var LEGACY_SYNC_KEYS = ['transactions', 'priceHistory', 'apiKeys', 'investmentGoals', 'maermin_active_portfolio',
    'maermin_portfolios', 'maermin_networth_accounts', 'maermin_journal', 'maermin_notes', 'maermin_savings_plans',
    'maermin_targets', 'maermin_watchlist', 'maermin_alerts', 'maermin_divevents', 'maermin_fire_settings',
    'maermin_fund_types', 'maermin_vap_records', 'maermin_kirchensteuer', 'maermin_tax_overrides', 'maermin_tx_meta',
    'maermin_div_skipped'];

  // A device that synced with an older build has no merge base yet, so its
  // first merge fell back to last-write-wins and the local side (stamped
  // "now") overwrote every edit made elsewhere. And because the v10 stores
  // were added to the snapshot, an upgraded device always looks "changed".
  // If the local data still hashes to the last synced state - either as a
  // whole or restricted to the keys synced before the upgrade - nothing was
  // edited here since that sync, so its per-key hashes ARE the base. Only
  // keys that were part of that synced state are seeded; never-synced keys
  // stay out (no common base exists for them). Returns true when seeded.
  function seedBase(localSnap, state) {
    state = state || loadState();
    var have = loadBase();
    if (have) {
      // Written before lists were merged by entry: a list that still is what
      // was synced last gives the hashes of its entries.
      if (!have[ENTRIES] && Object.keys(have).length) {
        localSnap = localSnap || buildSnapshot();
        addEntries(have, localSnap.data, function (k) { return have[k] !== undefined && contentHash(String(localSnap.data[k])) === have[k]; });
        if (have[ENTRIES]) saveBase(have);
      }
      return false;
    }
    if (!state || !state.lastHash) return false;
    localSnap = localSnap || buildSnapshot();
    var data = localSnap.data || {};
    var legacy = {}, plain = {};
    Object.keys(data).forEach(function (k) { if (!isSetting(k)) plain[k] = data[k]; }); // before settings were synced
    Object.keys(data).forEach(function (k) { if (LEGACY_SYNC_KEYS.indexOf(k) > -1) legacy[k] = data[k]; });
    var keys = null;
    if (contentHash(JSON.stringify(data)) === state.lastHash) keys = Object.keys(data);
    else if (contentHash(JSON.stringify(plain)) === state.lastHash) keys = Object.keys(plain);
    else if (contentHash(JSON.stringify(legacy)) === state.lastHash) keys = Object.keys(legacy);
    if (!keys) return false;
    var all = keyHashes(localSnap), base = {};
    keys.forEach(function (k) { base[k] = all[k]; });
    addEntries(base, data, function (k) { return base[k] !== undefined; });
    saveBase(base);
    return true;
  }

  function buildSnapshot() {
    var data = Storage && Storage.snapshotPlaintext ? Storage.snapshotPlaintext() : {};
    // Device-local keys never travel: the merge base and the two re-fetchable
    // market-data caches every device keeps for itself - the daily close history
    // (can reach several hundred KB) and the currency rate history (synced as one
    // key, two devices would overwrite each other's currencies).
    LOCAL_ONLY_KEYS.forEach(function (k) {
      if (data && data[k] !== undefined) { data = Object.assign({}, data); delete data[k]; }
    });
    data = Object.assign({}, data);
    Object.keys(SETTINGS).forEach(function (k) { data[k] = stored(k); });
    return { v: 1, updatedAt: Date.now(), device: deviceId(), data: data };
  }
  function snapshotHash(snapshot) {
    return contentHash(JSON.stringify(snapshot.data || {}));
  }
  function encryptSnapshot(snapshot) {
    if (!Vault || !Vault.isUnlocked()) return Promise.reject(new Error('locked'));
    return Vault.encryptJSON(snapshot.rotated ? snapshot : toWire(snapshot));
  }
  function decryptBlob(blob) {
    return Vault.decryptJSON(blob).then(function (snap) {
      // SEC-017: the account was retired by a key rotation on another device.
      if (snap && snap.rotated) {
        var e = new Error(__('syncRotated', 'This vault\'s encryption key was changed on another device, so sync stopped here. Restore that device\'s encrypted backup on this one, or set this device up again.'));
        e.code = 'sync-rotated';
        throw e;
      }
      return fromWire(snap);
    });
  }

  // ---- key rotation (SEC-017) ----------------------------------------------
  // Before the data key changes: the old account (its id and write key come
  // from the old key) gets a final "rotated" record with no data, so the old
  // blob is gone and other devices stop with a message instead of syncing the
  // old key on. After: the sync state starts over, so the next sync creates
  // the new account and uploads the data under the new key.
  function retireAccount() {
    if (!_transport) return Promise.resolve(false);
    return accountId().then(function (account) {
      return _transport.get(account).then(function (remote) {
        var rev = remote ? remote.rev : 0;
        if (!remote) return false;
        var marker = { v: 1, rotated: true, updatedAt: Date.now(), device: deviceId(), data: {} };
        return encryptSnapshot(marker).then(function (blob) {
          return buildAuth(account, rev, blob, false).then(function (auth) {
            return _transport.put(account, rev, blob, auth).then(function (r) { return !!(r && r.ok); });
          });
        });
      });
    }).catch(function () { return false; });
  }
  function startOverAfterRotation() {
    saveState({ rev: 0, lastHash: null, lastSyncAt: 0 });
    try { lsSet(BASE_KEY, JSON.stringify({})); } catch (e) {}
    setLastError(null);
    return _transport ? sync().then(function () { return true; }, function () { return false; }) : Promise.resolve(false);
  }

  // ---- merge / conflict resolution ----------------------------------------
  // Returns { merged: snapshot, conflicts: [...] }. Transactions are unioned by
  // identity so no entry is ever dropped; other keys take the newer side.
  function txIdentity(tx) {
    if (tx && tx.id != null) return 'id:' + tx.id;
    // Fall back to a content fingerprint of the defining fields.
    return 'f:' + contentHash(JSON.stringify([
      tx && tx.symbol, tx && tx.category, tx && tx.type,
      tx && tx.quantity, tx && tx.price, tx && tx.date, tx && tx.portfolioId
    ]));
  }
  function parseArray(jsonStr) {
    try { var a = JSON.parse(jsonStr); return Array.isArray(a) ? a : null; } catch (e) { return null; }
  }
  // ---- transaction change log (tombstones + edit stamps) --------------------
  // Stored under TX_META_KEY (a sensitive, synced key): { deleted:{id:ts},
  // edited:{id:ts} }. It lets a merge tell "deleted over there" from "added
  // over here", and pick the most recently edited version of a transaction,
  // instead of a blind union that resurrects deletes and reverts edits.
  var TX_META_KEY = 'maermin_tx_meta';
  var TX_META_TTL = 400 * 86400000; // prune stamps older than ~13 months
  function parseTxMeta(str) {
    var m = null;
    try { m = typeof str === 'string' ? JSON.parse(str) : str; } catch (e) { m = null; }
    m = (m && typeof m === 'object') ? m : {};
    return { deleted: (m.deleted && typeof m.deleted === 'object') ? m.deleted : {},
             edited: (m.edited && typeof m.edited === 'object') ? m.edited : {} };
  }
  function mergeStampMaps(a, b) {
    var out = {};
    [a || {}, b || {}].forEach(function (m) {
      Object.keys(m).forEach(function (id) { if (!(out[id] >= m[id])) out[id] = m[id]; });
    });
    return out;
  }
  function mergeTxMeta(a, b) {
    var A = parseTxMeta(a), B = parseTxMeta(b);
    return { deleted: mergeStampMaps(A.deleted, B.deleted), edited: mergeStampMaps(A.edited, B.edited) };
  }
  function pruneTxMeta(meta, now) {
    var cutoff = (now || Date.now()) - TX_META_TTL;
    ['deleted', 'edited'].forEach(function (k) {
      Object.keys(meta[k]).forEach(function (id) { if (!(meta[k][id] >= cutoff)) delete meta[k][id]; });
    });
    return meta;
  }
  // Pure: diff the previous id->json map against the next transaction list and
  // stamp deletions/edits into `meta`. Returns { meta, map, changed }.
  function trackTxChanges(prevMap, nextTxs, meta, now) {
    now = now || Date.now();
    meta = parseTxMeta(meta);
    // Newer than every stamp this device knows for the booking: with a clock
    // that is behind, an edit made here would lose against an older one from
    // another device.
    function stamp(id) { return Math.max(now, (meta.edited[id] || 0) + 1, (meta.deleted[id] || 0) + 1); }
    var map = {}, changed = false;
    (nextTxs || []).forEach(function (tx) {
      if (!tx || tx.id == null) return;
      var id = String(tx.id), json = JSON.stringify(tx);
      map[id] = json;
      if (prevMap && prevMap[id] !== undefined && prevMap[id] !== json) { meta.edited[id] = stamp(id); changed = true; }
      // Re-added / restored: drop the tombstone and stamp an edit newer than it,
      // so another device's copy of the tombstone cannot delete it again.
      if (meta.deleted[id] !== undefined) { meta.edited[id] = stamp(id); delete meta.deleted[id]; changed = true; }
    });
    if (prevMap) {
      Object.keys(prevMap).forEach(function (id) {
        if (map[id] === undefined) { meta.deleted[id] = stamp(id); delete meta.edited[id]; changed = true; }
      });
    }
    return { meta: pruneTxMeta(meta, now), map: map, changed: changed };
  }

  // Bookings need an id of their own: without one a row cannot be opened, deleted
  // or tracked. Missing, repeated and already `taken` (bookings the new ones are
  // added to) ids are replaced by one made from the content, so two devices give
  // the same row the same id. Returns the input when nothing had to change.
  function withIds(list, taken) {
    var used = {}, seen = {}, changed = false;
    (taken || []).forEach(function (tx) { if (tx && tx.id != null) used[String(tx.id)] = true; });
    (list || []).forEach(function (tx) { if (tx && tx.id != null && tx.id !== '') seen[String(tx.id)] = true; });
    var out = (list || []).map(function (tx) {
      if (!tx || typeof tx !== 'object') return tx;
      var has = tx.id != null && tx.id !== '';
      if (has && !used[String(tx.id)]) { used[String(tx.id)] = true; return tx; }
      var base = 'r' + contentHash(JSON.stringify([tx.symbol, tx.category, tx.type, tx.quantity, tx.price, tx.date, tx.portfolioId])), n = 0, id = base;
      while (used[id] || (has && seen[id])) id = base + '-' + (++n);
      used[id] = true; changed = true;
      return Object.assign({}, tx, { id: id });
    });
    return changed ? out : list;
  }

  function unionTransactions(localStr, remoteStr, localMeta, remoteMeta) {
    var local = withIds(parseArray(localStr) || []);
    var remote = withIds(parseArray(remoteStr) || []);
    var lm = parseTxMeta(localMeta), rm = parseTxMeta(remoteMeta);
    var deleted = mergeStampMaps(lm.deleted, rm.deleted);
    var remoteById = {};
    remote.forEach(function (tx) { if (tx && tx.id != null) remoteById[String(tx.id)] = tx; });
    var seen = {}, out = [];
    local.concat(remote).forEach(function (tx) {
      var key = txIdentity(tx);
      if (seen[key]) return;
      seen[key] = true;
      if (tx && tx.id != null) {
        var id = String(tx.id);
        var editedAt = Math.max(lm.edited[id] || 0, rm.edited[id] || 0);
        // Deleted on either side (and not edited after that) -> stays deleted.
        if (deleted[id] !== undefined && deleted[id] >= editedAt) return;
        // Same id on both sides with different content -> newest edit wins.
        var r = remoteById[id];
        if (r && r !== tx && (rm.edited[id] || 0) > (lm.edited[id] || 0)) tx = r;
      }
      out.push(tx);
    });
    return { str: JSON.stringify(out), added: out.length - local.length };
  }

  // ---- lists, entry by entry (sync-lists.js) ---------------------------------
  function lists() {
    if (typeof window !== 'undefined' && window.MaerminSyncLists) return window.MaerminSyncLists;
    try { return require('./sync-lists.js'); } catch (e) { return null; }
  }
  // The merge base keeps the hashes of the entries under a name no key has.
  var ENTRIES = '#entries';
  function entryHashes(data, wanted) {
    var L = lists(), out = {};
    if (L) L.KEYS.forEach(function (k) {
      var e = data[k] !== undefined && (!wanted || wanted(k)) ? L.entries(k, String(data[k]), contentHash) : null;
      if (e) out[k] = e;
    });
    return out;
  }
  function addEntries(base, data, wanted) {
    var e = entryHashes(data, wanted);
    if (Object.keys(e).length) base[ENTRIES] = e;
    return base;
  }
  // The merged list, its conflicts added to the report; null when the list can
  // only be taken as a whole.
  function mergeList(k, lv, rv, entries, preferRemote, conflicts) {
    var L = lists(), m = L && entries ? L.merge(k, String(lv), String(rv), entries, preferRemote, contentHash) : null;
    if (!m) return null;
    ['local', 'remote'].forEach(function (side) {
      if (m[side].length) conflicts.push({ key: k, resolution: side, conflict: true, entries: m[side].filter(Boolean) });
    });
    if (!m.local.length && !m.remote.length) conflicts.push({ key: k, resolution: 'merged' });
    return m.str;
  }

  // Per-key content hashes of a snapshot's data: recorded after every
  // successful sync as the common BASE for the next three-way merge.
  function keyHashes(snapshot) {
    var data = (snapshot && snapshot.data) || {}, out = {};
    Object.keys(data).forEach(function (k) { out[k] = contentHash(String(data[k])); });
    return addEntries(out, data);
  }

  // Three-way merge. With `base` (the per-key hashes of the last synced state)
  // each non-transaction key takes the side that actually CHANGED since then:
  // only remote changed -> remote, only local -> local. When both changed, a
  // list is merged by entry; anything else falls back to snapshot recency.
  // Without a base (first sync after an upgrade) the old last-write-wins applies. The old code compared a
  // local snapshot built at merge time ("now") with the remote push time, so
  // local ALWAYS won and edits made on other devices were silently dropped.
  function mergeSnapshots(localSnap, remoteSnap, base) {
    var conflicts = [];
    var localData = (localSnap && localSnap.data) || {};
    var remoteData = (remoteSnap && remoteSnap.data) || {};
    var entries = (base && base[ENTRIES]) || {};
    var remoteNewer = (remoteSnap.updatedAt || 0) >= (localSnap.updatedAt || 0);
    var mergedData = {};

    var keys = {};
    Object.keys(localData).forEach(function (k) { keys[k] = true; });
    Object.keys(remoteData).forEach(function (k) { if (syncableKey(k)) keys[k] = true; });

    Object.keys(keys).forEach(function (k) {
      var lv = localData[k], rv = syncableKey(k) ? remoteData[k] : undefined, list;
      if (lv === undefined) { mergedData[k] = rv; return; }
      if (rv === undefined) { mergedData[k] = lv; return; }
      if (lv === rv) { mergedData[k] = lv; return; }

      if (isSetting(k) && base && !Object.keys(base).length) {
        // another destination: this device's settings were synced before
        mergedData[k] = lv;
        conflicts.push({ key: k, resolution: 'local', conflict: true });
      } else if (isSetting(k) && !(base && base[k] !== undefined)) {
        // Never synced from here. The copy counts, so the device whose setting
        // changes is the one that says so; a value the app sets by itself gives
        // way to one that was chosen. A new device has nothing to report.
        var mine = rv === SETTINGS[k];
        mergedData[k] = mine ? lv : rv;
        conflicts.push({ key: k, resolution: mine ? 'local' : 'remote', conflict: !!base && lv !== '' && rv !== '' });
      } else if (k === TX_META_KEY) {
        mergedData[k] = JSON.stringify(mergeTxMeta(lv, rv));
      } else if (k === 'transactions') {
        var u = unionTransactions(lv, rv, localData[TX_META_KEY], remoteData[TX_META_KEY]);
        mergedData[k] = u.str;
        conflicts.push({ key: k, resolution: 'union', addedFromRemote: u.added });
      } else if (base && base[k] !== undefined && contentHash(String(lv)) === base[k]) {
        mergedData[k] = rv; // unchanged here, edited elsewhere
        conflicts.push({ key: k, resolution: 'remote' });
      } else if (base && base[k] !== undefined && contentHash(String(rv)) === base[k]) {
        mergedData[k] = lv; // edited here only
        conflicts.push({ key: k, resolution: 'local' });
      } else if ((list = mergeList(k, lv, rv, entries[k], remoteNewer, conflicts)) !== null) {
        mergedData[k] = list;
      } else {
        // true conflict (or no base yet): last-write-wins by blob timestamp
        mergedData[k] = remoteNewer ? rv : lv;
        conflicts.push({ key: k, resolution: remoteNewer ? 'remote' : 'local', conflict: !!base });
      }
    });

    return {
      merged: { v: 1, updatedAt: Date.now(), device: deviceId(), data: mergedData },
      conflicts: conflicts
    };
  }

  // Apply a snapshot's data back into storage (and live localStorage so the app
  // picks it up). Writes go through the (possibly encrypting) storage shim.
  // Only keys that differ are written. Returns true when something the app shows
  // changed (the change log is bookkeeping: the app reads it when it needs it).
  function applySnapshot(snapshot) {
    var data = (snapshot && snapshot.data) || {};
    var dropped = [], wrote = false, shown = false;
    Object.keys(data).forEach(function (k) {
      if (!syncableKey(k)) { dropped.push(k); return; }
      if (stored(k) === String(data[k])) return;
      if (isSetting(k) && !data[k]) { try { localStorage.removeItem(k); } catch (e) {} wrote = shown = true; return; }
      // the synced copy replaces a record that cannot be read here
      if (Storage && Storage.releaseDamaged) Storage.releaseDamaged(k);
      lsSet(k, data[k]);
      wrote = true;
      if (k !== TX_META_KEY) shown = true;
    });
    if (dropped.length) _lastDropped = dropped;
    if (wrote && Storage && Storage.flush) Storage.flush();
    return shown;
  }

  // The data to store when a sync that started from `from` ends with `target`
  // and this device went on working meanwhile (`cur`): a key not touched here
  // takes the synced value, a key only touched here keeps its own, and changes
  // on both sides are merged like in mergeSnapshots (bookings united with the
  // change log, lists by entry; other keys keep the value just entered here).
  function rebase(cur, from, target) {
    var out = {}, conflicts = [], entries, list;
    Object.keys(target).forEach(function (k) {
      if (!syncableKey(k)) return;
      var c = cur[k], f = from[k], t = target[k];
      if (c === f || c === t) out[k] = t;
      else if (t === f) { if (c !== undefined) out[k] = c; }
      else if (c === undefined) out[k] = t;
      else if (k === TX_META_KEY) out[k] = JSON.stringify(mergeTxMeta(c, t));
      else if (k === 'transactions') out[k] = unionTransactions(c, t, cur[TX_META_KEY], target[TX_META_KEY]).str;
      else {
        entries = entries || entryHashes(from);
        list = mergeList(k, c, t, entries[k], false, conflicts);
        out[k] = list === null ? c : list;
        if (list === null) conflicts.push({ key: k, resolution: 'local', conflict: true });
      }
    });
    return { data: out, conflicts: conflicts };
  }
  function sameData(a, b) {
    var ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(function (k) { return a[k] === b[k]; });
  }

  // ---- what a conflict cost --------------------------------------------------
  // A key - of a list: an entry - changed on both devices keeps one side; the
  // other side's change is gone. Named here are the keys a user fills in. Caches, daily snapshots and
  // balances that refresh by themselves are left out.
  function conflictName(key) {
    switch (key) {
      case 'maermin_portfolios': return __('scPortfolios', 'Portfolios');
      case 'maermin_networth_accounts': return __('scAccounts', 'Accounts');
      case 'maermin_real_assets': return __('scRealAssets', 'Real assets');
      case 'maermin_savings_plans': return __('scPlans', 'Savings plans');
      case 'investmentGoals': return __('scGoals', 'Goals');
      case 'maermin_watchlist': return __('scWatchlist', 'Watchlist');
      case 'maermin_alerts': case 'maermin_rules': return __('scAlerts', 'Alerts and rules');
      case 'maermin_notes': case 'maermin_journal': return __('scNotes', 'Notes and journal');
      case 'maermin_targets': case 'maermin_rebalance_targets': case 'maermin_rebalance_prefs': return __('scTargets', 'Target allocation');
      case 'maermin_tags': case 'maermin_custom_categories': case 'maermin_taxonomies': return __('scTags', 'Tags and categories');
      case 'maermin_budget': return __('scBudget', 'Budget');
      case 'maermin_equity': case 'maermin_income': return __('scEquity', 'Employee equity');
      case 'maermin_bonds': return __('scBonds', 'Bond details');
      case 'maermin_corporate_actions': case 'maermin_corporate_events': return __('scCorporate', 'Corporate actions');
      case 'maermin_fund_types': case 'maermin_vap_records': case 'maermin_kirchensteuer': case 'maermin_tax_overrides':
      case 'maermin_loss_carry': case 'maermin_tax_certs': case 'maermin_at_funds': case 'maermin_ch_settings':
      case 'maermin_us_retirement': case 'maermin_fsa': case 'maermin_tax_owner':
      case 'taxJurisdiction': case 'maermin_tax_settings': case 'maermin_basiszins_overrides': case 'maermin_kap_foreign': return __('scTax', 'Tax details');
      case 'maermin_chart_drawings': return __('scDrawings', 'Chart drawings');
      case 'maermin_div_autobook': case 'maermin_risk_monitor': case 'maermin_datev_accounts': case 'maermin_gross_net': case 'maermin_hicp_geo':
        return __('scSettings', 'Settings');
      case 'apiKeys': return __('scKeys', 'API keys');
      default: return null;
    }
  }
  function lostChanges(conflicts) {
    return (conflicts || []).filter(function (c) { return c && c.conflict && conflictName(c.key); });
  }
  // One sentence per side that was kept, or '' when nothing was lost.
  function conflictText(conflicts) {
    var lost = lostChanges(conflicts);
    function names(side) {
      var out = [];
      lost.forEach(function (c) {
        var n = conflictName(c.key), e = c.entries || [];
        if (e.length) n += ' (' + e.slice(0, 3).join(', ') + (e.length > 3 ? ' +' + (e.length - 3) : '') + ')';
        if (c.resolution === side && out.indexOf(n) < 0) out.push(n);
      });
      return out.join(', ');
    }
    var local = names('local'), remote = names('remote');
    return [
      local ? __('scKeptLocal', 'Changed on two devices since the last sync: {what}. This device\'s version was kept. Check whether something you entered on the other device is missing.', { what: local }) : '',
      remote ? __('scKeptRemote', 'Changed on two devices since the last sync: {what}. The other device\'s version was kept. Check whether something you entered here is missing.', { what: remote }) : ''
    ].filter(Boolean).join(' ');
  }

  // ---- transports ----------------------------------------------------------
  // Each transport: { get(account) -> Promise<{rev, blob}|null>,
  //                   put(account, baseRev, blob) -> Promise<{ok:true,rev}|{conflict:true,serverRev,blob}> }
  function WorkerTransport(opts) {
    opts = opts || {};
    var endpoint = opts.endpoint;
    var fetchImpl = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    // 501 = the Worker has no storage bound: say what to do, not the binding name.
    function noStorage(r) {
      if (r.status !== 501) return null;
      var e = new Error(__('wkNoStorage', 'Your Worker has no storage, so sync is off. Redeploy it with the Deploy button, or add a KV namespace to it in the Cloudflare dashboard and bind it as SYNC.'));
      e.code = 'no-storage';
      return e;
    }
    function call(body) {
      return fetchImpl(endpoint + (endpoint.indexOf('?') > -1 ? '&' : '?') + 'action=sync', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      }).then(function (r) { return r.json().then(function (j) { return { status: r.status, json: j }; }); });
    }
    return {
      get: function (account) {
        return call({ op: 'get', account: account }).then(function (r) {
          if (noStorage(r)) throw noStorage(r);
          if (r.status !== 200) throw new Error('sync-http-' + r.status + (r.json && r.json.error ? ': ' + r.json.error : ''));
          if (r.json && r.json.blob) return { rev: r.json.rev, blob: r.json.blob, protected: r.json.protected };
          return null;
        });
      },
      put: function (account, baseRev, blob, auth) {
        var body = { op: 'put', account: account, baseRev: baseRev, blob: blob };
        if (auth) body.auth = auth;
        return call(body).then(function (r) {
          if (r.status === 409) return { conflict: true, serverRev: r.json.serverRev, blob: r.json.blob };
          if (r.status === 403) return { unauthorized: true };
          if (noStorage(r)) throw noStorage(r);
          if (r.status !== 200 || !r.json || typeof r.json.rev !== 'number') {
            throw new Error('sync-http-' + r.status + (r.json && r.json.error ? ': ' + r.json.error : ''));
          }
          return { ok: true, rev: r.json.rev };
        });
      }
    };
  }

  // ---- orchestration -------------------------------------------------------
  var _transport = null;
  var _syncing = false;
  var _again = false;      // a change asked for a sync while one was running
  var _lastDropped = [];   // keys a remote snapshot carried but may not set (SEC-019)
  var _listeners = [];
  function onChange(cb) { if (typeof cb === 'function') _listeners.push(cb); }
  function emit(ev) { _listeners.forEach(function (cb) { try { cb(ev); } catch (e) {} }); }

  // P5-5.6: the MAC check a serverless transport runs on every read - the one
  // the Worker runs on every write (see buildAuth).
  function verifyMac(account, baseRev, blob, mac) {
    return authKeyHex().then(function (ak) {
      if (!ak || !mac) return false;
      return syncMac(ak, account, baseRev, blob).then(function (m) { return !!m && m === mac; });
    }, function () { return false; });
  }
  function transports() {
    if (typeof window !== 'undefined' && window.MaerminSyncTransports) return window.MaerminSyncTransports;
    try { return require('./sync-transports.js'); } catch (e) { return null; }
  }
  function configure(cfg) {
    cfg = cfg || {};
    var T = transports();
    if (cfg.provider === 'worker') _transport = WorkerTransport(cfg);
    // P5-5.6: no server - a local file (File System Access) or a WebDAV folder
    else if (cfg.provider === 'file' && T && cfg.handle) _transport = T.FileTransport({ handle: cfg.handle, verify: verifyMac });
    else if (cfg.provider === 'webdav' && T) _transport = T.WebDavTransport({ url: cfg.endpoint, username: cfg.username, password: cfg.password, fetchImpl: cfg.fetchImpl, verify: verifyMac });
    else if (cfg.transport) _transport = cfg.transport; // injected (tests / custom)
    if (cfg.provider) {
      var prev = getConfig();
      var endpoint = cfg.endpoint || null;
      // Another destination may hold an older copy of this vault. Without a
      // last-synced hash and merge base the first sync merges (transactions
      // united, newer local values kept) instead of taking that copy as-is.
      if (prev && (prev.provider !== cfg.provider || (prev.endpoint || null) !== endpoint)) {
        var st = loadState(); st.rev = 0; st.lastHash = null; delete st.lastError; saveState(st);
        saveBase({});
      }
      lsSet(CONFIG_KEY, JSON.stringify({ provider: cfg.provider, endpoint: endpoint }));
    }
    return _transport;
  }
  // Stop syncing on this device: forget the destination and the WebDAV login.
  // The copy at the destination stays where it is.
  function disconnect() {
    _transport = null;
    try { localStorage.removeItem(CONFIG_KEY); localStorage.removeItem('maermin_webdav'); } catch (e) {}
    var T = transports();
    if (T && typeof window !== 'undefined' && window.MaerminIDB) window.MaerminIDB.del(T.HANDLE_KEY).catch(function () {});
  }
  // Re-arm a saved file or WebDAV destination after a reload (the Worker one
  // re-arms synchronously in syncOnStart). A file needs its access permission
  // still granted; otherwise the user reconnects it in Security & sync.
  function rearm() {
    if (isConfigured()) return Promise.resolve(true);
    var cfg = getConfig(), T = transports();
    if (!cfg || !T) return Promise.resolve(false);
    if (cfg.provider === 'webdav') {
      var d = T.loadDav();
      if (!d || !d.url) return Promise.resolve(false);
      configure({ provider: 'webdav', endpoint: d.url, username: d.username, password: d.password });
      return Promise.resolve(true);
    }
    if (cfg.provider === 'file') {
      return T.loadHandle().then(function (h) {
        return T.permitted(h, false).then(function (yes) {
          if (!h || !yes) { setLastError(T.messageFor('file-permission')); return false; }
          configure({ provider: 'file', handle: h, endpoint: cfg.endpoint });
          return true;
        });
      }).catch(function () { return false; });
    }
    return Promise.resolve(false);
  }
  function isConfigured() { return !!_transport; }
  function getConfig() { try { return JSON.parse(lsGet(CONFIG_KEY) || 'null'); } catch (e) { return null; } }

  // ---- writing the result back ----------------------------------------------
  // `_waiting` holds a finished sync whose result is not stored here yet
  // because a form is open. The sync state is not advanced before it is stored,
  // so a tab closed (or a vault locked) in between just merges again.
  var _gate = null, _waiting = null, _storing = false, _gateTimer = null, _appliedWaiters = [];
  var GATE_MS = 1000;
  // fn() returns false while local data must not be rewritten.
  function setApplyGate(fn) { _gate = typeof fn === 'function' ? fn : null; }
  function gateOpen() { try { return !_gate || _gate() !== false; } catch (e) { return true; } }
  function settleWaiters() { var w = _appliedWaiters; _appliedWaiters = []; w.forEach(function (f) { f(); }); }
  // Resolves when no result is waiting to be stored.
  function whenApplied() { return _waiting || _storing ? new Promise(function (res) { _appliedWaiters.push(res); }) : Promise.resolve(); }
  function pollGate() {
    if (_gateTimer) return;
    _gateTimer = setTimeout(function () { _gateTimer = null; applyWaiting(); }, GATE_MS);
    if (_gateTimer && _gateTimer.unref) _gateTimer.unref();
  }
  function dropWaiting() { _waiting = null; settleWaiters(); }
  function applyWaiting() {
    if (!_waiting) return false;
    if (!Vault || !Vault.isUnlocked()) { dropWaiting(); return false; }
    if (!gateOpen()) { pollGate(); return false; }
    var w = _waiting; _waiting = null;
    var again = _again; _again = false;
    _syncing = _storing = true;
    store(w).then(function (r) {
      if (r.conflicts.length) emit({ type: 'conflicts', conflicts: r.conflicts });
      return again || !r.settled;
    }, function () { return true; }).then(function (more) {
      _syncing = _storing = false;
      settleWaiters();
      if (more || _again) { _again = false; scheduleSync(); }
    });
    return true;
  }
  // The listeners of 'before-apply' write what the open page still holds; the
  // listeners of 'applied' read the new data. Nothing else runs in between.
  // Would storing the result change something the app shows? If not, there is no
  // reason to wait for an open form.
  function showsChange(w) {
    var data = rebase(buildSnapshot().data, w.from.data, w.target.data).data;
    return Object.keys(data).some(function (k) { return k !== TX_META_KEY && stored(k) !== String(data[k]); });
  }
  function apply(w) {
    var merge = function () { return rebase(buildSnapshot().data, w.from.data, w.target.data); };
    var r = merge();
    if (Object.keys(r.data).some(function (k) { return stored(k) !== r.data[k]; })) {
      emit({ type: 'before-apply' });
      r = merge();
    }
    var changed = applySnapshot({ data: r.data });
    var now = buildSnapshot();
    // Equal to the synced state? A key order of its own must not look like an edit.
    var settled = Object.keys(now.data).every(function (k) { return now.data[k] === w.target.data[k]; });
    emit({ type: 'applied', changed: changed });
    return { changed: changed, conflicts: r.conflicts, settled: settled, hash: snapshotHash(settled ? now : w.target) };
  }
  function store(w) {
    var a = apply(w);
    return saved().then(function (ok) {
      // Not on disk yet (or another destination was set up): the next sync
      // merges again instead of taking old data for an edit.
      if (ok && _transport === w.transport) {
        _answer = null;
        // A copy without settings (older version) says nothing about them.
        var next = keyHashes(w.target), last = loadBase() || {};
        Object.keys(SETTINGS).forEach(function (k) { if (next[k] === undefined && last[k] !== undefined) next[k] = last[k]; });
        saveBase(next);
        var st = loadState();
        delete st.restore;
        st.rev = w.rev; st.lastHash = a.hash; st.lastSyncAt = Date.now();
        saveState(st);
      }
      return a;
    });
  }
  // Resolves true once the data written so far is on disk.
  function saved() {
    if (!Storage || !Storage.settle || !Storage.isEnabled || !Storage.isEnabled()) return Promise.resolve(true);
    return Storage.settle();
  }

  // ---- after a restore -------------------------------------------------------
  // A backup put back on a synced device is older than the copy at the
  // destination, so a normal merge would undo it. The choice made at the restore
  // is kept in the sync state until the next sync has carried it out:
  //   'replace': the restored data replaces the synced data, on every device;
  //   'merge':   the synced data stays, bookings and lists only the backup has
  //              are added.
  // Call before the data is written; returns a function that takes it back.
  function prepareRestore(mode) {
    var before = lsGet(STATE_KEY);
    var st = { rev: 0, lastHash: null, lastSyncAt: 0 };
    if (mode === 'replace' || mode === 'merge') st.restore = mode;
    saveState(st);
    return function () { try { if (before === null) localStorage.removeItem(STATE_KEY); else lsSet(STATE_KEY, before); } catch (e) {} };
  }
  // No sync touches local data from here on (a restore is writing it). Returns
  // a function that switches sync back on.
  function pause() {
    var t = _transport;
    _transport = null; _again = false;
    if (_debounced) { clearTimeout(_debounced); _debounced = null; }
    dropWaiting();
    return function () { if (!_transport) _transport = t; };
  }
  // The data a sync after a restore ends with. Bookings carry stamps, so the
  // other devices take the result over even if they have changes of their own.
  function restoredData(local, remote, mode) {
    var out = {}, replace = mode === 'replace';
    Object.keys(remote).forEach(function (k) { if (syncableKey(k)) out[k] = remote[k]; });
    Object.keys(local).forEach(function (k) { if (replace || out[k] === undefined) out[k] = local[k]; });
    var meta = mergeTxMeta(local[TX_META_KEY], remote[TX_META_KEY]), now = Date.now();
    var mine = withIds(parseArray(local.transactions) || []), theirs = withIds(parseArray(remote.transactions) || []);
    var stamp = function (id) { return Math.max(now, (meta.edited[id] || 0) + 1, (meta.deleted[id] || 0) + 1); };
    var keep = function (id) { meta.edited[id] = stamp(id); delete meta.deleted[id]; };
    var byId = function (list) { var m = {}; list.forEach(function (tx) { if (tx && tx.id != null) m[String(tx.id)] = JSON.stringify(tx); }); return m; };
    var a = byId(mine), b = byId(theirs);
    if (replace && local.transactions !== undefined) {
      Object.keys(b).forEach(function (id) { if (a[id] === undefined) { meta.deleted[id] = stamp(id); delete meta.edited[id]; } });
      Object.keys(a).forEach(function (id) { if (a[id] !== b[id]) keep(id); });
      out.transactions = JSON.stringify(mine);
    } else {
      var added = mine.filter(function (tx) { return tx && tx.id != null && b[String(tx.id)] === undefined; });
      added.forEach(function (tx) { keep(String(tx.id)); });
      if (added.length) out.transactions = JSON.stringify(theirs.concat(added));
    }
    out[TX_META_KEY] = JSON.stringify(meta);
    return out;
  }

  // ---- a copy that went back in time ----------------------------------
  // The revision only grows. A copy with a lower one than this device's last
  // sync - or the same one with other bookings - is an earlier version that a
  // sync folder brought back, or a new destination filled by a device that was
  // behind. Taken over as usual it would remove newer bookings, so the sync
  // stops with 'older-copy' and the user decides (resolveOlder).
  // Not noticed: an earlier copy that other devices have since brought past
  // this device's revision.
  function isOlder(state, remote, remoteData) {
    if (!state.rev || typeof remote.rev !== 'number') return false;
    if (remote.rev < state.rev) return true;
    var base = remote.rev === state.rev ? loadBase() : null;
    return !!(base && base.transactions !== undefined && contentHash(String(remoteData.transactions)) !== base.transactions);
  }
  // What taking the copy over would cost here, or null when nothing: bookings it
  // lacks or has in another version, deleted ones that would come back, and
  // other data the user filled in. A copy already brought up to date by another
  // device costs nothing, although its revision is lower.
  function olderCost(data, remoteData) {
    var byId = function (str) { var m = {}; withIds(parseArray(str) || []).forEach(function (tx) { if (tx && tx.id != null) m[String(tx.id)] = JSON.stringify(tx); }); return m; };
    var mine = byId(data.transactions), theirs = byId(remoteData.transactions);
    var kept = byId(unionTransactions(data.transactions, remoteData.transactions, data[TX_META_KEY], remoteData[TX_META_KEY]).str);
    var gone = parseTxMeta(data[TX_META_KEY]).deleted;
    var ids = Object.keys(kept);
    var cost = {
      missing: ids.filter(function (id) { return theirs[id] === undefined; }).length,
      changed: ids.filter(function (id) { return theirs[id] !== undefined && mine[id] !== undefined && theirs[id] !== kept[id]; }).length,
      back: Object.keys(theirs).filter(function (id) { return kept[id] === undefined && gone[id] !== undefined; }).length,
      what: Object.keys(data).filter(function (k) { return conflictName(k) && remoteData[k] !== undefined && remoteData[k] !== data[k]; })
    };
    return cost.missing || cost.changed || cost.back || cost.what.length ? cost : null;
  }
  // The names of the other data in `what`, for the dialog.
  function olderNames(what) {
    return (what || []).map(conflictName).filter(function (n, i, all) { return n && all.indexOf(n) === i; }).join(', ');
  }
  var _answer = null; // { mode, hash } - counts only for the copy the user was asked about
  // mode 'combine': this device's data stays, bookings only the copy has are
  // added, the result is uploaded. 'copy': this device takes the older copy.
  function resolveOlder(mode) {
    var older = (loadState().lastError || {}).older;
    if (older && (mode === 'combine' || mode === 'copy')) _answer = { mode: mode, hash: older.hash };
    return sync();
  }

  // Full sync: pull remote → merge with local → push merged → store it here.
  function sync() {
    if (!_transport) return Promise.reject(new Error('not-configured'));
    if (!Vault || !Vault.isUnlocked()) return Promise.reject(new Error('locked'));
    if (_waiting) applyWaiting();
    if (_syncing || _waiting) { _again = true; return Promise.resolve({ skipped: true, waiting: !!_waiting }); }
    _syncing = true; _again = false;
    emit({ type: 'start' });

    var transport = _transport;
    try { seedBase(buildSnapshot(), loadState()); } catch (e) { /* best effort */ }

    return accountId().then(function (account) {
      return transport.get(account).then(function (remote) {
        return remote ? withRemote(transport, account, remote, false) : firstPush(transport, account, 0, false);
      });
    }).then(function (done) {
      var result = done.result;
      // disconnected, connected elsewhere, or a backup is being restored
      if (_transport !== transport) return { skipped: true, appliedLocal: false };
      if (!Vault.isUnlocked()) throw new Error('locked');
      if (!gateOpen() && showsChange(done)) {
        _waiting = done; pollGate();
        result.waiting = true; result.appliedLocal = false;
        return result;
      }
      return store(done).then(function (a) {
        result.appliedLocal = a.changed;
        if (a.conflicts.length) result.conflicts = (result.conflicts || []).concat(a.conflicts);
        return result;
      });
    }).then(function (result) {
      setLastError(null);
      _syncing = false; emit({ type: 'done', result: result });
      if (_again && !_waiting) { _again = false; scheduleSync(); }
      return result;
    }).catch(function (e) {
      // Remember the failure so the UI can show it - background syncs used to
      // swallow every error behind a green "Enabled" badge (FINDINGS H-6).
      setLastError(e);
      _syncing = false; emit({ type: 'error', error: e });
      throw e;
    });
  }

  // Nothing at the destination yet. Register the write-auth key (TOFU) so the
  // account is protected from creation onward. The server has no record, so its
  // revision is 0 - also for a device that synced before (a new Worker / KV
  // namespace): pushing our own old revision got a 409 without data and failed
  // for good.
  function firstPush(transport, account, baseRev, retried) {
    var local = buildSnapshot();
    return put(transport, account, baseRev, local, true).then(function (r) {
      if (r.conflict) {
        if (retried) throw new Error('sync-conflict');
        // the record vanished between our get and put, or another device was first
        return r.blob ? withRemote(transport, account, { rev: r.serverRev, blob: r.blob }, true) : firstPush(transport, account, r.serverRev || 0, true);
      }
      return { transport: transport, from: local, target: local, rev: r.rev, result: { ok: true, rev: r.rev, conflicts: [], retried: retried || undefined } };
    });
  }

  function withRemote(transport, account, remote, retried) {
    return decryptBlob(remote.blob).then(function (remoteSnap) {
      // The local data as it is now, after the request.
      var local = buildSnapshot(), state = loadState();
      var remoteData = remoteSnap.data || {};
      var end = function (target, rev, result) {
        result.ok = true; result.rev = rev;
        if (retried) result.retried = true;
        return { transport: transport, from: local, target: target, rev: rev, result: result };
      };
      var restore = state.restore;
      if (sameData(local.data, remoteData)) return end(remoteSnap, remote.rev, { unchanged: true });
      var cost = !restore && isOlder(state, remote, remoteData) ? olderCost(local.data, remoteData) : null, combine = false;
      if (cost) {
        cost.hash = snapshotHash(remoteSnap);
        if (!_answer || _answer.hash !== cost.hash) {
          var old = new Error(__('soError', 'The copy at the sync destination is older than the last sync on this device. Nothing was changed; decide what should happen.'));
          old.code = 'older-copy'; old.older = cost;
          throw old;
        }
        if (_answer.mode === 'copy') return end(remoteSnap, remote.rev, { pulled: true });
        combine = true;
        Object.keys(SETTINGS).forEach(function (k) { remoteSnap.data[k] = local.data[k]; });
      }
      // No local edits since the last sync: take the remote state as-is
      // (propagates edits AND deletions made on other devices).
      if (!restore && !combine && state.lastHash && snapshotHash(local) === state.lastHash) return end(remoteSnap, remote.rev, { pulled: true });
      // The local side was read just now, so it counts as the newer one - also
      // on a device whose clock is behind.
      local.updatedAt = Math.max(local.updatedAt, (remoteSnap.updatedAt || 0) + 1);
      var m = restore
        ? { merged: { v: 1, updatedAt: local.updatedAt, device: deviceId(), data: restoredData(local.data, remoteData, restore) }, conflicts: [] }
        : mergeSnapshots(local, remoteSnap, combine ? null : loadBase()); // no base: this device's version of everything else stays
      // The other device has all of it already. H-2: an account created before
      // write-auth (protected === false; an older Worker does not say) is
      // claimed with a write all the same.
      if (sameData(m.merged.data, remoteData) && remote.protected !== false) return end(remoteSnap, remote.rev, { pulled: true, conflicts: m.conflicts });
      return put(transport, account, remote.rev, m.merged, remote.protected === false).then(function (r) {
        if (r.conflict) {
          // Another device wrote between our get and put - merge again and retry
          // once. A third device was faster again: nothing was uploaded, and the
          // sync state stays as it was, so the next sync merges again.
          if (retried) throw new Error('sync-conflict');
          return r.blob ? withRemote(transport, account, { rev: r.serverRev, blob: r.blob }, true) : firstPush(transport, account, r.serverRev || 0, true);
        }
        return end(m.merged, r.rev, { conflicts: m.conflicts });
      }).catch(function (e) {
        // Not uploaded, but the other device's changes are here: show them.
        if (!e.shown && !restore && _transport === transport && Vault.isUnlocked() && gateOpen()) { e.shown = true; apply({ from: local, target: m.merged }); }
        throw e;
      });
    });
  }

  function put(transport, account, baseRev, snapshot, register) {
    return encryptSnapshot(snapshot).then(function (blob) {
      return buildAuth(account, baseRev, blob, !!register).then(function (auth) {
        return transport.put(account, baseRev, blob, auth).then(function (r) {
          if (!r) throw new Error('sync-conflict');
          if (r.unauthorized) throw new Error('sync-unauthorized');
          return r;
        });
      });
    });
  }

  // ---- error state for the UI ---------------------------------------------
  function setLastError(e) {
    var st = loadState();
    if (e) {
      st.lastError = { message: String((e && e.message) || e || 'error').slice(0, 200), at: Date.now() };
      if (e.code) st.lastError.code = String(e.code);
      if (e.older) st.lastError.older = e.older;
    }
    else if (!st.lastError) return;
    else delete st.lastError;
    saveState(st);
  }
  // Pure: badge status from a sync state. 'error' while the last attempt
  // failed after the last success, 'ok' after a success, else 'never'.
  function statusOf(state) {
    state = state || {};
    var err = state.lastError;
    if (err && !(state.lastSyncAt > err.at)) return { state: 'error', message: err.message, at: err.at };
    if (state.lastSyncAt) return { state: 'ok', at: state.lastSyncAt };
    return { state: 'never' };
  }

  // ---- scheduling ----------------------------------------------------------
  // Debounced background sync, e.g. after the user changed data. Errors are
  // recorded by sync() itself (see setLastError), so nothing is lost here.
  // A Worker without storage answers every sync with 501, and background syncs
  // run on each data change, so the console filled with 501s. They stay off
  // until a sync the user starts (Sync now, start-up) gets through again.
  function storageMissing() {
    var err = loadState().lastError;
    return !!(err && err.code === 'no-storage');
  }
  var _debounced = null;
  function scheduleSync(delayMs) {
    if (!isConfigured() || !Vault || !Vault.isUnlocked() || storageMissing()) return false;
    if (_debounced) clearTimeout(_debounced);
    _debounced = setTimeout(function () { _debounced = null; sync().catch(function () {}); }, typeof delayMs === 'number' ? delayMs : 4000);
    return true;
  }

  // Pull once right after unlock, BEFORE the app's catch-up writers (interest,
  // dividends, savings plans) book anything - otherwise each device books the
  // same period on its own and the merge doubles it (FINDINGS H-6, C-3).
  // Re-arms the transport from the saved config (opts.endpoint as fallback).
  // Never rejects and never waits longer than opts.timeoutMs: a dead Worker
  // must not keep the app from opening. Resolves { ran, ok, result, error,
  // timedOut }; a sync that outlives the timeout keeps running and announces
  // its result through onChange as usual.
  function syncOnStart(opts) {
    opts = opts || {};
    if (!isConfigured()) {
      var cfg = getConfig();
      var endpoint = cfg && cfg.provider === 'worker' ? (cfg.endpoint || opts.endpoint) : null;
      if (endpoint) configure({ provider: 'worker', endpoint: endpoint });
    }
    if (!Vault || !Vault.isUnlocked()) return Promise.resolve({ ran: false });
    return rearm().then(function () { return startupRun(opts); }, function () { return { ran: false }; });
  }
  function startupRun(opts) {
    if (!isConfigured()) return Promise.resolve({ ran: false });
    var ms = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 8000;
    var timer = null;
    var run = sync().then(
      function (result) { return { ran: true, ok: true, result: result }; },
      function (e) { return { ran: true, ok: false, error: String((e && e.message) || e) }; }
    );
    var timeout = new Promise(function (res) { timer = setTimeout(function () { res({ ran: true, ok: false, timedOut: true }); }, ms); });
    return Promise.race([run, timeout]).then(function (r) { if (timer) clearTimeout(timer); return r; });
  }

  function hasLocalChanges() {
    var state = loadState();
    return snapshotHash(buildSnapshot()) !== state.lastHash;
  }

  // ---- auto-sync wiring ----------------------------------------------------
  var _autoBound = false;
  function enableAutoSync() {
    if (_autoBound || typeof window === 'undefined') return;
    _autoBound = true;
    // Called at mount, before the user can edit anything: the best moment to
    // recognise an untouched pre-upgrade state (see seedBase).
    try { if (!Vault || Vault.isUnlocked()) seedBase(); } catch (e) { /* best effort */ }
    function schedule() { scheduleSync(); }
    window.addEventListener('online', schedule);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden' && hasLocalChanges() && !storageMissing()) {
          if (window.MaerminPWA && window.MaerminPWA.requestBackgroundSync) {
            window.MaerminPWA.requestBackgroundSync('maermin-sync');
          }
          sync().catch(function () {});
        }
      });
    }
    if (window.MaerminPWA && window.MaerminPWA.on) {
      window.MaerminPWA.on('sync', function (tag) { if (tag === 'maermin-sync') sync().catch(function () {}); });
    }
    return schedule;
  }

  if (Vault && typeof Vault.onLock === 'function') Vault.onLock(dropWaiting);

  var api = {
    // config
    configure: configure, isConfigured: isConfigured, getConfig: getConfig, disconnect: disconnect, rearm: rearm, verifyMac: verifyMac,
    // transports (exported for custom wiring / tests)
    WorkerTransport: WorkerTransport,
    // ops
    sync: sync, hasLocalChanges: hasLocalChanges, getState: loadState, deviceId: deviceId,
    accountId: accountId, enableAutoSync: enableAutoSync, onChange: onChange,
    retireAccount: retireAccount, startOverAfterRotation: startOverAfterRotation,
    syncOnStart: syncOnStart, scheduleSync: scheduleSync, statusOf: statusOf,
    // storing a result while the app is in use
    setApplyGate: setApplyGate, prepareRestore: prepareRestore, pause: pause, applyWaiting: applyWaiting, whenApplied: whenApplied, dropWaiting: dropWaiting,
    resolveOlder: resolveOlder, olderNames: olderNames,
    lostChanges: lostChanges, conflictText: conflictText,
    // pure core (tested)
    applySnapshot: applySnapshot, syncableKey: syncableKey, lastDropped: function () { return _lastDropped.slice(); },
    buildSnapshot: buildSnapshot, snapshotHash: snapshotHash, mergeSnapshots: mergeSnapshots, keyHashes: keyHashes, seedBase: seedBase, LEGACY_SYNC_KEYS: LEGACY_SYNC_KEYS,
    unionTransactions: unionTransactions, withIds: withIds, contentHash: contentHash,
    trackTxChanges: trackTxChanges, mergeTxMeta: mergeTxMeta, TX_META_KEY: TX_META_KEY,
    STATE_KEY: STATE_KEY
  };

  if (typeof window !== 'undefined') window.MaerminSync = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
