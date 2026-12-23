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
// PULL, MERGE (transactions are unioned so entries are never lost; other keys
// use last-write-wins by blob timestamp) and re-push. A conflict report is
// surfaced for the UI.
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
    return (Storage && typeof Storage.isSensitive === 'function') ? Storage.isSensitive(k) : true;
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
    if (loadBase() || !state || !state.lastHash) return false;
    localSnap = localSnap || buildSnapshot();
    var data = localSnap.data || {};
    var legacy = {};
    Object.keys(data).forEach(function (k) { if (LEGACY_SYNC_KEYS.indexOf(k) > -1) legacy[k] = data[k]; });
    var keys = null;
    if (contentHash(JSON.stringify(data)) === state.lastHash) keys = Object.keys(data);
    else if (contentHash(JSON.stringify(legacy)) === state.lastHash) keys = Object.keys(legacy);
    if (!keys) return false;
    var all = keyHashes(localSnap), base = {};
    keys.forEach(function (k) { base[k] = all[k]; });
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
    return { v: 1, updatedAt: Date.now(), device: deviceId(), data: data };
  }
  function snapshotHash(snapshot) {
    return contentHash(JSON.stringify(snapshot.data || {}));
  }
  function encryptSnapshot(snapshot) {
    if (!Vault || !Vault.isUnlocked()) return Promise.reject(new Error('locked'));
    return Vault.encryptJSON(snapshot);
  }
  function decryptBlob(blob) {
    return Vault.decryptJSON(blob).then(function (snap) {
      // SEC-017: the account was retired by a key rotation on another device.
      if (snap && snap.rotated) {
        var e = new Error(__('syncRotated', 'This vault\'s encryption key was changed on another device, so sync stopped here. Restore that device\'s encrypted backup on this one, or set this device up again.'));
        e.code = 'sync-rotated';
        throw e;
      }
      return snap;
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
    var map = {}, changed = false;
    (nextTxs || []).forEach(function (tx) {
      if (!tx || tx.id == null) return;
      var id = String(tx.id), json = JSON.stringify(tx);
      map[id] = json;
      if (prevMap && prevMap[id] !== undefined && prevMap[id] !== json) { meta.edited[id] = now; changed = true; }
      // Re-added / restored: drop the tombstone and stamp an edit newer than it,
      // so another device's copy of the tombstone cannot delete it again.
      if (meta.deleted[id] !== undefined) { delete meta.deleted[id]; meta.edited[id] = now; changed = true; }
    });
    if (prevMap) {
      Object.keys(prevMap).forEach(function (id) {
        if (map[id] === undefined) { meta.deleted[id] = now; delete meta.edited[id]; changed = true; }
      });
    }
    return { meta: pruneTxMeta(meta, now), map: map, changed: changed };
  }

  function unionTransactions(localStr, remoteStr, localMeta, remoteMeta) {
    var local = parseArray(localStr) || [];
    var remote = parseArray(remoteStr) || [];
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

  // Per-key content hashes of a snapshot's data: recorded after every
  // successful sync as the common BASE for the next three-way merge.
  function keyHashes(snapshot) {
    var data = (snapshot && snapshot.data) || {}, out = {};
    Object.keys(data).forEach(function (k) { out[k] = contentHash(String(data[k])); });
    return out;
  }

  // Three-way merge. With `base` (the per-key hashes of the last synced state)
  // each non-transaction key takes the side that actually CHANGED since then:
  // only remote changed -> remote, only local -> local. Only a true conflict
  // (both changed) falls back to snapshot recency. Without a base (first sync
  // after an upgrade) the old last-write-wins applies. The old code compared a
  // local snapshot built at merge time ("now") with the remote push time, so
  // local ALWAYS won and edits made on other devices were silently dropped.
  function mergeSnapshots(localSnap, remoteSnap, base) {
    var conflicts = [];
    var localData = (localSnap && localSnap.data) || {};
    var remoteData = (remoteSnap && remoteSnap.data) || {};
    var remoteNewer = (remoteSnap.updatedAt || 0) >= (localSnap.updatedAt || 0);
    var mergedData = {};

    var keys = {};
    Object.keys(localData).forEach(function (k) { keys[k] = true; });
    Object.keys(remoteData).forEach(function (k) { if (syncableKey(k)) keys[k] = true; });

    Object.keys(keys).forEach(function (k) {
      var lv = localData[k], rv = syncableKey(k) ? remoteData[k] : undefined;
      if (lv === undefined) { mergedData[k] = rv; return; }
      if (rv === undefined) { mergedData[k] = lv; return; }
      if (lv === rv) { mergedData[k] = lv; return; }

      if (k === TX_META_KEY) {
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
  var _appliedLocal = false; // set when a sync run rewrote local data
  function applySnapshot(snapshot) {
    _appliedLocal = true;
    var data = (snapshot && snapshot.data) || {};
    var dropped = [];
    Object.keys(data).forEach(function (k) {
      if (!syncableKey(k)) { dropped.push(k); return; }
      // the synced copy replaces a record that cannot be read here
      if (Storage && Storage.releaseDamaged) Storage.releaseDamaged(k);
      try { localStorage.setItem(k, data[k]); } catch (e) {}
    });
    if (dropped.length) _lastDropped = dropped;
    if (Storage && Storage.flush) Storage.flush();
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

  // Full sync: pull remote → merge with local → push merged. Rev-safe.
  function sync() {
    if (!_transport) return Promise.reject(new Error('not-configured'));
    if (!Vault || !Vault.isUnlocked()) return Promise.reject(new Error('locked'));
    if (_syncing) { _again = true; return Promise.resolve({ skipped: true }); }
    _syncing = true; _again = false;
    _appliedLocal = false;
    emit({ type: 'start' });

    var state = loadState();
    var localSnap = buildSnapshot();
    try { seedBase(localSnap, state); } catch (e) { /* best effort */ }

    return accountId().then(function (account) {
      return _transport.get(account).then(function (remote) {
        var pipeline;
        if (!remote) {
          // First push — nothing remote yet. Register the write-auth key (TOFU)
          // so this account is protected from creation onward. The server has
          // no record, so its revision is 0 - also for a device that synced
          // before (a new Worker / KV namespace): pushing our own old revision
          // got a 409 without data and failed for good.
          pipeline = pushSnapshot(account, 0, localSnap, [], true);
        } else {
          return decryptBlob(remote.blob).then(function (remoteSnap) {
            // Read the local data again: it may have changed while the request
            // was under way. From here to applySnapshot nothing waits.
            localSnap = buildSnapshot();
            var localHash = snapshotHash(localSnap);
            var remoteHash = snapshotHash(remoteSnap);
            if (localHash === remoteHash) {
              // identical content — just align rev locally, no write.
              state.rev = remote.rev; state.lastHash = localHash; state.lastSyncAt = Date.now();
              saveBase(keyHashes(localSnap));
              saveState(state);
              return { ok: true, unchanged: true, rev: remote.rev };
            }
            if (state.lastHash && localHash === state.lastHash) {
              // No local edits since the last sync: take the remote state as-is
              // (propagates edits AND deletions made on other devices).
              applySnapshot(remoteSnap);
              state.rev = remote.rev; state.lastHash = remoteHash; state.lastSyncAt = Date.now();
              saveBase(keyHashes(remoteSnap));
              saveState(state);
              return { ok: true, pulled: true, rev: remote.rev };
            }
            var m = mergeSnapshots(localSnap, remoteSnap, loadBase());
            applySnapshot(m.merged);
            // H-2: an account created before write-auth (protected === false;
            // an older Worker does not say) is claimed with this write.
            return pushSnapshot(account, remote.rev, m.merged, m.conflicts, remote.protected === false);
          });
        }
        return pipeline;
      });
    }).then(function (result) {
      if (result && typeof result === 'object') result.appliedLocal = _appliedLocal;
      setLastError(null);
      _syncing = false; emit({ type: 'done', result: result });
      if (_again) { _again = false; scheduleSync(); }
      return result;
    }).catch(function (e) {
      // Remember the failure so the UI can show it - background syncs used to
      // swallow every error behind a green "Enabled" badge (FINDINGS H-6).
      setLastError(e);
      _syncing = false; emit({ type: 'error', error: e });
      throw e;
    });
  }

  // ---- error state for the UI ---------------------------------------------
  function setLastError(e) {
    var st = loadState();
    if (e) {
      st.lastError = { message: String((e && e.message) || e || 'error').slice(0, 200), at: Date.now() };
      if (e.code) st.lastError.code = String(e.code);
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

  function pushSnapshot(account, baseRev, snapshot, conflicts, register, retried) {
    return encryptSnapshot(snapshot).then(function (blob) {
      return buildAuth(account, baseRev, blob, !!register).then(function (auth) {
        return _transport.put(account, baseRev, blob, auth).then(function (r) {
          if (r && r.conflict && !r.blob) {
            // The record vanished between our get and put: nothing to merge,
            // upload ours as a first push against the server's revision (once).
            if (retried) throw new Error('sync-conflict');
            return pushSnapshot(account, r.serverRev || 0, snapshot, conflicts, true, true);
          }
          if (r && r.conflict) {
            // Another device wrote between our get and put — merge again and retry once.
            return decryptBlob(r.blob).then(function (serverSnap) {
              // the current local data, not the copy from before the upload
              var m = mergeSnapshots(buildSnapshot(), serverSnap, loadBase());
              applySnapshot(m.merged);
              return encryptSnapshot(m.merged).then(function (blob2) {
                // Retry against the server's rev — the account already exists, so
                // prove possession with a MAC (no key registration this time).
                return buildAuth(account, r.serverRev, blob2, false).then(function (auth2) {
                  return _transport.put(account, r.serverRev, blob2, auth2).then(function (r2) {
                    if (r2 && r2.unauthorized) throw new Error('sync-unauthorized');
                    // A third device was faster again: nothing was uploaded. The
                    // sync state stays as it was, so the next sync merges again.
                    if (!r2 || r2.conflict) throw new Error('sync-conflict');
                    var st = loadState();
                    st.rev = r2.rev; st.lastHash = snapshotHash(m.merged); st.lastSyncAt = Date.now();
                    saveBase(keyHashes(m.merged));
                    saveState(st);
                    return { ok: true, rev: r2.rev, conflicts: conflicts.concat(m.conflicts), retried: true };
                  });
                });
              });
            });
          }
          if (r && r.unauthorized) throw new Error('sync-unauthorized');
          var state = loadState();
          state.rev = r.rev; state.lastHash = snapshotHash(snapshot); state.lastSyncAt = Date.now();
          saveBase(keyHashes(snapshot));
          saveState(state);
          return { ok: true, rev: r.rev, conflicts: conflicts };
        });
      });
    });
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
    // pure core (tested)
    applySnapshot: applySnapshot, syncableKey: syncableKey, lastDropped: function () { return _lastDropped.slice(); },
    buildSnapshot: buildSnapshot, snapshotHash: snapshotHash, mergeSnapshots: mergeSnapshots, keyHashes: keyHashes, seedBase: seedBase, LEGACY_SYNC_KEYS: LEGACY_SYNC_KEYS,
    unionTransactions: unionTransactions, contentHash: contentHash,
    trackTxChanges: trackTxChanges, mergeTxMeta: mergeTxMeta, TX_META_KEY: TX_META_KEY,
    STATE_KEY: STATE_KEY
  };

  if (typeof window !== 'undefined') window.MaerminSync = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
