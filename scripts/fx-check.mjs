#!/usr/bin/env node
// Currency-conversion guard. Stored prices are EUR already: a module reads them
// with MaerminMetrics.priceEUR and never converts them again. Amounts of a
// booking go through MaerminFxHistory.txAmountToEUR. Private toEUR / priceEUR
// copies are how prices came to be converted twice, so each file may define at
// most the count in scripts/fx-baseline.json; it only goes down.
// `node scripts/fx-check.mjs --update` rewrites the baseline after a reduction.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE = join(root, 'scripts', 'fx-baseline.json');
// The shared helpers live here.
const EXEMPT = new Set(['fx-history.js', 'metrics.js', 'utils.js']);
const NAME = '(?:toEUR|priceEUR|priceInEUR|quoteEUR|eur|toBase)';
const DEFINITION = new RegExp(`\\bfunction\\s+${NAME}\\s*\\(|\\b${NAME}\\s*[=:]\\s*(?:async\\s+)?(?:function\\b|\\([^()]*\\)\\s*=>|\\w+\\s*=>)`, 'g');

export function countIn(source) { return (source.match(DEFINITION) || []).length; }
export function counts() {
  const files = readdirSync(root).filter((n) => n.endsWith('.js') && !EXEMPT.has(n)).concat(['mcp/lib/index.js']).sort();
  const out = {};
  for (const f of files) { const n = countIn(readFileSync(join(root, f), 'utf8')); if (n) out[f] = n; }
  return out;
}

export function run({ update = false, quiet = false } = {}) {
  const now = counts();
  let base = {};
  try { base = JSON.parse(readFileSync(BASELINE, 'utf8')); } catch (e) { base = {}; }
  const errors = [];
  for (const [f, n] of Object.entries(now)) {
    if (n > (base[f] || 0)) errors.push(`${f}: ${n} private EUR conversion(s), baseline ${base[f] || 0}. Use MaerminMetrics.priceEUR for prices (they are EUR already) or MaerminFxHistory.txAmountToEUR for booked amounts.`);
  }
  if (update && !errors.length) writeFileSync(BASELINE, JSON.stringify(now, null, 2) + '\n');
  const total = Object.values(now).reduce((a, b) => a + b, 0);
  if (!quiet) {
    if (errors.length) errors.forEach((e) => console.error('  ✗ ' + e));
    else console.log(`✓ currency: ${total} private EUR conversion(s) left in ${Object.keys(now).length} file(s), none new`);
  }
  return { errors, total, counts: now };
}

if (process.argv[1] && /fx-check.mjs$/.test(process.argv[1])) {
  if (run({ update: process.argv.includes('--update') }).errors.length) process.exit(1);
}
