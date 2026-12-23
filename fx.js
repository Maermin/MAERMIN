// ============================================================================
// MAERMIN — Aurora FX (motion engine)
// ----------------------------------------------------------------------------
// Views are built from inline-styled React elements, so instead of touching
// every view this module *observes* the rendered DOM and progressively tags
// surfaces with FX classes that styles.css animates:
//
//   .mx-card        elevated surface → cursor spotlight, glow border, reveal
//   .mx-primary     accent-filled button → shine sweep + glow
//   .mx-selected    accent-filled toggle (the selected option) → soft selected look
//   .mx-reveal/.is-in  staggered entrance when scrolled into view
//
// Global effects: cursor aura, pointer-tracked --mx-x/--mx-y per card, subtle
// 3D tilt on large cards. Everything is skipped under prefers-reduced-motion
// or when the user turns motion off (localStorage 'maermin_fx' = 'off').
// No dependencies; safe to load before React.
// ============================================================================
(function () {
  'use strict';

  var doc = document, win = window;
  var reduce = false;
  try { reduce = win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) {}
  function motionOff() {
    try { return reduce || localStorage.getItem('maermin_fx') === 'off'; } catch (e) { return reduce; }
  }

  // ---- helpers -------------------------------------------------------------
  // Inline lengths arrive as px / rem / em — normalise to px.
  function px(v) {
    var n = parseFloat(v);
    if (isNaN(n)) return 0;
    return /r?em\s*$/.test(String(v).split(' ')[0]) ? n * 16 : n;
  }
  function parseRGB(str) {
    var m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/.exec(str || '');
    return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] == null ? 1 : +m[4] } : null;
  }
  function accentRGB() {
    var v = getComputedStyle(doc.documentElement).getPropertyValue('--accent').trim();
    if (/^#([0-9a-f]{6})$/i.test(v)) {
      var n = parseInt(v.slice(1), 16);
      return { r: n >> 16 & 255, g: n >> 8 & 255, b: n & 255 };
    }
    return parseRGB(v);
  }
  function near(a, b) { return a && b && Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b) < 24; }
  // The darker fill used for buttons with white text (--accent-fill).
  function accentFillRGB() {
    var v = getComputedStyle(doc.documentElement).getPropertyValue('--accent-fill').trim();
    if (/^#([0-9a-f]{6})$/i.test(v)) { var n = parseInt(v.slice(1), 16); return { r: n >> 16 & 255, g: n >> 8 & 255, b: n & 255 }; }
    return parseRGB(v);
  }
  var ACC_FILL = null;

  // ---- classification ------------------------------------------------------
  // Two phases so the DOM is measured without interleaved writes: classify()
  // only READS (inline style first, layout size only for candidates) and
  // queues class changes into `ops`; applyOps() WRITES them afterwards. Adding
  // a class between two offsetWidth reads forced a fresh layout per element.
  var ACC = null;
  function isCard(e) { return e && (e.__mxCard || (e.classList && e.classList.contains('mx-card'))); }
  function parentCardOf(el) {
    for (var p = el.parentElement; p; p = p.parentElement) if (isCard(p)) return p;
    return null;
  }
  // Theme fills are var() references since R1.1 (`background: var(--accent-fill)`).
  var ACC_VAR = /var\(--accent(?:-fill)?\)/;
  function accentFilled(s) {
    if (ACC_VAR.test(s.backgroundColor || '') || ACC_VAR.test(s.background || '')) return true;
    var bg = parseRGB(s.backgroundColor) || null;
    if (!bg && s.background && s.background.indexOf('gradient') > -1 && ACC) {
      // gradient fills that start with the accent
      bg = parseRGB(s.background);
    }
    return !!(bg && bg.a > 0.85 && (near(bg, ACC) || near(bg, ACC_FILL)));
  }
  // cleanup B-2: a pill or tab drawn without aria-pressed is accent-filled only
  // while selected. Tagged once, it kept the .mx-primary gradient (!important)
  // after another option was picked, so two options looked selected. Tagged
  // buttons are watched; one that stops being accent-filled is a toggle and
  // loses the class for good.
  // A toggle (aria-pressed / aria-selected / role="tab", or a tagged button that
  // turned out to be one) that draws the inline accent fill while selected gets
  // .mx-selected instead: the shared selected look (styles.css), never the
  // filled-primary gradient.
  var primaryWatch = null;
  function syncToggle(b) {
    var on = accentFilled(b.style);
    if (on !== b.classList.contains('mx-selected')) b.classList.toggle('mx-selected', on);
  }
  function watchPrimary(el) {
    if (typeof MutationObserver === 'undefined') return;
    if (!primaryWatch) primaryWatch = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var b = muts[i].target;
        if (b.__mxToggle) { syncToggle(b); continue; }
        if (!b.classList.contains('mx-primary') || accentFilled(b.style)) continue;
        b.__mxToggle = 1;
        b.classList.remove('mx-primary');
      }
    });
    primaryWatch.observe(el, { attributes: true, attributeFilter: ['style'] });
  }
  function watchToggle(el) {
    el.__mxToggle = 1;
    syncToggle(el);
    watchPrimary(el);
  }
  function classify(el, ops) {
    if (el.nodeType !== 1 || el.__mxSeen) return;
    var s = el.style;
    if (!s) return;
    var tag = el.tagName;

    if (tag === 'BUTTON') {
      // Toggle / tab buttons are accent-filled only while selected; a button is
      // tagged once, so the gradient stuck to the option selected first.
      if (el.hasAttribute('aria-pressed') || el.hasAttribute('aria-selected') || el.getAttribute('role') === 'tab') { el.__mxSeen = 1; ops.push([el, 'toggle']); return; }
      if (!accentFilled(s)) { el.__mxSeen = 1; return; }
      // Not laid out yet (hidden tab, mounting): leave unseen; settle() retries.
      if (!el.offsetWidth) { deferred.push(el); return; }
      el.__mxSeen = 1;
      if (el.offsetWidth > 56) ops.push([el, 'mx-primary']);
      return;
    }
    if (tag !== 'DIV' && tag !== 'SECTION' && tag !== 'ARTICLE') { el.__mxSeen = 1; return; }
    var radius = px(s.borderRadius);
    var hasBorder = (s.border && s.border.indexOf('1px') > -1) || px(s.borderWidth) >= 1;
    var padded = px(s.padding) >= 10 || px(s.paddingTop) >= 10;
    if (!(radius >= 12 && hasBorder && padded)) { el.__mxSeen = 1; return; }
    var w = el.offsetWidth;
    if (!w) { deferred.push(el); return; }
    el.__mxSeen = 1;
    var h = el.offsetHeight;
    if (w >= 180 && h >= 64 && !el.closest('.mx-popover, .command-palette, [role="dialog"], .mx-card-nested-stop')) {
      if (parentCardOf(el)) { ops.push([el, 'mx-subcard']); return; }
      el.__mxCard = 1;
      ops.push([el, 'mx-card', w * h > 180000]);
    }
  }
  function applyOps(ops) {
    for (var i = 0; i < ops.length; i++) {
      var o = ops[i];
      if (o[1] === 'toggle') { watchToggle(o[0]); continue; }
      o[0].classList.add(o[1]);
      if (o[1] === 'mx-primary') watchPrimary(o[0]);
      if (o[1] === 'mx-card') {
        if (o[2]) o[0].classList.add('mx-card-lg');
        queueReveal(o[0]);
      }
    }
  }

  // ---- reveal on scroll ----------------------------------------------------
  var io = null, revealBatch = 0, revealTimer = 0;
  function queueReveal(el) {
    if (motionOff() || !('IntersectionObserver' in win)) return;
    if (!io) {
      io = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (!en.isIntersecting) return;
          var t = en.target;
          io.unobserve(t);
          // Short cascade (max ~180 ms): a long stagger on top of the view's
          // own entrance made new views feel slow to settle.
          t.style.setProperty('--mx-delay', (Math.min(revealBatch++, 6) * 30) + 'ms');
          t.classList.add('is-in');
          clearTimeout(revealTimer);
          revealTimer = setTimeout(function () { revealBatch = 0; }, 180);
        });
      }, { rootMargin: '0px 0px -6% 0px', threshold: 0.04 });
    }
    el.classList.add('mx-reveal');
    io.observe(el);
  }

  // ---- count-up for big figures -------------------------------------------
  // Only animates text nodes that look like a formatted number (e.g. 44,528 /
  // +20,440.40 € / 84.86%). Final text is always restored exactly, so the
  // formatting (and privacy masking) produced by the app is never altered.
  var NUM_RE = /^([+\-−]?)([\d.,]+)(.*)$/;
  function countUp(el) {
    if (el.__mxCounted || motionOff()) return;
    var txt = el.textContent.trim();
    if (!txt || txt.indexOf('•') > -1) return;
    var m = NUM_RE.exec(txt);
    if (!m) return;
    var raw = m[2], sep = raw.lastIndexOf('.') > raw.lastIndexOf(',') ? '.' : ',';
    var decimals = raw.indexOf(sep) > -1 && raw.split(sep).pop().length <= 2 ? raw.split(sep).pop().length : 0;
    var target = parseFloat(raw.replace(sep === '.' ? /,/g : /\./g, '').replace(',', '.'));
    if (!isFinite(target) || target < 10) return;
    el.__mxCounted = 1;
    var node = el.firstChild;
    if (!node || node.nodeType !== 3 || el.childNodes.length !== 1) return;
    var finalText = node.nodeValue;
    var thou = sep === '.' ? ',' : '.';
    var fmt = function (v) {
      var p = v.toFixed(decimals).split('.');
      p[0] = p[0].replace(/\B(?=(\d{3})+(?!\d))/g, thou);
      return m[1] + p.join(sep) + m[3];
    };
    var t0 = performance.now(), dur = 900;
    node.__mxOwnUntil = t0 + dur + 120; // motion.js ignores our frames
    (function step(now) {
      if (node.nodeValue !== finalText && node.__mxLast !== node.nodeValue) return; // React changed it — stop
      var k = Math.min(1, (now - t0) / dur);
      var e = 1 - Math.pow(1 - k, 4);
      if (k < 1) { node.__mxLast = node.nodeValue = fmt(target * e); requestAnimationFrame(step); }
      else { node.nodeValue = finalText; }
    })(t0);
  }
  function scanFigures(root) {
    if (motionOff()) return;
    var els = root.querySelectorAll ? root.querySelectorAll('div, span') : [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.__mxCounted || el.childNodes.length !== 1 || el.firstChild.nodeType !== 3) continue;
      var fs = px(el.style.fontSize);
      // a type-scale token (var(--text-…)): only the computed size says how big
      if (!fs && el.style.fontSize.indexOf('var(') === 0) fs = parseFloat(getComputedStyle(el).fontSize) || 0;
      if (fs >= 26) { el.classList.add('mx-figure'); countUp(el); }
    }
  }

  // ---- DOM observation -----------------------------------------------------
  var pending = [], scheduled = false, deferred = [];
  // The accent colour only changes with the theme: read it once and again
  // after a theme switch (getComputedStyle() here forced a style recalc on
  // every flush, right after React's commit).
  var accDirty = true;
  try {
    new MutationObserver(function () { accDirty = true; })
      .observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-mode', 'style', 'class'] });
  } catch (e) {}
  function flush() {
    scheduled = false;
    if (accDirty || !ACC) { ACC = accentRGB(); ACC_FILL = accentFillRGB(); accDirty = false; }
    var list = pending; pending = [];
    var ops = [], roots = [];
    for (var i = 0; i < list.length; i++) {
      var root = list[i];
      if (!root.isConnected || root.nodeType !== 1) continue;
      roots.push(root);
      classify(root, ops);
      var all = root.getElementsByTagName('*');
      for (var j = 0; j < all.length; j++) classify(all[j], ops);
    }
    applyOps(ops);
    for (var k = 0; k < roots.length; k++) scanFigures(roots[k]);
  }
  // Retry only the elements that were skipped because they had no layout yet
  // (it used to re-walk the WHOLE app, incl. a layout read per element, 700 ms
  // after every React update - a long task right after each navigation).
  var settleTimer = 0;
  function settle() {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(function () {
      var idle = win.requestIdleCallback || function (f) { return setTimeout(f, 0); };
      idle(function () {
        var list = deferred; deferred = [];
        if (accDirty || !ACC) { ACC = accentRGB(); ACC_FILL = accentFillRGB(); accDirty = false; }
        var ops = [];
        for (var i = 0; i < list.length; i++) if (list[i].isConnected && !list[i].__mxSeen) classify(list[i], ops);
        applyOps(ops);
      }, { timeout: 500 });
    }, 700);
  }
  // New content is classified right in the MutationObserver callback, i.e.
  // after React's commit but BEFORE the browser paints it. Deferred to an idle
  // callback (as before), cards were first painted visible, then hidden by
  // the reveal class and animated in again - a visible blink on navigation.
  function schedule(node, sync) {
    settle();
    pending.push(node);
    if (sync) { flush(); return; }
    if (!scheduled) { scheduled = true; (win.requestIdleCallback || requestAnimationFrame)(flush, { timeout: 120 }); }
  }

  function boot() {
    var root = doc.getElementById('root');
    if (!root) return;
    schedule(root);
    new MutationObserver(function (muts) {
      var before = pending.length;
      for (var i = 0; i < muts.length; i++) {
        var add = muts[i].addedNodes;
        for (var j = 0; j < add.length; j++) if (add[j].nodeType === 1) pending.push(add[j]);
      }
      if (pending.length > before) { settle(); flush(); } // one pass per callback, pre-paint
    }).observe(root, { childList: true, subtree: true });

    if (motionOff()) { doc.documentElement.classList.add('mx-still'); return; }
    doc.documentElement.classList.add('mx-motion');

    // Cursor aura + per-card spotlight/tilt (one listener, rAF-throttled).
    var aura = doc.createElement('div');
    aura.className = 'mx-aura';
    aura.setAttribute('aria-hidden', 'true');
    doc.body.appendChild(aura);
    var lx = 0, ly = 0, raf = 0, hot = null, hotRect = null;
    // The hot card's rect is read once (on enter) and dropped on scroll/resize,
    // instead of a getBoundingClientRect() per frame right after this frame's
    // style writes (which forced a synchronous layout on every pointer move).
    function dropRect() { hotRect = null; }
    win.addEventListener('scroll', dropRect, { passive: true, capture: true });
    win.addEventListener('resize', dropRect, { passive: true });
    function paint() {
      raf = 0;
      aura.style.transform = 'translate3d(' + (lx - 300) + 'px,' + (ly - 300) + 'px,0)';
      if (hot) {
        var r = hotRect || (hotRect = hot.getBoundingClientRect());
        var x = lx - r.left, y = ly - r.top;
        hot.style.setProperty('--mx-x', x + 'px');
        hot.style.setProperty('--mx-y', y + 'px');
        if (hot.classList.contains('mx-card-lg') || hot.classList.contains('mx-tilt')) return;
        var rx = ((y / r.height) - 0.5) * -3.2, ry = ((x / r.width) - 0.5) * 3.2;
        hot.style.setProperty('--mx-rx', rx.toFixed(2) + 'deg');
        hot.style.setProperty('--mx-ry', ry.toFixed(2) + 'deg');
      }
    }
    doc.addEventListener('pointermove', function (e) {
      if (e.pointerType === 'touch') return;
      lx = e.clientX; ly = e.clientY;
      var c = e.target && e.target.closest ? e.target.closest('.mx-card') : null;
      if (c !== hot) {
        if (hot) { hot.classList.remove('is-hot'); hot.style.removeProperty('--mx-rx'); hot.style.removeProperty('--mx-ry'); }
        hot = c; hotRect = null;
        if (hot) hot.classList.add('is-hot');
      }
      if (!raf) raf = requestAnimationFrame(paint);
    }, { passive: true });
    doc.addEventListener('pointerleave', function () { aura.style.opacity = '0'; });
    doc.addEventListener('pointerenter', function () { aura.style.opacity = ''; });

    // Click ripple on buttons.
    doc.addEventListener('pointerdown', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button') : null;
      if (!b || b.disabled) return;
      var r = b.getBoundingClientRect();
      var d = Math.max(r.width, r.height) * 2.2;
      var ink = doc.createElement('span');
      ink.className = 'mx-ink';
      ink.style.cssText = 'width:' + d + 'px;height:' + d + 'px;left:' + (e.clientX - r.left - d / 2) + 'px;top:' + (e.clientY - r.top - d / 2) + 'px';
      var cs = getComputedStyle(b);
      if (cs.position === 'static') b.style.position = 'relative';
      if (cs.overflow !== 'hidden') b.style.overflow = 'hidden';
      b.appendChild(ink);
      setTimeout(function () { ink.remove(); }, 650);
    }, { passive: true });
  }

  win.MaerminFX = {
    setEnabled: function (on) {
      try { localStorage.setItem('maermin_fx', on ? 'on' : 'off'); } catch (e) {}
      win.location.reload();
    },
    enabled: function () { return !motionOff(); }
  };

  // 'interactive' is too early: deferred scripts after this one still have to run.
  if (doc.readyState === 'complete') boot();
  else doc.addEventListener('DOMContentLoaded', boot);
})();
