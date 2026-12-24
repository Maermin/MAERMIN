#!/usr/bin/env node
// MAERMIN test runner — runs every test/*.test.js in a child process and fails
// the whole run (non-zero exit) if any suite fails. Used by `npm test` and CI.
// Several suites run at once (REVIEW 2026-12 C-05); each prints in one piece, in
// file order. TEST_JOBS=1 runs them one by one.
import { readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(here).filter((f) => f.endsWith('.test.js')).sort();
const jobs = Math.max(1, Math.floor(Number(process.env.TEST_JOBS)) || Math.min(8, availableParallelism()));

function run(f) {
  return new Promise((resolve) => {
    const out = [];
    const p = spawn(process.execPath, [join(here, f)], { stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => out.push(d));
    p.on('error', (e) => resolve({ ok: false, out: Buffer.from(String(e)) }));
    // a suite killed by a signal has code null: a failure like any other
    p.on('close', (code) => resolve({ ok: code === 0, out: Buffer.concat(out) }));
  });
}

const failed = [], done = [];
let next = 0, printed = 0;
async function worker() {
  while (next < files.length) {
    const i = next++;
    done[i] = await run(files[i]);
    for (; done[printed]; printed++) {
      console.log('\n──────── ' + files[printed] + ' ────────');
      process.stdout.write(done[printed].out);
      if (!done[printed].ok) { failed.push(files[printed]); console.log('  ✗ SUITE FAILED: ' + files[printed]); }
      done[printed].out = null;
    }
  }
}
await Promise.all(Array.from({ length: jobs }, worker));

console.log('\n════════════════════════════');
if (failed.length) {
  console.error(failed.length + ' of ' + files.length + ' suites FAILED: ' + failed.join(', '));
  process.exitCode = 1; // not exit(): the output still in the pipe gets written
} else console.log('All ' + files.length + ' suites passed.');
