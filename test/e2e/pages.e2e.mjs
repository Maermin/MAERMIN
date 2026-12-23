#!/usr/bin/env node
// ============================================================================
// MAERMIN - every page of the demo, one after the other (part of npm run test:e2e)
// ----------------------------------------------------------------------------
// Rules that hold on EVERY page, so a new page or component cannot break them
// unnoticed (quality audit 2026-12-23):
//   1. no page error, and never more than one active item per tab bar, rail,
//      dock or segmented control, in Simple and Advanced mode
//   2. privacy mode ("Hide amounts") leaves no amount on any page or inner tab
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

await browser.close();
server.close();
console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
