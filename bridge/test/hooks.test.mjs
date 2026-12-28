import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPolicy } from '../hooks/policy.mjs';
import { decide, drained, makeEnv, runScript, seqReview, startPump } from './helpers.mjs';

const HOOKS = resolve(fileURLToPath(new URL('.', import.meta.url)), '../hooks');
const GATE = join(HOOKS, 'supervisor-gate.mjs');
const STOP = join(HOOKS, 'supervisor-stop.mjs');

const run = (script, args, input) => {
  const r = spawnSync(process.execPath, [script, ...args], { input: typeof input === 'string' ? input : JSON.stringify(input ?? {}), encoding: 'utf8' });
  return { code: r.status, err: r.stderr };
};
const view = (tasks) => ({ v: 1, ws: 'w', tasks, chains: {}, lists: { accepted: [], rejected: [] }, releases: [] });
const waitingSeq = view({ 'T-1': { state: 'AWAITING_REVIEW', mode: 'SEQUENTIAL', chain_id: 'C1', position: 1, runs: { 'run-1': { state: 'AWAITING_REVIEW' } } } });
function contract(v, raw) {
  const dir = mkdtempSync(join(tmpdir(), 'slhook-'));
  mkdirSync(join(dir, 'state'));
  if (v !== null) writeFileSync(join(dir, 'state', 'ledger-view.json'), raw ?? JSON.stringify(v));
  return dir;
}
const gate = (dir, tool_name, tool_input = {}, extra = []) => run(GATE, ['--dir', dir, ...extra], { tool_name, tool_input, cwd: '/p' });
const bash = (dir, command, extra) => gate(dir, 'Bash', { command }, extra);

test('gate: nothing is blocked when no sequential review is pending', () => {
  for (const v of [null, view({}), view({ 'T-1': { state: 'ACCEPTED', mode: 'SEQUENTIAL', runs: {} } }), view({ 'T-2': { state: 'QUEUED', mode: 'SEQUENTIAL', runs: {} } }), view({ 'P-1': { state: 'AWAITING_REVIEW', mode: 'PARALLEL', runs: { r: { state: 'AWAITING_REVIEW' } } } })]) {
    const dir = contract(v);
    assert.equal(gate(dir, 'Write', { file_path: '/x' }).code, 0);
    assert.equal(bash(dir, 'rm -rf build').code, 0);
  }
  assert.equal(gate('/nonexistent/supervisor/dir', 'Write').code, 0); // a project that is not supervised here
});

test('gate: strict while a sequential task waits: writes and shell are blocked, the supervisor scripts and read-only commands pass', () => {
  const dir = contract(waitingSeq);
  for (const t of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    const r = gate(dir, t, { file_path: '/x' });
    assert.equal(r.code, 2, t);
    assert.match(r.err, /T-1.*run-1/);
    assert.match(r.err, /await\.mjs --task T-1 --run run-1/);
  }
  for (const t of ['Read', 'Glob', 'Grep', 'WebSearch', 'TodoWrite']) assert.equal(gate(dir, t).code, 0, t);
  const allowed = [
    'node /opt/supervisor-link/skills/ai-supervisor/scripts/await.mjs --task T-1 --run run-1 --timeout 900',
    'node .claude/skills/ai-supervisor/scripts/status.mjs', 'node ./ai-supervisor/scripts/report.mjs -', 'git status', 'git diff --stat', 'git log --oneline -5', 'ls -la src', 'cat README.md', 'sleep 5', 'pwd',
  ];
  const blocked = [
    'rm -rf build', 'echo hi > f.txt', 'ls; rm x', 'cat a | sh', 'git diff --output=x', 'ls $(rm x)', 'cat `id`', 'node scripts/../../evil.mjs',
    'node /tmp/evil/ai-supervisor/scripts/await.mjs; rm x', 'node /tmp/evil/ai-supervisor/scripts/await.mjs && rm x', 'sleep 5; rm x', 'python3 -c "print(1)"', 'git commit -am x', 'git push', 'npm test', '', '   ', 'cat a\nrm b',
    'node ai-supervisor/scripts/await.mjs --task a\\\nb',
  ];
  for (const c of allowed) assert.equal(bash(dir, c).code, 0, c);
  for (const c of blocked) assert.equal(bash(dir, c).code, 2, JSON.stringify(c));
  for (const t of ['Monitor', 'PowerShell']) assert.equal(gate(dir, t, { command: 'rm x' }).code, 2, t);
});

test('gate: MCP tools and unknown tools are blocked unless explicitly allowed', () => {
  const dir = contract(waitingSeq);
  assert.equal(gate(dir, 'mcp__docs__search').code, 2);
  assert.equal(gate(dir, 'Mystery').code, 2);
  assert.equal(gate(dir, 'mcp__docs__search', {}, ['--allow-tool', 'mcp__docs__.*']).code, 0);
  assert.equal(gate(dir, 'mcp__other__write', {}, ['--allow-tool', 'mcp__docs__.*']).code, 2);
  assert.equal(gate(dir, 'mcp__docs__search_and_delete', {}, ['--allow-tool', 'mcp__docs__search']).code, 2); // the pattern is anchored
});

test('gate: fails closed on bad input, bad state and bad configuration', () => {
  const corrupt = contract(null);
  writeFileSync(join(corrupt, 'state', 'ledger-view.json'), '{not json');
  assert.equal(gate(corrupt, 'Write').code, 2);
  assert.equal(bash(corrupt, 'ls').code, 2);
  const ok = contract(waitingSeq);
  assert.equal(run(GATE, ['--dir', ok], 'not json').code, 2);
  assert.equal(run(GATE, ['--dir', ok], '').code, 2);
  assert.equal(run(GATE, [], { tool_name: 'Write' }).code, 2); // no --dir
});

test('gate: always runs its main code, also through a symlink or a relative path', () => {
  const dir = contract(waitingSeq);
  const tmp = mkdtempSync(join(tmpdir(), 'slhooklink-'));
  symlinkSync(GATE, join(tmp, 'gate-link.mjs'));
  const input = JSON.stringify({ tool_name: 'Write', tool_input: {} });
  assert.equal(spawnSync(process.execPath, [join(tmp, 'gate-link.mjs'), '--dir', dir], { input, encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync(process.execPath, ['./supervisor-gate.mjs', '--dir', dir], { input, encoding: 'utf8', cwd: HOOKS }).status, 2);
});

test('stop hook: reminds once per waiting run and never traps the agent in a loop', () => {
  const dir = contract(waitingSeq);
  const first = run(STOP, ['--dir', dir], { hook_event_name: 'Stop' });
  assert.equal(first.code, 2);
  assert.match(first.err, /T-1.*waiting for the reviewer decision/);
  assert.equal(run(STOP, ['--dir', dir], { hook_event_name: 'Stop' }).code, 0); // second attempt may stop
  assert.equal(run(STOP, ['--dir', contract(waitingSeq)], { stop_hook_active: true }).code, 0);
  assert.equal(run(STOP, ['--dir', contract(view({}))], {}).code, 0);
  assert.equal(run(STOP, ['--dir', '/nonexistent'], {}).code, 0);
});

test('policy: managed settings fragment is fail-closed, exec form, narrow pre-approval', () => {
  const p = buildPolicy({ node: '/usr/bin/node', hooksDir: '/opt/supervisor-link/hooks', contractDir: '/var/lib/supervisor-link/main/shared', skillScriptsDir: '/opt/supervisor-link/skills/ai-supervisor/scripts', allowTools: ['mcp__docs__.*'] });
  const pre = p.hooks.PreToolUse[0];
  assert.match(pre.matcher, /Write/);
  assert.match(pre.matcher, /Bash/);
  assert.match(pre.matcher, /mcp__/);
  const h = pre.hooks[0];
  assert.deepEqual([h.type, h.command, h.onFailure, h.timeout], ['command', '/usr/bin/node', 'block', 10]);
  assert.deepEqual(h.args.slice(0, 3), ['/opt/supervisor-link/hooks/supervisor-gate.mjs', '--dir', '/var/lib/supervisor-link/main/shared']);
  assert.deepEqual(h.args.slice(3), ['--allow-tool', 'mcp__docs__.*']);
  assert.ok(p.permissions.allow.every((r) => r.startsWith('Bash(node /opt/supervisor-link/skills/ai-supervisor/scripts/')));
  assert.equal(p.permissions.allow.length, 14);
  assert.ok(!JSON.stringify(p).includes('allowManagedHooksOnly')); // user hooks of other tools stay usable
  assert.throws(() => buildPolicy({ node: 'node', hooksDir: '/a', contractDir: '/b', skillScriptsDir: '/c' }), /absolute/);
  assert.deepEqual(JSON.parse(JSON.stringify(p)), p);
});

test('end to end with the real bridge: the gate follows the ledger from request to decision', async () => {
  const env = await makeEnv();
  const stop = startPump(env.bridge);
  try {
    const dir = env.contractDir;
    await runScript(dir, 'chain.mjs', ['-'], JSON.stringify({ chain_id: 'C1', tasks: [{ task_id: 'T-1', title: 'a' }, { task_id: 'T-2', title: 'b' }] }));
    assert.equal(gate(dir, 'Write').code, 0); // nothing waiting yet
    const rb = seqReview('T-1', 1);
    await runScript(dir, 'report.mjs', ['-'], JSON.stringify(rb));
    assert.equal(gate(dir, 'Write').code, 2);
    assert.equal(bash(dir, 'rm -rf .').code, 2);
    assert.equal(bash(dir, 'node ' + resolve(HOOKS, '../../skills/ai-supervisor') + '/scripts/status.mjs').code, 0);
    await env.reviewer.postDecision('task.decision', decide(rb));
    const got = await runScript(dir, 'await.mjs', ['--task', 'T-1', '--run', rb.run_id, '--timeout', '10']);
    assert.equal(got.out.decision, 'ACCEPT');
    assert.equal(gate(dir, 'Write').code, 0); // released by the signed decision
    await drained(env.bridge);
  } finally {
    await stop();
  }
});
