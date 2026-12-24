// ============================================================================
// MAERMIN — Live price sources  (window.MaerminPriceSources)
// ----------------------------------------------------------------------------
// What one price refresh asks for, per source, moved out of renderer.js
// (REVIEW 2026-12 C-02): the exchange rate, crypto (CoinGecko, then the Yahoo
// pair), stocks and commodities (Yahoo through the Worker), CS2 skins, and the
// last known price for what no source answered. The renderer keeps the state,
// the notices and the storage.
//
// Every function returns { prices: { key: EUR } , ... } and changes nothing
// else (stocks/crypto remember symbols Yahoo does not list, see
// close-history.js noListing). Prices are EUR; a quote whose currency has no
// rate is left out, never guessed.
// Everything it needs comes in as an argument, so it is tested in
// test/price-sources.test.js without a browser.
// ============================================================================
(function () {
  'use strict';

  var FX_URL = 'https://open.er-api.com/v6/latest/USD';
  var SUFFIXES = ['.DE', '.L', '.PA', '.AS', '.ST', '.CO'];
  var CHUNK = 6;           // symbols asked at the same time

  function base(url) {
    var b = String(url || '').trim().replace(/\/$/, '');
    return b.length > 5 ? b : '';
  }
  function nameOf(pos) { return String((pos && (pos.symbol || pos.name)) || ''); }
  function nop() {}

  async function inChunks(list, fn) {
    for (var i = 0; i < list.length; i += CHUNK) await Promise.all(list.slice(i, i + CHUNK).map(fn));
  }

  // USD table of the day: { EUR, rates } or null. `rates` is units per 1 USD.
  async function usdRates(o) {
    // A request that never answers must not keep the refresh (and every later
    // one) waiting (audit 2026-10-24 BUG-8).
    var res = await o.fetch(FX_URL, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    var data = await res.json();
    if (data.result !== 'success' || !data.rates || !data.rates.EUR) return null;
    return { EUR: data.rates.EUR, rates: data.rates };
  }

  // Newest daily close of one Yahoo symbol in EUR. The status belongs to THIS
  // call: several run at once, and a shared "last status" let a 404 for one
  // symbol mark another one, whose request had timed out, as not listed.
  async function yahooLast(symbol, ms, o) {
    var out = { eur: null, status: 0 };
    var res = await o.fetch(base(o.workerBase) + '?action=yf&symbol=' + encodeURIComponent(symbol) + '&interval=1d&range=5d', { signal: AbortSignal.timeout(ms) });
    out.status = res.status;
    if (!res.ok) return out;
    var data = await res.json();
    var last = data.prices && data.prices[data.prices.length - 1];
    if (last && last.price > 0) out.eur = o.quoteEUR(last.price, data.currency || 'USD');
    return out;
  }

  // Crypto. Prices are asked per CoinGecko id; a stored ticker ("BTC" from the
  // exchange sync or an import) is mapped to its id ("bitcoin") and the price
  // is stored under the id AND the stored symbol.
  // o: { coinGecko: (path, params, opts) => data, toId, pairOf, usdToEur,
  //      quoteEUR, workerBase, fetch, noListing, log }
  // -> { prices, busy (rate limited and something unpriced), noWorker }
  async function crypto(positions, o) {
    var log = o.log || nop, prices = {}, symsById = {}, priced = {}, limited = false, noWorker = false;
    (positions || []).forEach(function (pos) {
      var sym = nameOf(pos).trim(), id = o.toId(sym);
      if (id) (symsById[id] = symsById[id] || []).push(sym);
    });
    function put(id, eur) {
      [id].concat(symsById[id] || []).forEach(function (k) { prices[k] = eur; prices[k.toLowerCase()] = eur; });
      priced[id] = true;
    }
    function open() { return Object.keys(symsById).filter(function (id) { return !priced[id]; }); }
    var ids = Object.keys(symsById);
    if (!ids.length) return { prices: prices, busy: false, noWorker: false };
    try {
      // CoinGecko through the Worker (?action=cg: cached, refusals answered with
      // the last good copy), via the shared queue at high priority so charts and
      // history wait behind the prices.
      var data = await o.coinGecko('simple/price', { ids: ids.join(','), vs_currencies: 'eur,usd', include_24hr_change: 'true' }, { priority: 'high', timeoutMs: 20000 });
      Object.keys(data && typeof data === 'object' ? data : {}).forEach(function (id) {
        var q = data[id] || {};
        var eur = q.eur || (q.usd * o.usdToEur); // no rate: 0, not a price
        if (eur > 0) put(id, eur);
      });
      log('[PRICES] Crypto prices fetched:', Object.keys(priced).length);
    } catch (e) {
      noWorker = !!(e && e.noWorker);
      limited = !!(e && e.rateLimited);
      if (!noWorker) console.error('[PRICES] CoinGecko error:', e);
    }
    // Coins CoinGecko did not price this run (rate limit, unknown id): the Yahoo
    // USD pair through the Worker, the source the daily crypto history already
    // uses (AUDIT BUG-035).
    if (base(o.workerBase) && o.pairOf) {
      await Promise.all(open().map(async function (id) {
        var pair = o.pairOf(symsById[id][0] || id);
        if (!pair || (o.noListing && o.noListing.has(pair))) return;
        try {
          var r = await yahooLast(pair, 8000, o);
          if (r.status === 404 && o.noListing) o.noListing.mark(pair);
          if (r.eur > 0) put(id, r.eur);
        } catch (e) { /* stays unpriced, reported by the caller */ }
      }));
    }
    return { prices: prices, busy: limited && open().length > 0, noWorker: noWorker };
  }

  // Stocks, all of them, a few at a time. A resolved exchange suffix is kept by
  // the caller so ".DE/.L/.PA…" is never probed twice for the same symbol. A
  // "stock" whose symbol cannot be a ticker (a CS2 skin filed as a stock) is not
  // sent at all: it cost 7 requests per refresh, every one a 404.
  // o: { fetch, workerBase, quoteEUR, isTicker, suffixes, legacy, noListing, log }
  // -> { prices, suffixes (the map with new entries, or null), notTickers }
  async function stocks(positions, o) {
    var log = o.log || nop, prices = {}, list = positions || [];
    var known = Object.assign({}, o.suffixes || {}), legacy = o.legacy || {}, found = false;
    async function last(symbol, ms) {
      try { return await yahooLast(symbol, ms, o); } catch (e) { return { eur: null, status: 0 }; }
    }
    async function resolve(pos) {
      var sym = nameOf(pos).toUpperCase();
      if (!base(o.workerBase) || !o.isTicker(sym) || (o.noListing && o.noListing.has(sym))) return;
      var dotted = sym.indexOf('.') !== -1;
      var mapped = !dotted && (known[sym] || legacy[sym]);
      var r = await last(mapped || sym, 8000);
      var eur = r.eur, all404 = r.status === 404;
      // Probe the suffixes only when nothing is known AND the bare symbol failed.
      for (var i = 0; !eur && !dotted && !mapped && i < SUFFIXES.length; i++) {
        r = await last(sym + SUFFIXES[i], 6000);
        if (r.eur) { eur = r.eur; known[sym] = sym + SUFFIXES[i]; found = true; }
        else if (r.status !== 404) all404 = false;
      }
      if (eur > 0) {
        prices[sym.toLowerCase()] = eur; prices[sym] = eur;
        log('[PRICES] Stock (YF):', sym, '→', eur.toFixed(2), 'EUR');
      } else if (all404 && o.noListing) o.noListing.mark(sym);
    }
    await inChunks(list, resolve);
    return {
      prices: prices, suffixes: found ? known : null,
      notTickers: list.map(nameOf).filter(function (s) { return s && !o.isTicker(s); })
    };
  }

  // Commodities, all of them: Yahoo futures. o: { fetch, workerBase, quoteEUR, symbols, log }
  async function commodities(positions, o) {
    var log = o.log || nop, prices = {};
    if (base(o.workerBase)) await inChunks(positions || [], async function (pos) {
      var sym = nameOf(pos).toUpperCase().trim();
      try {
        var eur = (await yahooLast((o.symbols || {})[sym] || sym, 8000, o)).eur;
        if (!(eur > 0)) return;
        prices[sym] = eur; prices[sym.toLowerCase()] = eur;
        log('[PRICES] Commodity (YF):', sym, '→', eur.toFixed(2), 'EUR');
      } catch (e) { console.warn('[PRICES] YF commodity failed for', sym, '—', e.message); }
    });
    return { prices: prices };
  }

  // CS2 skins from the loaded price list (USD), stored under the ORIGINAL
  // symbol so positions keep resolving. o: { priceOf: name => USD, quoteEUR }
  function skins(positions, o) {
    var prices = {}, matched = 0;
    var names = (positions || []).map(function (s) { return nameOf(s).trim(); }).filter(Boolean);
    names.forEach(function (name) {
      var usd = o.priceOf(name);
      if (!(usd > 0)) { console.warn('[PRICES] CS2: not in the price list:', name); return; }
      var eur = o.quoteEUR(usd, 'USD');
      if (!(eur > 0)) return; // no rate: keep the last price
      prices[name.toLowerCase()] = eur; prices[name] = eur;
      matched++;
    });
    return { prices: prices, matched: matched, total: names.length };
  }

  // Positions without a price in `have` get the newest one from `sources` (maps
  // in order). When a source has no price this round, dropping to "no price"
  // would silently collapse the portfolio value. The caller must not stamp
  // these as fetched, so their "stale" badge stays honest.
  function carryForward(positions, have, sources) {
    var prices = {};
    (positions || []).forEach(function (pos) {
      var name = nameOf(pos).trim(), low = name.toLowerCase();
      if (!name || have[name] > 0 || have[low] > 0) return;
      for (var i = 0; i < sources.length; i++) {
        var v = sources[i][name] > 0 ? sources[i][name] : sources[i][low];
        if (v > 0) { prices[name] = v; prices[low] = v; return; }
      }
    });
    return { prices: prices };
  }

  var api = {
    usdRates: usdRates, crypto: crypto, stocks: stocks, commodities: commodities,
    skins: skins, carryForward: carryForward
  };
  if (typeof window !== 'undefined') window.MaerminPriceSources = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
