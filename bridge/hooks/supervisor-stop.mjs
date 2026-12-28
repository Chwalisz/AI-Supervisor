#!/usr/bin/env node
// Claude Code Stop hook: reminds the agent once that a review is still pending instead of stopping.
// It blocks the stop at most once per waiting run, so it can never trap the agent in a loop.
// Usage: supervisor-stop.mjs --dir CONTRACT_DIR

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitingTasks } from './gate-lib.mjs';

const argv = process.argv.slice(2);
const dir = argv[argv.indexOf('--dir') + 1];
let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  /* no input: continue with defaults */
}
if (!dir || !existsSync(join(dir, 'state', 'ledger-view.json')) || input.stop_hook_active === true) process.exit(0);

let waiting = [];
try {
  waiting = waitingTasks(JSON.parse(readFileSync(join(dir, 'state', 'ledger-view.json'), 'utf8')));
} catch {
  process.exit(0);
}
if (!waiting.length) process.exit(0);

const marks = join(tmpdir(), 'supervisor-link-hooks');
mkdirSync(marks, { recursive: true, mode: 0o700 });
const file = join(marks, createHash('sha256').update(dir).digest('hex').slice(0, 16) + '.json');
let reminded = [];
try {
  reminded = JSON.parse(readFileSync(file, 'utf8'));
} catch {
  /* first reminder */
}
const key = waiting.map((w) => w.id + ':' + w.run).join(',');
if (reminded.includes(key)) process.exit(0);
writeFileSync(file, JSON.stringify([...reminded, key].slice(-50)), { mode: 0o600 });
process.stderr.write('Supervisor: task ' + waiting[0].id + ' (run ' + waiting[0].run + ') is still waiting for the reviewer decision. Wait for it with node <skill>/scripts/await.mjs before finishing.\n');
process.exit(2);
