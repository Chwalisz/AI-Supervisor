#!/usr/bin/env node
// Claude Code PreToolUse hook (strict gate).
// While a sequential task waits for the reviewer decision, tools that can change anything are blocked.
// Exit code 2 blocks the call and the message on stderr is shown to the agent. The hook fails closed:
// unreadable input or state blocks the call. Configure it with "onFailure": "block" so that even a crash blocks.
//
// Limits (also documented): a hook is not a hard security boundary. A shell command that passes the
// allow-list can still do things the pattern did not foresee, and at isolation level L0 the agent can edit
// the files this hook reads. The real guarantees are the bridge (signed decisions, chain gate) and, for
// level L1, the separate account that owns the state.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { READ_TOOLS, SHELL_TOOLS, WRITE_TOOLS, shellAllowed, waitingTasks } from './gate-lib.mjs';

const argv = process.argv.slice(2);
const opt = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));
const dir = opt('--dir')[0];
const allowTools = opt('--allow-tool').map((p) => new RegExp('^(?:' + p + ')$'));

const deny = (msg) => {
  process.stderr.write('Supervisor gate: ' + msg + '\n');
  process.exit(2);
};

if (!dir) deny('misconfigured (no --dir). Blocking by default.');
let input;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  deny('cannot read the hook input. Blocking by default.');
}
if (!existsSync(dir)) process.exit(0); // this machine does not supervise the project
const viewFile = join(dir, 'state', 'ledger-view.json');
let view = null;
if (existsSync(viewFile)) {
  try {
    view = JSON.parse(readFileSync(viewFile, 'utf8'));
  } catch {
    deny('the supervisor state file is unreadable. Blocking by default.');
  }
}
const waiting = waitingTasks(view);
if (!waiting.length) process.exit(0);

const tool = String(input?.tool_name ?? '');
const first = waiting[0];
const how = 'Wait for the decision with: node <skill>/scripts/await.mjs --task ' + first.id + ' --run ' + first.run + ' --timeout 900';
const why = 'task ' + first.id + ' (run ' + first.run + ') is waiting for the reviewer decision, so tools that change files or run commands are blocked. ';
if (READ_TOOLS.has(tool)) process.exit(0);
if (WRITE_TOOLS.has(tool)) deny(why + how);
if (SHELL_TOOLS.has(tool)) {
  if (shellAllowed(input?.tool_input?.command)) process.exit(0);
  deny(why + 'Only the supervisor scripts and a few read-only commands are allowed meanwhile. ' + how);
}
if (allowTools.some((re) => re.test(tool))) process.exit(0);
deny(why + 'The tool ' + tool + ' is not on the allow-list. ' + how);
