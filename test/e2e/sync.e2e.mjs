#!/usr/bin/env node
// ============================================================================
// MAERMIN - sync between two devices in the real app (part of npm run test:e2e)
// ----------------------------------------------------------------------------
// Two browser profiles hold the same vault (the second one starts from the
// first one's encrypted backup) and sync through a fake Worker in this process
// (revisions and 409 like the real one). Checked is what the Node tests cannot
// see: the open page, its forms and its messages.
//
// Needs CHROME_PATH or playwright-core's Chromium, like app.e2e.mjs.
// ============================================================================
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.error('  ✗ ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail).slice(0, 1200) : '')); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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
const PASSWORD = 'Made-Up-Horse-9!x', WORKER = 'https://fake-sync.workers.dev';
const newWorker = () => ({ rev: 0, blob: null, puts: 0, putDelay: 0 });

async function device(worker) {
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 860 }, locale: 'en-US', timezoneId: 'Europe/Berlin', serviceWorkers: 'block', reducedMotion: 'reduce' });
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'content-type': 'application/json' };
  await ctx.route('**/*', async (route) => {
    const req = route.request(), url = req.url();
    if (url.startsWith(base)) return route.continue();
    const lib = Object.keys(LIBS).find((k) => url.endsWith('/' + k));
    if (lib) return route.fulfill({ path: join(root, 'node_modules', LIBS[lib]), headers: { ...headers, 'content-type': 'application/javascript' } });
    if (!url.startsWith(WORKER) || !url.includes('action=sync')) return route.abort();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const b = JSON.parse(req.postData());
    const answer = (status, body) => route.fulfill({ status, headers, body: JSON.stringify(body) }).catch(() => {});
    if (b.op === 'get') return answer(200, worker.blob ? { rev: worker.rev, blob: worker.blob, protected: true } : { rev: 0, blob: null });
    worker.puts++;
    if (worker.putDelay) await wait(worker.putDelay);
    if (b.baseRev !== worker.rev) return answer(409, { serverRev: worker.rev, blob: worker.blob });
    worker.rev++; worker.blob = b.blob;
    return answer(200, { rev: worker.rev });
  });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.done = () => ctx.close();
  return page;
}
async function unlock(page) {
  await page.goto(base + '/index.html');
  const pw = page.locator('input[type=password]').first();
  await pw.waitFor({ timeout: 15000 });
  await pw.fill(PASSWORD);
  await page.locator('#auth-submit').click();
  await page.locator('.mx-app main').waitFor({ timeout: 30000 });
}
async function create(page) {
  await page.goto(base + '/index.html');
  const pw = page.locator('input[type=password]');
  await pw.nth(1).waitFor({ timeout: 15000 });
  await pw.nth(0).fill(PASSWORD); await pw.nth(1).fill(PASSWORD);
  await page.locator('#auth-submit').click();
  await page.locator('#rc-code').waitFor({ timeout: 30000 });
  await page.locator('#rc-saved').check();
  await page.locator('#auth-submit').click();
  await page.locator('.mx-app main').waitFor({ timeout: 30000 });
}
// Store data directly, save it, and open the app again on it.
async function put(page, data) {
  await page.evaluate(async (data) => {
    localStorage.setItem('maermin_onboarded', '1');
    for (const k in data) localStorage.setItem(k, typeof data[k] === 'string' ? data[k] : JSON.stringify(data[k]));
    for (let i = 0; i < 100 && !(await window.MaerminStorage.flush()); i++) await new Promise((r) => setTimeout(r, 30));
  }, data);
  await unlock(page);
}
const T = (id, x) => ({ id: String(id), type: 'buy', category: 'stocks', symbol: 'S' + id, quantity: 1, price: 10, fees: 0, currency: 'EUR', date: '2026-01-02', portfolioId: 'default', ...x });
// sorted: the order of the bookings in storage may differ between devices
const rows = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('transactions') || '[]').map((t) => t.id + (t.quantity !== 1 ? '(q' + t.quantity + ')' : '')).sort().join(','));
// A booking that goes through the app's own state, like one saved in the form.
const book = (page, tx) => page.evaluate((tx) => window.MaerminTrash.restore(window.MaerminTrash.put('transaction', 'x', tx)), tx);
const sync = (page) => page.evaluate(() => window.MaerminSync.sync());
const syncedOnce = (page) => page.waitForFunction(() => window.MaerminSync.getState().lastSyncAt > 0, null, { timeout: 15000 });

async function pair(data) {
  const worker = newWorker();
  const a = await device(worker);
  await create(a);
  await put(a, { ...data, maermin_sync_config: { provider: 'worker', endpoint: WORKER } });
  await syncedOnce(a);
  const backup = await a.evaluate(() => window.MaerminStorage.exportEncryptedBackup());
  const b = await device(worker);
  await b.goto(base + '/index.html');
  await b.waitForFunction(() => !!window.MaerminStorage);
  await b.evaluate(([x, pw]) => window.MaerminStorage.importEncryptedBackup(x, pw), [backup, PASSWORD]);
  await unlock(b);
  await syncedOnce(b);
  await wait(500);
  return { a, b, worker, done: async () => { await a.done(); await b.done(); } };
}
// Device B deletes booking 4 while A goes on.
async function editRemote(b) {
  const now = Date.now();
  await put(b, { transactions: [T(1, { quantity: 50 }), T(5), T(6)], maermin_tx_meta: { deleted: { 2: now, 3: now, 4: now }, edited: { 1: now } } });
  await sync(b);
}
// Device B deletes booking 2 and sets booking 1 to 50 pieces, then syncs.
async function editOnB(b) {
  const now = Date.now();
  await put(b, { transactions: [T(1, { quantity: 50 }), T(3)], maermin_tx_meta: { deleted: { 2: now }, edited: { 1: now } } });
  await sync(b);
}

try {
  console.log('the synced copy goes back to an earlier version:');
  let p = await pair({ transactions: [T(1), T(2)], maermin_portfolios: [{ id: 'default', name: 'Main' }] });
  const early = { rev: p.worker.rev, blob: p.worker.blob };
  await book(p.a, T(3)); await wait(200); await sync(p.a);
  await book(p.a, T(4)); await wait(200); await sync(p.a);
  await sync(p.b); await wait(300);
  Object.assign(p.worker, early);
  await unlock(p.a); // the app is opened again
  const older = p.a.getByTestId('sync-older');
  await older.waitFor({ timeout: 15000 }).catch(() => {});
  ok('the app asks instead of dropping the newer bookings', (await older.count()) === 1 && (await rows(p.a)) === '1,2,3,4' && p.worker.rev === early.rev, await rows(p.a));
  ok('it says what the copy lacks', /2 bookings are missing/.test(await older.innerText().catch(() => '')), await older.innerText().catch(() => ''));
  if (process.env.SHOTS) {
    await p.a.screenshot({ path: join(process.env.SHOTS, 'older-desktop.png') });
    await p.a.setViewportSize({ width: 390, height: 844 }); await wait(400);
    await p.a.screenshot({ path: join(process.env.SHOTS, 'older-phone.png') });
    await p.a.setViewportSize({ width: 1300, height: 860 });
  }
  await p.a.getByRole('button', { name: 'Decide later' }).click();
  await book(p.a, T(5)); await wait(200);
  await sync(p.a).catch(() => {}); await wait(300);
  ok('"Decide later" keeps everything and does not ask again on its own', (await older.count()) === 0 && (await rows(p.a)) === '1,2,3,4,5' && p.worker.rev === early.rev, await rows(p.a));
  await p.a.evaluate(() => window.MaerminUI.openOverlay('security'));
  await p.a.getByRole('button', { name: 'Decide…' }).click();
  await p.a.getByTestId('sync-older-go').click();
  await p.a.getByText('Kept and uploaded').first().waitFor({ timeout: 10000 }).catch(() => {});
  ok('kept from Security & sync: nothing is lost and the copy is up to date', (await rows(p.a)) === '1,2,3,4,5' && p.worker.rev > early.rev, [await rows(p.a), p.worker.rev]);
  await sync(p.b).catch(() => {}); await wait(400);
  ok('the other device gets it without a question', (await rows(p.b)) === '1,2,3,4,5' && (await p.b.getByTestId('sync-older').count()) === 0, await rows(p.b));
  Object.assign(p.worker, early);
  await unlock(p.a); await older.waitFor({ timeout: 15000 }).catch(() => {});
  await p.a.locator('input[name=older-mode][value=copy]').check();
  await p.a.getByTestId('sync-older-go').click();
  await p.a.getByText('This device now has the older copy').first().waitFor({ timeout: 10000 }).catch(() => {});
  ok('"Use the older copy" takes it over', (await rows(p.a)) === '1,2', await rows(p.a));
  ok('no page errors with an older copy', p.a.errors.length === 0 && p.b.errors.length === 0, p.a.errors.concat(p.b.errors));
  await p.done();

  console.log('portfolios and accounts added on both devices:');
  {
    const acct = (id, name, value) => ({ id, name, value, type: 'cash', currency: 'EUR' });
    p = await pair({ transactions: [T(1)], maermin_portfolios: [{ id: 'default', name: 'Main' }, { id: 'x', name: 'Old one' }], maermin_networth_accounts: [acct('1', 'Everyday', 100), acct('2', 'Rainy day', 200)] });
    await put(p.b, { maermin_portfolios: [{ id: 'default', name: 'Main' }, { id: 'b', name: 'From the phone' }], maermin_networth_accounts: [acct('1', 'Everyday', 150), acct('2', 'Rainy day', 200), acct('4', 'Phone account', 40)] });
    await sync(p.b);
    await p.a.evaluate((d) => { for (const k in d) localStorage.setItem(k, JSON.stringify(d[k])); }, { maermin_portfolios: [{ id: 'default', name: 'Main' }, { id: 'x', name: 'Old one' }, { id: 'a', name: 'From the laptop' }], maermin_networth_accounts: [acct('1', 'Everyday', 120), acct('2', 'Rainy day', 200), acct('3', 'Laptop account', 30)] });
    await sync(p.a);
    const note = p.a.getByText(/Changed on two devices since the last sync: Accounts \(Everyday\)\. This device/);
    await note.first().waitFor({ timeout: 5000 }).catch(() => {});
    ok('only the account changed on both is reported, by name', (await note.count()) > 0 && (await p.a.getByText(/last sync: .*Portfolios/).count()) === 0);
    const shot = async (n) => {
      if (!process.env.SHOTS) return;
      await p.a.screenshot({ path: join(process.env.SHOTS, n + '-desktop.png') });
      await p.a.setViewportSize({ width: 390, height: 844 }); await wait(400);
      await p.a.screenshot({ path: join(process.env.SHOTS, n + '-phone.png') });
      await p.a.setViewportSize({ width: 1300, height: 860 });
    };
    await shot('lists-note');
    await sync(p.b); await wait(400);
    const stored = (page) => page.evaluate(() => [JSON.parse(localStorage.getItem('maermin_portfolios')).map((x) => x.id).sort().join(), JSON.parse(localStorage.getItem('maermin_networth_accounts')).map((x) => x.name + x.value).sort().join()].join(' '));
    const want = 'a,b,default Everyday120,Laptop account30,Phone account40,Rainy day200';
    ok('both devices have everything; the portfolio deleted on one stays deleted', (await stored(p.a)) === want && (await stored(p.b)) === want, [await stored(p.a), await stored(p.b)]);
    await p.a.locator('main, .mx-app').getByText('Net Worth', { exact: true }).first().click();
    await p.a.getByText('Laptop account').first().waitFor({ timeout: 5000 }).catch(() => {});
    const nw = await p.a.locator('main').innerText();
    ok('the accounts of both devices are on the Net worth page', /Laptop account/.test(nw) && /Phone account/.test(nw), nw.slice(0, 300));
    await shot('lists-networth');
    ok('no page errors', p.a.errors.length === 0 && p.b.errors.length === 0, p.a.errors.concat(p.b.errors));
    await p.done();
  }

  console.log('the tax country is changed on one device:');
  p = await pair({ transactions: [T(1)], taxJurisdiction: 'at', theme: 'dark' });
  {
    const val = (page, k) => page.evaluate((k) => localStorage.getItem(k), k);
    ok('the new device has the tax country', (await val(p.b, 'taxJurisdiction')) === 'at', await val(p.b, 'taxJurisdiction'));
    await put(p.b, { theme: 'light', maermin_gross_net: 'gross' });
    const tax = async (page) => {
      await page.locator('nav.ui-rail [data-area="taxes"]').click();
      await page.getByText('Tax Report', { exact: true }).first().click();
      const x = page.locator('.ui-tax-report select', { has: page.locator('option[value="ch"]') }).first();
      await x.waitFor({ timeout: 10000 });
      return x;
    };
    await (await tax(p.b)).selectOption('ch');
    await wait(200); await sync(p.b); await sync(p.a);
    await wait(400);
    ok('the open app on the other device calculates with it', (await (await tax(p.a)).inputValue()) === 'ch' && (await p.a.evaluate(() => window.MaerminPrefs.get('grossNet'))) === 'gross', await val(p.a, 'taxJurisdiction'));
    ok('it keeps its own look, and nothing is reported', (await val(p.a, 'theme')) === 'dark' && (await p.a.getByText(/Changed on two devices/).count()) === 0);
    ok('no page errors', p.a.errors.length === 0 && p.b.errors.length === 0, p.a.errors.concat(p.b.errors));
  }
  await p.done();

  console.log('a form is open while the other device\'s changes arrive:');
  p = await pair({ transactions: [T(1), T(2), T(3)] });
  await p.a.bringToFront();
  await book(p.a, T(4));
  await editOnB(p.b);
  await p.a.keyboard.press('n');
  const dialog = p.a.locator('[aria-labelledby="dlg-transaction"]');
  await dialog.waitFor();
  await p.a.locator('#tx-quantity').fill('123.45');
  const rev = p.worker.rev;
  await sync(p.a);
  await wait(1500);
  ok('the booking is uploaded', p.worker.rev > rev, p.worker.rev);
  ok('the half-filled form keeps its values', (await dialog.count()) === 1 && (await p.a.locator('#tx-quantity').inputValue()) === '123.45');
  await p.a.keyboard.press('Escape');
  await p.a.locator('.is-confirm button').last().click(); // "Discard changes?"
  await dialog.waitFor({ state: 'detached', timeout: 5000 });
  await p.a.waitForFunction(() => !JSON.parse(localStorage.getItem('transactions')).some((t) => t.id === '2'), null, { timeout: 5000 }).catch(() => {});
  ok('once it is closed the changes appear', (await rows(p.a)) === '1(q50),3,4', await rows(p.a));

  console.log('a booking is saved while the sync uploads:');
  await sync(p.b);
  await put(p.b, { transactions: [T(1, { quantity: 50 }), T(4)], maermin_tx_meta: { deleted: { 2: Date.now(), 3: Date.now() }, edited: { 1: Date.now() } } });
  await sync(p.b);
  await book(p.a, T(5));
  await wait(200);
  p.worker.putDelay = 1200;
  const running = sync(p.a);
  await wait(500);
  await book(p.a, T(6));
  await running;
  p.worker.putDelay = 0;
  await wait(400);
  ok('nothing deleted comes back and both bookings are kept', (await rows(p.a)) === '1(q50),4,5,6', await rows(p.a));
  await sync(p.a); await wait(300); await sync(p.b); await wait(300);
  ok('the other device ends with the same list', (await rows(p.b)) === '1(q50),4,5,6', await rows(p.b));

  console.log('the same portfolio renamed on both devices:');
  const portfolio = (id, name) => ({ id, name });
  await p.b.evaluate((l) => localStorage.setItem('maermin_portfolios', JSON.stringify(l)), [portfolio('default', 'From B')]);
  await sync(p.b);
  await p.a.evaluate((l) => localStorage.setItem('maermin_portfolios', JSON.stringify(l)), [portfolio('default', 'From A')]);
  await sync(p.a);
  const toast = p.a.getByText(/Changed on two devices since the last sync: Portfolios/);
  await toast.first().waitFor({ timeout: 3000 }).catch(() => {});
  ok('the app says so', (await toast.count()) > 0);
  if (process.env.SHOTS) {
    await p.a.screenshot({ path: join(process.env.SHOTS, 'conflict-desktop.png') });
    await p.a.setViewportSize({ width: 390, height: 844 });
    await p.a.screenshot({ path: join(process.env.SHOTS, 'conflict-phone.png') });
  }
  console.log('a backup is restored on a synced device:');
  await sync(p.b); await wait(300);
  const file = await p.a.evaluate(() => window.MaerminStorage.exportEncryptedBackup());
  await p.a.setViewportSize({ width: 1300, height: 860 });
  await book(p.a, T(7)); await wait(200);
  await editRemote(p.b);
  await sync(p.a); await wait(300);
  const openDialog = async () => {
    await p.a.evaluate(() => window.MaerminUI.openOverlay('settings'));
    await p.a.getByText('Check or restore a backup').first().click();
    await p.a.getByTestId('restore-file').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) });
  };
  await openDialog();
  await p.a.getByTestId('restore-secret').fill('a wrong guess');
  await p.a.getByRole('button', { name: 'Check backup' }).click();
  await p.a.getByText(/does not open the backup/).waitFor({ timeout: 20000 });
  ok('a wrong password is refused and nothing changes', (await rows(p.a)) === '1(q50),5,6,7', await rows(p.a));
  await p.a.getByTestId('restore-secret').fill(PASSWORD);
  await p.a.getByRole('button', { name: 'Check backup' }).click();
  const report = p.a.getByTestId('restore-report');
  await report.waitFor({ timeout: 20000 });
  ok('the check says what is in the file and what is missing', /4 bookings/.test(await report.innerText()) && /1 of your current bookings is not/.test(await report.innerText()), await report.innerText());
  if (process.env.SHOTS) {
    await p.a.screenshot({ path: join(process.env.SHOTS, 'restore-desktop.png') });
    await p.a.setViewportSize({ width: 390, height: 844 });
    await p.a.screenshot({ path: join(process.env.SHOTS, 'restore-phone.png') });
    await p.a.setViewportSize({ width: 1300, height: 860 });
  }
  ok('"replace" is preselected', await p.a.locator('input[name=restore-mode][value=replace]').isChecked());
  await p.a.getByTestId('restore-go').click();
  await p.a.waitForFunction(() => !!document.querySelector('input[type=password]') && !document.querySelector('[data-testid=restore-dialog]'), null, { timeout: 20000 });
  await unlock(p.a);
  await syncedOnce(p.a); await wait(500);
  ok('the restored bookings survive the next sync', (await rows(p.a)) === '1(q50),4,5,6', await rows(p.a));
  await sync(p.b); await wait(300);
  ok('and reach the other device', (await rows(p.b)) === '1(q50),4,5,6', await rows(p.b));

  console.log('bookings imported without an id:');
  await p.a.keyboard.press('i');
  const imp = p.a.locator('.ui-modal').first();
  await imp.locator('textarea').fill(JSON.stringify({ transactions: ['AAA', 'BBB'].map((symbol) => ({ type: 'buy', category: 'stocks', symbol, quantity: 1, price: 10, date: '2026-01-02', currency: 'EUR' })) }));
  await imp.getByRole('button', { name: /^Import/ }).last().click();
  await wait(500);
  const got = await p.a.evaluate(() => JSON.parse(localStorage.getItem('transactions')).map((t) => t.id));
  ok('each one has an id of its own', got.length === 6 && got.every(Boolean) && new Set(got).size === 6, got);
  ok('no page errors', p.a.errors.length === 0 && p.b.errors.length === 0, [p.a.errors, p.b.errors]);
  await p.done();
} catch (e) { failed++; console.error('  ✗ ' + ((e && e.stack) || e)); }

await browser.close();
server.close();
console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
