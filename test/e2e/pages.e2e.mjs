#!/usr/bin/env node
// ============================================================================
// MAERMIN - every page of the demo, one after the other (part of npm run test:e2e)
// ----------------------------------------------------------------------------
// Rules that hold on EVERY page, so a new page or component cannot break them
// unnoticed (quality audit 2026-12-23):
//   1. no page error, and never more than one active item per tab bar, rail,
//      dock or segmented control, in Simple and Advanced mode
//   2. privacy mode ("Hide amounts") leaves no amount on any page or inner tab
//   5. at 360 and 390 px no page scrolls sideways and no amount is cut; chart
//      text is 12 px on phone and desktop
//   6. the booking list shows 50 rows at a time, the search covers all
//   7. Attribution and Overview show the same gross dividends
//
// Demo mode only: in-memory storage, no Worker, every external request aborted.
// Needs CHROME_PATH or playwright-core's Chromium, like app.e2e.mjs.
// ============================================================================
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const Nav = createRequire(import.meta.url)('../../nav-model.js');
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.error('  ✗ ' + name + (detail ? '  — ' + JSON.stringify(detail).slice(0, 1200) : '')); }
}

const TYPES = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const server = http.createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = join(root, path === '/' ? 'index.html' : path);
  try {
    if (!file.startsWith(root)) throw new Error('outside');
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch (e) { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
const LIBS = { 'react.production.min.js': 'react/umd/react.production.min.js', 'react-dom.production.min.js': 'react-dom/umd/react-dom.production.min.js', 'klinecharts.min.js': 'klinecharts/dist/umd/klinecharts.min.js' };
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});

async function open(view, opts) {
  const phone = opts.width < 700;
  const ctx = await browser.newContext({ viewport: { width: opts.width, height: 860 }, hasTouch: phone, isMobile: phone, locale: 'en-US', timezoneId: 'Europe/Berlin', serviceWorkers: 'block', reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  // The demo starts with its own seed; the page and mode under test go into it.
  const seed = { maermin_active_view: view, maermin_ui_mode: opts.mode, maermin_language: opts.lang || 'en' };
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url === base + '/public-demo.js') {
      const src = readFileSync(join(root, 'public-demo.js'), 'utf8');
      const mark = "maermin_onboarded: '1' };";
      if (!src.includes(mark)) throw new Error('public-demo.js: SEED not found');
      return route.fulfill({ contentType: 'application/javascript', body: src.replace(mark, "maermin_onboarded: '1', " + JSON.stringify(seed).slice(1) + ';') });
    }
    if (url.startsWith(base)) return route.continue();
    const lib = Object.keys(LIBS).find((k) => url.endsWith('/' + k));
    if (lib) return route.fulfill({ contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' }, body: readFileSync(join(root, 'node_modules', LIBS[lib])) });
    return route.abort();
  });
  await page.goto(base + '/index.html?demo');
  await page.locator('.mx-app main').waitFor({ timeout: 30000 });
  await page.waitForTimeout(900);
  page.done = () => ctx.close();
  return page;
}

let problems = [];
// Runs fn(view) for every view, three pages at a time.
async function each(views, fn) {
  const queue = views.slice();
  await Promise.all([1, 2, 3].map(async () => {
    while (queue.length) {
      const view = queue.shift();
      try { await fn(view); } catch (e) { problems.push([view, 'failed: ' + e.message.slice(0, 160)]); }
    }
  }));
}
// Clicks through the inner tabs and segmented controls of the page.
async function innerTabs(page, fn) {
  const tabs = page.locator('main [role=tab], main [role=radio]');
  const n = Math.min(await tabs.count(), 14);
  for (let i = 0; i < n; i++) {
    const tab = tabs.nth(i);
    if (!(await tab.isVisible().catch(() => false))) continue;
    const name = await tab.innerText().catch(() => '');
    await tab.click({ timeout: 1000 }).catch(() => {});
    await page.waitForTimeout(120);
    await fn(name);
  }
}
const VIEWS = Nav.AREAS.flatMap((a) => a.entries.flatMap((e) => e.tabs || [e])).map((v) => ({ id: v.id, advanced: v.advanced }));

// ---- 1. one active item per bar ---------------------------------------------------
const activeTwice = () => {
  const out = [];
  document.querySelectorAll('nav, [role=tablist], [role=radiogroup]').forEach((bar) => {
    if (!bar.getClientRects().length) return;
    const aria = bar.querySelectorAll('[aria-selected=true], [aria-checked=true], [aria-current]:not([aria-current=false])');
    const look = bar.querySelectorAll('.is-active');
    if (aria.length > 1 || look.length > 1) out.push((bar.getAttribute('aria-label') || bar.className) + ': ' + Array.from(aria.length > 1 ? aria : look).map((x) => x.textContent.trim()).join(' / '));
  });
  return out;
};
for (const [mode, width] of [['advanced', 1440], ['simple', 390]]) {
  problems = [];
  const views = VIEWS.filter((v) => mode === 'advanced' || !v.advanced).map((v) => v.id);
  await each(views, async (view) => {
    const page = await open(view, { mode, width });
    const check = async (at) => { (await page.evaluate(activeTwice)).forEach((x) => problems.push([view, at, x])); };
    await check('open');
    await innerTabs(page, check);
    page.errors.forEach((e) => problems.push([view, 'page error', e.slice(0, 160)]));
    await page.done();
  });
  ok('one active item per bar and no page error: ' + views.length + ' pages, ' + mode + ', ' + width + ' px', !problems.length, problems);
}

// ---- 2. privacy mode ---------------------------------------------------------------
// Fixed limits of the tax law are no amounts of the user.
const PUBLIC = /Freigrenze|Sparerpauschbetrag|of 1,000 €/;
const amounts = () => {
  const out = [], walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const el = walk.currentNode.parentElement, text = walk.currentNode.textContent.replace(/\u00a0/g, ' ').trim();
    if (!el || el.closest('script, style, option') || !el.getClientRects().length) continue;
    if (/\d[\d.,]*\s?[€$£]|[€$£]\s?\d/.test(text) && !/→/.test(text)) out.push(text.slice(0, 90)); // "$→€ 0.92" is a rate
  }
  return Array.from(new Set(out));
};
// Market data and calculators show prices and typed-in numbers, not holdings.
const NO_HOLDINGS = ['charts', 'investment-analysis', 'news', 'discovery', 'privacy'];
problems = [];
await each(VIEWS.map((v) => v.id).filter((v) => !NO_HOLDINGS.includes(v)), async (view) => {
  const page = await open(view, { mode: 'advanced', width: 1440 });
  await page.getByRole('button', { name: 'Hide amounts' }).first().click();
  const check = async (at) => { (await page.evaluate(amounts)).filter((x) => !PUBLIC.test(x)).forEach((x) => problems.push([view, at, x])); };
  await page.waitForTimeout(250);
  await check('open');
  await innerTabs(page, check);
  await page.done();
});
ok('privacy mode hides every amount on every page and inner tab', !problems.length, problems);

// ---- 3. moving between pages -------------------------------------------------------
{
  const page = await open('overview', { mode: 'advanced', width: 1440 });
  const at = () => page.evaluate(() => ({ title: document.title, h1: document.querySelector('h1').textContent, focus: document.activeElement === document.querySelector('h1') }));
  const palette = async (text) => {
    await page.keyboard.press('Control+k');
    await page.locator('.command-palette-input').fill(text);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(250);
    return at();
  };
  const first = await page.evaluate(async () => document.title);
  await page.keyboard.press('Tab');
  ok('the first Tab stop is the skip link', await page.evaluate(() => document.activeElement.classList.contains('mx-skip-link')));
  await page.evaluate(() => document.activeElement.blur());
  const names = await page.evaluate(() => window.MaerminNav.AREAS.flatMap((a) => a.entries.flatMap((e) => e.tabs || [e])).map((v) => window.MaerminNav.label(v, window.MaerminI18n.dict('en'))));
  await page.keyboard.press('Control+k');
  const missing = [];
  for (const name of names) {
    await page.locator('.command-palette-input').fill(name);
    if (!(await page.locator('.command-result-label').allInnerTexts()).includes(name)) missing.push(name);
  }
  ok('the command palette finds every page of the navigation (' + names.length + ')', !missing.length, missing);
  await page.keyboard.press('Escape');
  const worth = await palette('Net Worth'), budget = await palette('Budget');
  ok('a page opened by keyboard has its own tab title and its heading has the focus', first !== worth.title && worth.title.startsWith('Net Worth') && worth.focus && budget.title.startsWith('Budget') && budget.focus, { first, worth, budget });
  await page.goBack(); await page.waitForTimeout(250);
  const back = await at();
  await page.goForward(); await page.waitForTimeout(250);
  const forward = await at();
  ok('back and forward move between pages inside the app', back.h1 === 'Net Worth' && forward.h1 === 'Budget' && page.url().endsWith('?demo'), { back, forward, url: page.url() });
  await page.keyboard.press('Control+k');
  await page.goBack(); await page.waitForTimeout(250);
  const closed = await at();
  ok('back with an open dialog closes the dialog and stays on the page', closed.h1 === 'Budget' && await page.locator('[role=dialog]').count() === 0, closed);
  await page.locator('[data-testid="scope-select"]').first().focus();
  await page.keyboard.press('n'); await page.waitForTimeout(200);
  ok('a letter typed in a drop-down starts no shortcut', await page.locator('[role=dialog]').count() === 0);
  ok('no page error while moving between pages', !page.errors.length, page.errors);
  await page.done();
}

// ---- 4. sample data ----------------------------------------------------------------
{
  problems = [];
  await each(['budget', 'watchlist', 'savings-plans', 'rebalancing', 'net-worth'], async (view) => {
    const page = await open(view, { mode: 'advanced', width: 1440 });
    const text = await page.locator('main').innerText();
    const want = { budget: 'Green Market', watchlist: 'TSLA', 'savings-plans': 'IS3N.DE', rebalancing: '75', 'net-worth': 'Vintage watch' }[view];
    if (!text.includes(want)) problems.push([view, 'no sample data', text.slice(0, 200)]);
    await page.done();
  });
  ok('the demo shows sample data for Budget, Watchlist, Savings Plans, Rebalancing and Real Assets', !problems.length, problems);
}

// ---- 5. widths ---------------------------------------------------------------------
const layout = () => {
  const out = [], de = document.documentElement;
  if (de.scrollWidth > de.clientWidth) out.push('scrolls sideways by ' + (de.scrollWidth - de.clientWidth) + ' px');
  document.querySelectorAll('main *').forEach((el) => {
    if (!el.getClientRects().length || el.childElementCount > 3 || el.closest('.sr-only') || !/\d[.,]\d/.test(el.textContent)) return;
    if (!/hidden|clip/.test(getComputedStyle(el).overflowX)) return;
    const text = document.createRange();
    text.selectNodeContents(el);
    if (text.getBoundingClientRect().width > el.getBoundingClientRect().width + 0.5) out.push('cut: ' + el.textContent.trim().slice(0, 60));
  });
  const small = new Set();
  document.querySelectorAll('main svg text').forEach((t) => {
    if (!t.getClientRects().length || !t.textContent.trim()) return;
    const px = parseFloat(getComputedStyle(t).fontSize) * t.getScreenCTM().a;
    if (px < 11.5 || px > 13.5) small.add(Math.round(px * 10) / 10);
  });
  if (small.size) out.push('chart text of ' + Array.from(small).join(', ') + ' px');
  return out;
};
for (const [width, lang] of [[360, 'de'], [390, 'en'], [1440, 'en']]) {
  problems = [];
  await each(VIEWS.map((v) => v.id), async (view) => {
    const page = await open(view, { mode: 'advanced', width, lang });
    (await page.evaluate(layout)).forEach((x) => problems.push([view, x]));
    await page.done();
  });
  ok('no sideways scroll, no cut amount, chart text at 12 px: ' + VIEWS.length + ' pages, ' + width + ' px, ' + lang, !problems.length, problems);
}

// ---- 6. long lists -----------------------------------------------------------------
{
  const page = await open('transactions', { mode: 'advanced', width: 1440 });
  const rows = () => page.locator('main [data-tx-id]').count();
  const all = Number((await page.locator('[data-testid="tx-count"]').innerText()).match(/\((\d+)/)[1]);
  const first = await rows();
  await page.locator('[data-testid="tx-more"]').click();
  const second = await rows();
  // a symbol that is in none of the first 100 rows: the search still finds every booking of it
  const far = await page.evaluate(() => {
    const top = new Set(Array.from(document.querySelectorAll('main [data-tx-id]')).map((r) => r.dataset.txId));
    const by = {};
    window.MaerminDemo.getTransactions().forEach((x) => { if (x.symbol) (by[x.symbol] = by[x.symbol] || []).push(x.id); });
    const sym = Object.keys(by).find((k) => k.length > 2 && by[k].length < 50 && !by[k].some((id) => top.has(id)));
    return sym ? { sym, ids: by[sym] } : null;
  });
  await page.locator('.ui-tx__search').fill(far ? far.sym : 'zz');
  await page.waitForTimeout(250);
  const found = !!far && await page.evaluate((ids) => ids.every((id) => document.querySelector('main [data-tx-id="' + id + '"]')), far.ids);
  ok('Transactions shows 50 bookings, 50 more on request, and searches all of them', all > 100 && first === 50 && second === 100 && found, { all, first, second, found, far });
  await page.done();
}

// ---- 7. one figure, two pages ------------------------------------------------------
{
  const read = async (view, sel, re) => {
    const page = await open(view, { mode: 'advanced', width: 1440 });
    await page.waitForTimeout(1200); // figures count up when they appear
    const m = (await page.locator(sel).first().innerText()).match(re);
    await page.done();
    return m && m[1];
  };
  const overview = await read('overview', '[data-testid="ov-returns"]', /([\d.,]+)\s€ gross/);
  const attribution = await read('attribution', '[data-attr="div"]', /([\d.,]+)\s€/);
  ok('Attribution shows the same gross dividends as the Overview', !!overview && overview === attribution, { overview, attribution });
}

await browser.close();
server.close();
console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
