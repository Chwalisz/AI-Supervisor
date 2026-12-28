// Installer tests run as a normal user below a temporary prefix (no accounts, no systemd calls).
// Accounts, ownership, group membership and starting the real service are NOT covered here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SCRIPT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../deploy/install.sh');
const base = process.env.RELAY_URL;
const invite = process.env.RELAY_INVITE ?? 'test-invite-token';

const install = (args) => spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8' });
const fresh = () => mkdtempSync(join(tmpdir(), 'slinst-'));
const mode = (p) => statSync(p).mode & 0o7777;
const baseArgs = (prefix, extra = []) => ['--prefix', prefix, '--no-users', '--no-systemd', ...extra];
function tree(dir, out = []) {
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, f.name);
    if (f.isDirectory()) tree(p, out);
    else out.push(p);
  }
  return out;
}
const digest = (prefix) => tree(prefix).sort().map((f) => `${f}:${createHash('sha256').update(readFileSync(f)).digest('hex')}`).join('\n');

test('installer: help, input validation and dry run', () => {
  assert.match(install(['--help']).stdout, /supervisor-link installer/);
  assert.equal(install(['--bogus']).status, 1);
  assert.match(install(['--name', 'Bad Name', '--no-users']).stderr, /--name must be/);
  assert.match(install(['--no-users', '--relay', 'http://evil.example']).stderr, /https/);
  assert.match(install(['--no-users', '--invite-file', '/etc/hostname']).stderr, /--invite-file needs --relay/);
  assert.match(install(['--name', 'x']).stderr, /run as root|agent-user/); // non-root without --no-users is refused
  const p = fresh();
  const dry = install(baseArgs(p, ['--dry-run']));
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /\+ cp -R/);
  assert.equal(existsSync(join(p, 'opt')), false); // nothing was created
});

test('installer: layout, permissions, rendered unit, managed policy, idempotence', () => {
  const p = fresh();
  const args = ['--prefix', p, '--no-users', '--name', 'main', '--allow-tool', 'mcp__docs__.*'];
  const r = install(args);
  assert.equal(r.status, 0, r.stderr);
  const opt = join(p, 'opt/supervisor-link');
  for (const f of ['bridge/bin/supervisor-bridge.mjs', 'bridge/src/engine.js', 'hooks/supervisor-gate.mjs', 'hooks/gate-lib.mjs', 'hooks/policy.mjs', 'skills/ai-supervisor/SKILL.md', 'skills/ai-supervisor/scripts/await.mjs']) {
    assert.ok(existsSync(join(opt, f)), f);
  }
  assert.ok(mode(join(opt, 'bridge/bin/supervisor-bridge.mjs')) & 0o100);
  for (const f of tree(opt)) assert.equal(mode(f) & 0o022, 0, `${f} is writable by group or others`);
  const shared = join(p, 'var/lib/supervisor-link/main/shared');
  assert.equal(mode(join(p, 'var/lib/supervisor-link/main/state')), 0o700);
  assert.equal(mode(join(shared, 'inbox')), 0o750);
  assert.equal(mode(join(shared, 'outbox')), 0o2770); // setgid: files written by the agent keep the shared group
  assert.equal(mode(join(shared, 'outbox/done')), 0o2770);

  const text = readFileSync(join(p, 'etc/systemd/system/supervisor-bridge-main.service'), 'utf8');
  assert.doesNotMatch(text, /@[A-Z]+@/); // every placeholder was replaced
  for (const needle of ['User=supervisor', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'CapabilityBoundingSet=', '--use-env-proxy --use-system-ca', `ReadWritePaths=${join(p, 'var/lib/supervisor-link/main')}`, `--config ${join(p, 'etc/supervisor-link/main.json')}`]) {
    assert.ok(text.includes(needle), needle);
  }

  const policy = JSON.parse(readFileSync(join(p, 'etc/claude-code/managed-settings.d/50-supervisor-link-main.json'), 'utf8'));
  const h = policy.hooks.PreToolUse[0].hooks[0];
  assert.equal(h.onFailure, 'block');
  assert.deepEqual(h.args.slice(0, 3), [join(opt, 'hooks/supervisor-gate.mjs'), '--dir', shared]);
  assert.ok(h.args.includes('mcp__docs__.*'));
  assert.ok(policy.permissions.allow.every((x) => x.includes(join(opt, 'skills/ai-supervisor/scripts'))));
  assert.match(r.stdout, /register the device/); // no invite given: the next steps explain how

  const before = digest(p);
  assert.equal(install(args).status, 0);
  assert.equal(digest(p), before); // running it again changes nothing
});

test('installer: the rendered unit has no unknown or invalid settings for systemd (static check)', () => {
  const p = fresh();
  assert.equal(install(['--prefix', p, '--no-users', '--name', 'main']).status, 0);
  const unit = join(p, 'etc/systemd/system/supervisor-bridge-main.service');
  const r = spawnSync('systemd-analyze', ['verify', unit], { encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  const syntaxProblems = out.split('\n').filter((l) => /Unknown (key|section)|Invalid|not a valid|Failed to parse|Assignment outside/i.test(l));
  assert.deepEqual(syntaxProblems, [], out);
});

test('installer: --no-claude-policy prints the policy and writes nothing', () => {
  const p = fresh();
  const r = install(baseArgs(p, ['--no-claude-policy']));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(join(p, 'etc/claude-code')), false);
  assert.match(r.stdout, /"onFailure": "block"/);
});

test('installer: uninstall removes program and policy, keeps data unless --purge', () => {
  const p = fresh();
  install(baseArgs(p));
  writeFileSync(join(p, 'var/lib/supervisor-link/main/state/keep.txt'), 'x');
  const u = install(baseArgs(p, ['--uninstall']));
  assert.equal(u.status, 0, u.stderr);
  assert.equal(existsSync(join(p, 'opt/supervisor-link')), false);
  assert.equal(existsSync(join(p, 'etc/claude-code/managed-settings.d/50-supervisor-link-main.json')), false);
  assert.equal(existsSync(join(p, 'var/lib/supervisor-link/main/state/keep.txt')), true);
  install(baseArgs(p, ['--uninstall', '--purge']));
  assert.equal(existsSync(join(p, 'var/lib/supervisor-link/main')), false);
});

if (!base) {
  test('installer registration against a relay skipped (set RELAY_URL)', { skip: true }, () => {});
} else {
  test('installer with an invite: registers the device, removes the invite copy and the installed bridge passes doctor', async () => {
    const p = fresh();
    const inviteFile = join(p, 'invite.txt');
    writeFileSync(inviteFile, invite);
    const r = install(['--prefix', p, '--no-users', '--no-systemd', '--name', 'main', '--relay', base, '--allow-insecure-localhost', '--invite-file', inviteFile]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const cfgFile = join(p, 'etc/supervisor-link/main.json');
    const cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
    assert.equal(cfg.relay, base);
    assert.equal(cfg.contract_dir, join(p, 'var/lib/supervisor-link/main/shared'));
    assert.equal(cfg.isolation, 'L0'); // --no-users installs are development installs
    const state = join(p, 'var/lib/supervisor-link/main/state');
    assert.equal(mode(join(state, 'keys/device.key.json')), 0o600);
    assert.equal(existsSync(join(state, 'invite.tmp')), false);
    assert.equal(existsSync(join(state, 'config.json')), false);
    // the installed copy runs the self-test and writes its report where the skill expects it
    const child = spawn(process.execPath, ['--use-env-proxy', join(p, 'opt/supervisor-link/bridge/bin/supervisor-bridge.mjs'), 'doctor', '--config', cfgFile, '--json', '--quick'], { env: { ...process.env, HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const code = await new Promise((done) => child.on('close', done));
    const report = JSON.parse(out);
    assert.deepEqual([code, report.chosen, report.status], [0, 'T1', 'ok']);
    assert.ok(existsSync(join(cfg.contract_dir, 'state', 'transport.json')));
  });
}
