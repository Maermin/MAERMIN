// ============================================================================
// MAERMIN — Merging lists between devices  (window.MaerminSyncLists)
// ----------------------------------------------------------------------------
// Sync stores each list (portfolios, accounts, savings plans ...) as one value.
// When two devices changed the same list since the last sync, taking one side
// whole loses what the other one added. merge() compares entry by entry with
// the last synced state instead:
//   changed or deleted on one side only -> that side counts
//   changed on both                     -> one version stays, and is reported
//   edited on one side, deleted on the other -> the edited entry stays, reported
//
// "Added here" and "deleted there" look the same without the last synced state,
// so the merge base (maermin_sync_base, device-local, never uploaded) also
// holds a hash per entry. Without it, or for a value of an unexpected shape,
// merge() returns null and the caller decides about the value as a whole.
//
// Not listed here on purpose: values whose parts only make sense together
// (target allocations add up to 100 %, employee equity links its records).
//
// Pure, no storage access. Node: test/sync-merge-lists.test.js
// ============================================================================
(function () {
  'use strict';

  // in: the field that holds the entries (none: the value itself)
  // id: how an entry of a list is recognised; no id: an object keyed by entry
  // drop: fields that do not make two entries different
  // newest: the list is kept newest first by this field
  function byId(e) { return e && typeof e === 'object' && e.id != null && e.id !== '' ? String(e.id) : null; }
  var LISTS = {
    maermin_portfolios:        { id: byId },
    maermin_networth_accounts: { id: byId },
    maermin_savings_plans:     { id: byId },
    investmentGoals:           { id: byId },
    // a symbol is on the watchlist once, whichever device put it there
    maermin_watchlist:         { id: function (e) { return e && e.symbol ? String(e.symbol).toLowerCase() : null; }, drop: ['id', 'addedAt'] },
    maermin_rules:             { in: 'rules', id: byId },
    maermin_real_assets:       { in: 'assets', id: byId },
    maermin_custom_categories: { in: 'categories', id: byId },
    maermin_corporate_actions: { in: 'actions', id: byId },
    maermin_corporate_events:  { in: 'events', id: byId },
    maermin_fsa:               { in: 'brokers', id: byId },
    maermin_trash:             { id: byId, newest: 'deletedAt' },
    maermin_import_log:        { id: byId, newest: 'at' },
    maermin_div_skipped:       { id: function (e) { return typeof e === 'string' ? e : null; } },
    maermin_kap_foreign:       { id: function (e) { return typeof e === 'string' ? e : null; } },
    maermin_basiszins_overrides: {},
    maermin_notes:             {},
    maermin_journal:           {},
    maermin_tags:              { in: 'tags' },
    maermin_bonds:             { in: 'bonds' },
    maermin_fund_types:        {},
    maermin_vap_records:       {},
    maermin_ter_overrides:     {},
    maermin_tax_overrides:     {}
  };
  function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function isObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

  // The same content in another key order is the same content.
  function canonical(v) {
    if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
    if (isObject(v)) return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + canonical(v[k]); }).join(',') + '}';
    return JSON.stringify(v === undefined ? null : v);
  }

  // { ids, map: id -> { value, text }, rest } or null when the value does not
  // have the expected shape (or two entries share an id).
  function read(key, str) {
    var def = has(LISTS, key) ? LISTS[key] : null, v;
    if (!def || typeof str !== 'string') return null;
    try { v = JSON.parse(str); } catch (e) { return null; }
    var rest = null;
    if (def.in) {
      if (!isObject(v) || !has(v, def.in)) return null;
      rest = Object.assign({}, v); delete rest[def.in];
      v = v[def.in];
    }
    var out = { ids: [], map: Object.create(null), rest: rest };
    function add(id, value) {
      if (id === null || out.map[id]) return false;
      var seen = value;
      if (def.drop) { seen = Object.assign({}, value); def.drop.forEach(function (f) { delete seen[f]; }); }
      out.ids.push(id); out.map[id] = { value: value, text: canonical(seen) };
      return true;
    }
    if (def.id) return Array.isArray(v) && v.every(function (e) { return add(def.id(e), e); }) ? out : null;
    return isObject(v) && Object.keys(v).every(function (k) { return add(k, v[k]); }) ? out : null;
  }

  function write(key, ids, map, rest) {
    var def = LISTS[key], v;
    if (def.id) {
      v = ids.map(function (id) { return map[id]; });
      if (def.newest) v.sort(function (a, b) { return (b[def.newest] || 0) - (a[def.newest] || 0); });
    } else {
      v = {}; ids.forEach(function (id) { v[id] = map[id]; });
    }
    if (def.in) { var o = Object.assign({}, rest); o[def.in] = v; v = o; }
    return JSON.stringify(v);
  }

  // The hashes of the entries, for the merge base: { id: hash } or null.
  function entries(key, str, hash) {
    var r = read(key, str);
    if (!r) return null;
    var out = {};
    r.ids.forEach(function (id) { out[id] = hash(r.map[id].text); });
    return out;
  }

  // What the user calls the entry; '' when it has no name of its own.
  function nameOf(key, id, value) {
    if (LISTS[key].id) return String((value && (value.name || value.label || value.displaySymbol || value.symbolName || value.symbol)) || '');
    return key === 'maermin_journal' ? id.replace(/^[^-]*-/, '').toUpperCase() : id.replace(/\|/g, ' ');
  }

  // base: entries() of the last synced value. preferRemote: whose version stays
  // when both changed the same entry. Returns { str, local: [names], remote:
  // [names] } - the entries where this side's version won over a change of the
  // other one - or null when the value cannot be merged by entry.
  function merge(key, localStr, remoteStr, base, preferRemote, hash) {
    var l = base && read(key, localStr), r = l && read(key, remoteStr);
    if (!r || canonical(l.rest) !== canonical(r.rest)) return null;
    var ids = [], map = {}, kept = { local: [], remote: [] };
    l.ids.concat(r.ids.filter(function (id) { return !l.map[id]; })).forEach(function (id) {
      var a = l.map[id], b = r.map[id], was = has(base, id) ? base[id] : undefined, take;
      var sameAsBase = function (e) { return (e ? hash(e.text) : undefined) === was; };
      if (a && b && a.text === b.text) take = a;
      else if (sameAsBase(a)) take = b;
      else if (sameAsBase(b)) take = a;
      else {
        take = !b || (a && !preferRemote) ? a : b;
        kept[take === a ? 'local' : 'remote'].push(nameOf(key, id, take.value));
      }
      if (take) { ids.push(id); map[id] = take.value; }
    });
    return { str: write(key, ids, map, l.rest), local: kept.local, remote: kept.remote };
  }

  var api = { KEYS: Object.keys(LISTS), entries: entries, merge: merge };
  if (typeof window !== 'undefined') window.MaerminSyncLists = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
