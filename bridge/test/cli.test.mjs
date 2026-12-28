// Command line flow against a real local runtime:
//   RELAY_URL=http://127.0.0.1:8799 RELAY_INVITE=test-invite-token node --test test/cli.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RelayClient } from '../src/client.js';
import { generateKeyPair, sasCode } from '../src/protocol.js';
import { decide, eventually, review, runScript } from './helpers.mjs';

const BIN = resolve(fileURLToPath(new URL('.', import.meta.url)), '../bin/supervisor-bridge.mjs');
const base = process.env.RELAY_URL;
const invite = process.env.RELAY_INVITE ?? 'test-invite-token';

if (!base) {
  test('cli tests skipped (set RELAY_URL)', { skip: true }, () => {});
} else {
  test('cli: init, pair with a human typed SAS, run, status and graceful stop', async () => {
    const root = mkdtempSync(join(tmpdir(), 'slcli-'));
    const [cfgPath, state, shared, inviteFile] = ['config.json', 'state', 'shared', 'invite.txt'].map((n) => join(root, n));
    writeFileSync(inviteFile, invite + '\n');
    const common = ['--config', cfgPath];

    const init = spawnSync(process.execPath, [BIN, 'init', '--relay', base, '--label', 'cli-test', ...common, '--state-dir', state, '--contract-dir', shared, '--isolation', 'L0', '--allow-insecure-localhost', '--invite-file', inviteFile], { encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(JSON.parse(init.stdout).ws, cfg.ws);
    assert.equal((readFileSync(join(state, 'keys', 'device.key.json'), 'utf8').length > 100), true);

    // pairing: the child prints a code; the "app" accepts it and the human types the SAS back
    const deviceKid = JSON.parse(readFileSync(join(state, 'keys', 'device.key.json'), 'utf8')).kid;
    const reviewer = new RelayClient({ ws: cfg.ws, keypair: await generateKeyPair(), transport: RelayClient.httpTransport(base) });
    const pair = spawn(process.execPath, [BIN, 'pair', ...common], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    let out = '';
    pair.stderr.on('data', (d) => (err += d));
    pair.stdout.on('data', (d) => (out += d));
    const code = await eventually(() => err.match(/Pairing code: ([A-Z2-9]{8})/)?.[1], 15000, 100);
    // the link that the phone app parses: relay and workspace travel with the code, nothing secret besides the code itself
    const link = new URL(err.match(/supervisorlink:\/\/pair\?\S+/)[0]);
    assert.deepEqual([link.protocol, link.host, link.searchParams.get('relay'), link.searchParams.get('ws'), link.searchParams.get('code')], ['supervisorlink:', 'pair', cfg.relay, cfg.ws, code]);
    assert.equal((await reviewer.pairAccept(code, 'phone')).status, 200);
    await eventually(() => /6 digit code shown in the app/.test(err), 15000, 100);
    pair.stdin.end((await sasCode(deviceKid, reviewer.keypair.kid, code)) + '\n');
    const pairExit = await new Promise((r) => pair.on('close', r));
    assert.equal(pairExit, 0, err);
    assert.equal(JSON.parse(out).paired, true);

    // a wrong SAS is refused (second pairing attempt with a different "app")
    const reviewer2 = new RelayClient({ ws: cfg.ws, keypair: await generateKeyPair(), transport: RelayClient.httpTransport(base) });
    const pair2 = spawn(process.execPath, [BIN, 'pair', ...common], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err2 = '';
    let out2 = '';
    pair2.stderr.on('data', (d) => (err2 += d));
    pair2.stdout.on('data', (d) => (out2 += d));
    const code2 = await eventually(() => err2.match(/Pairing code: ([A-Z2-9]{8})/)?.[1], 15000, 100);
    assert.equal((await reviewer2.pairAccept(code2, 'tablet')).status, 200);
    await eventually(() => /6 digit code shown in the app/.test(err2), 15000, 100);
    pair2.stdin.end('000000\n');
    assert.equal(await new Promise((r) => pair2.on('close', r)), 1);
    assert.equal(JSON.parse(out2).paired, false);
    assert.equal(JSON.parse(readFileSync(join(state, 'trust.json'), 'utf8')).keys.length, 1); // only the first reviewer is pinned

    // run: a second instance is refused while the first one holds the lock
    const run = spawn(process.execPath, ['--use-env-proxy', BIN, 'run', ...common], { stdio: ['ignore', 'pipe', 'pipe'] });
    let runErr = '';
    run.stderr.on('data', (d) => (runErr += d));
    await eventually(() => existsSync(join(shared, 'state', 'heartbeat.json')) && existsSync(join(shared, 'state', 'ledger-view.json')), 20000, 200);
    const second = spawnSync(process.execPath, [BIN, 'run', ...common], { encoding: 'utf8' });
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /another bridge process is running/);

    // full flow through the agent scripts
    const rb = review({ task_id: 'CLI-1', run_id: 'cli-run-1' });
    assert.equal((await runScript(shared, 'report.mjs', ['-'], JSON.stringify(rb))).code, 0);
    await eventually(async () => (await reviewer.tasks(['AWAITING_REVIEW'])).json.items.some((t) => t.task_id === 'CLI-1'), 15000, 300);
    await reviewer.postDecision('task.decision', decide(rb));
    const got = await runScript(shared, 'await.mjs', ['--task', 'CLI-1', '--run', 'cli-run-1', '--timeout', '15']);
    assert.deepEqual([got.code, got.out.decision], [0, 'ACCEPT']);

    const status = spawnSync(process.execPath, [BIN, 'status', ...common], { encoding: 'utf8' });
    assert.equal(JSON.parse(status.stdout).ok, true);
    const ledger = spawnSync(process.execPath, [BIN, 'ledger', ...common, 'accepted'], { encoding: 'utf8' });
    assert.equal(JSON.parse(ledger.stdout)[0].task_id, 'CLI-1');

    run.kill('SIGTERM');
    const runExit = await new Promise((r) => run.on('close', r));
    assert.equal(runExit, 0, runErr);
    assert.equal(existsSync(join(state, 'bridge.lock')), false); // the lock is released on a clean stop
  });
}
