// ============================================================================
// MAERMIN — Tax year in steps  (window.MaerminTaxSteps)
// ----------------------------------------------------------------------------
// The checklist at the top of the Tax view (German rules): what is left to do
// for the chosen tax year, in order, each step with a link to its section.
//   data         no finding of the Data check that affects cost basis or tax
//   funds        every fund has a fund type (Teilfreistellung)
//   allowance    December: the rest of the Sparerpauschbetrag
//   cash         December to early January: cash for the Vorabpauschale
//   certificate  the bank's Jahressteuerbescheinigung compared, line by line
//   documents    the figures and files for the return
// Status: 'done' | 'open' | 'later' (not due yet) | 'none' (not needed).
// Everything is read from the user's data; nothing is stored, so the last step
// never turns "done": MAERMIN cannot know that the return was filed.
//
//   steps(s) -> [{ id, status, reason, ... }]
//     s: { year, today, dataIssues,
//          funds: { total, untyped: [symbol] },
//          allowance: { total, left, plan },       plan = harvest-plan.js status
//          vap: { year, deemedOn, funds, cashNeeded, cashMax, missing } | null,
//          certificates: { count, differing, unchecked, domestic } }
//   certificates(certs, figuresOf) -> { count, differing, unchecked }
//   summary(list) -> { open, done }
//   Card({ steps, year, years, onYear, onOpen(id), formatMoney })
// Pure parts tested in test/tax-steps.test.js.
// ============================================================================
(function () {
  'use strict';
// Translation lookup (i18n.js): __('key', 'English fallback', { slot: value }).
function __(k, f, v) { return (typeof window !== 'undefined' && window.MaerminI18n ? window.MaerminI18n : require('./i18n.js')).t(k, f, v); }

  var IDS = ['data', 'funds', 'allowance', 'cash', 'certificate', 'documents'];
  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }

  function allowanceStep(a, year, today) {
    var y = parseInt(today.slice(0, 4), 10), left = num(a && a.left);
    if (!a || !(num(a.total) > 0)) return { status: 'none', reason: 'noAllowance' };
    if (left < 0.5) return { status: 'done', reason: 'used' };
    if (year < y) return { status: 'none', reason: 'yearOver', left: left };
    if (year > y || today.slice(5, 7) !== '12') return { status: 'later', reason: 'december', left: left };
    if (a.plan === 'nothing') return { status: 'none', reason: 'noGains', left: left };
    return { status: 'open', reason: 'left', left: left };
  }

  function cashStep(v, year, today) {
    if (!v || v.year !== year) return year < parseInt(today.slice(0, 4), 10) ? { status: 'none', reason: 'past' } : { status: 'later', reason: 'december' };
    if (!(num(v.funds) > 0)) return { status: 'none', reason: 'noFunds' };
    if (today > v.deemedOn) return { status: 'none', reason: 'past' };
    if (num(v.missing) > 0) return { status: 'open', reason: 'missing', missing: num(v.missing) };
    if (num(v.cashMax) < 0.005) return { status: 'none', reason: 'noTax' };
    var o = { reason: 'cash', cash: num(v.cashNeeded), max: num(v.cashMax), date: v.deemedOn };
    // covered by next year's allowance: nothing to keep ready, the text names the amount without it
    if (o.cash < 0.005) return Object.assign(o, { status: 'none', reason: 'covered' });
    o.status = today.slice(0, 7) < year + '-12' ? 'later' : 'open';
    return o;
  }

  function certificateStep(c, over) {
    c = c || {};
    if (c.domestic === false) return { status: 'none', reason: 'foreign' };
    if (num(c.differing) > 0) return { status: 'open', reason: 'differs', n: num(c.differing) };
    if (num(c.unchecked) > 0) return { status: 'open', reason: 'unchecked', n: num(c.unchecked) };
    if (num(c.count) > 0) return { status: 'done', reason: 'match', n: num(c.count) };
    return over ? { status: 'open', reason: 'add' } : { status: 'later', reason: 'yearRuns' };
  }

  function steps(s) {
    s = s || {};
    var today = String(s.today || '').slice(0, 10), year = Number(s.year);
    var over = year < parseInt(today.slice(0, 4), 10);
    var f = s.funds || {}, untyped = f.untyped || [], issues = num(s.dataIssues);
    var by = {
      data: issues > 0 ? { status: 'open', reason: 'issues', n: issues } : { status: 'done', reason: 'clean' },
      funds: untyped.length ? { status: 'open', reason: 'untyped', n: untyped.length, symbols: untyped }
        : num(f.total) > 0 ? { status: 'done', reason: 'typed', n: num(f.total) } : { status: 'none', reason: 'noFunds' },
      allowance: allowanceStep(s.allowance, year, today),
      cash: cashStep(s.vap, year, today),
      certificate: certificateStep(s.certificates, over),
      documents: over ? { status: 'open', reason: 'ready' } : { status: 'later', reason: 'yearRuns' }
    };
    return IDS.map(function (id) { return Object.assign({ id: id }, by[id]); });
  }

  // figuresOf(cert) -> MAERMIN's figures for it, null when they cannot be
  // computed. A certificate without one comparable line is unchecked, not a match.
  function certificates(certs, figuresOf) {
    var TC = (typeof window !== 'undefined' && window.MaerminTaxCert) || require('./tax-certificate.js');
    var out = { count: 0, differing: 0, unchecked: 0 };
    (certs || []).forEach(function (c) {
      var fig = null;
      try { fig = figuresOf(c); } catch (e) { fig = null; }
      var rec = TC.reconcile(c.values, fig || {});
      out.count++;
      if (rec.differences) out.differing++;
      else if (!rec.rows.some(function (r) { return r.status === 'match'; })) out.unchecked++;
    });
    return out;
  }

  function summary(list) {
    var n = function (st) { return (list || []).filter(function (x) { return x.status === st; }).length; };
    return { open: n('open'), done: n('done') };
  }

  function label(id) {
    switch (id) {
      case 'data': return __('tyData', 'Check your data');
      case 'funds': return __('tyFunds', 'Set the fund types');
      case 'allowance': return __('tyAllowance', 'Use the Sparerpauschbetrag');
      case 'cash': return __('tyCash', 'Keep cash for the Vorabpauschale');
      case 'certificate': return __('tyCert', 'Compare the bank\'s tax certificate');
      default: return __('tyDocs', 'Collect the figures for the tax return');
    }
  }

  function detail(s, money, year) {
    var I = window.MaerminI18n;
    switch (s.id + ':' + s.reason) {
      case 'data:issues': return __('tyDataIssues', '{n} {n:finding affects|findings affect} cost basis or tax.', { n: s.n });
      case 'data:clean': return __('tyDataClean', 'The Data check found nothing that affects cost basis or tax.');
      case 'funds:untyped': return __('tyFundsUntyped', 'No type yet: {list}. Without one no Teilfreistellung is applied.', { list: s.symbols.slice(0, 3).join(', ') + (s.symbols.length > 3 ? ' +' + (s.symbols.length - 3) : '') });
      case 'funds:typed': return __('tyFundsTyped', '{n} {n:fund has|funds have} a type.', { n: s.n });
      case 'funds:noFunds': return __('tyFundsNone', 'No funds in {y}.', { y: year });
      case 'allowance:left': return __('tyAllowLeft', '{amount} left. It expires on 31 December.', { amount: money(s.left) });
      case 'allowance:used': return __('tyAllowUsed', 'Used up.');
      case 'allowance:december': return __('tyAllowDec', '{amount} left so far. Worth a look in December.', { amount: money(s.left) });
      case 'allowance:noGains': return __('tyAllowNoGains', '{amount} left, but no share or fund lot can be sold at a gain.', { amount: money(s.left) });
      case 'allowance:yearOver': return __('tyAllowOver', '{y} is over: {amount} stayed unused.', { y: year, amount: money(s.left) });
      case 'allowance:noAllowance': return __('tyAllowZero', 'Your tax settings have no allowance.');
      case 'cash:cash': return __('tyCashNeed', 'About {amount} on {date}, up to {max} if your allowance is used up.', { amount: money(s.cash), max: money(s.max), date: I.date(s.date) });
      case 'cash:covered': return __('tyCashCovered', 'The allowance covers it. If that is used up: up to {max} on {date}.', { max: money(s.max), date: I.date(s.date) });
      case 'cash:missing': return __('tyCashMissing', 'The amount for {n} {n:fund|funds} cannot be estimated yet: data is missing.', { n: s.missing });
      case 'cash:noTax': return __('tyCashNoTax', 'No Vorabpauschale expected.');
      case 'cash:noFunds': return __('tyFundsNone', 'No funds in {y}.', { y: year });
      case 'cash:past': return __('tyCashPast', 'The date for {y} has passed.', { y: year });
      case 'cash:december': return __('tyCashDec', 'The forecast comes at the end of the year.');
      case 'certificate:match': return __('tyCertMatch', '{n} {n:certificate matches|certificates match} MAERMIN.', { n: s.n });
      case 'certificate:differs': return __('tyCertDiffers', '{n} {n:certificate differs|certificates differ} from MAERMIN.', { n: s.n });
      case 'certificate:unchecked': return __('tyCertUnchecked', '{n} {n:certificate has|certificates have} no line that can be compared yet.', { n: s.n });
      case 'certificate:add': return __('tyCertAdd', 'Read in the Jahressteuerbescheinigung for {y}, or type the lines.', { y: year });
      case 'certificate:foreign': return __('tyCertForeign', 'All your brokers withhold no German tax, so there is none.');
      case 'certificate:yearRuns': return __('tyCertLater', 'Your bank issues it after the end of {y}.', { y: year });
      case 'documents:ready': return __('tyDocsReady', 'Anlage KAP lines, withholding tax and statements for {y}.', { y: year });
      default: return __('tyDocsLater', 'Once {y} is over.', { y: year });
    }
  }

  function Card(props) {
    var React = window.React, h = React.createElement, UIC = window.MaerminComponents;
    var list = props.steps || [], sum = summary(list);
    var money = props.formatMoney || function (v) { return window.MaerminI18n.money(v, 'EUR'); };
    var word = { done: __('tyDone', 'Done'), open: __('tyOpen', 'Open'), later: __('tyLater', 'Later'), none: __('tyNone', 'Not needed') };
    return h(UIC.Card, { className: 'ui-tax-steps', 'data-testid': 'tax-steps', title: __('tyTitle', 'Tax year {y} step by step', { y: props.year }),
      subtitle: h('span', { 'data-testid': 'tax-steps-progress' }, sum.open ? __('tyProgress', '{n} {n:step|steps} open', { n: sum.open }) : __('tyProgressNone', 'Nothing open right now')),
      action: (props.years || []).length > 1 ? h(UIC.Select, { 'aria-label': __('tyYear', 'Tax year'), 'data-testid': 'tax-steps-year', value: props.year,
        onChange: function (ev) { props.onYear(parseInt(ev.target.value, 10)); }, options: props.years.map(function (y) { return { value: y, label: String(y) }; }) }) : null },
      h('ol', { className: 'ui-tax-steps__list' }, list.map(function (s) {
        return h('li', { key: s.id, 'data-step': s.id, 'data-status': s.status, className: ['ui-tax-steps__item', 'is-' + s.status].join(' ') },
          h('div', { className: 'ui-tax-steps__text' }, h('b', null, label(s.id)), h('span', null, detail(s, money, props.year))),
          h(UIC.Badge, { tone: s.status === 'done' ? 'gain' : s.status === 'open' ? 'warning' : undefined }, (s.status === 'done' ? '✓ ' : s.status === 'open' ? '○ ' : '') + word[s.status]),
          h(UIC.Button, { size: 'sm', variant: s.status === 'open' ? 'secondary' : 'quiet', 'data-step-open': s.id, 'aria-label': __('tyGoTo', 'Show: {step}', { step: label(s.id) }),
            onClick: function () { props.onOpen(s.id); } }, __('tyGo', 'Show')));
      })),
      h('p', { className: 'ui-note' }, __('tyNote', '"Done" means MAERMIN has nothing left to ask, not that the return is correct.')));
  }

  var api = { IDS: IDS, steps: steps, certificates: certificates, summary: summary, Card: Card };
  if (typeof window !== 'undefined') window.MaerminTaxSteps = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
