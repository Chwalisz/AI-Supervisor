// Doctor against simulated networks in front of a real local relay:
//   RELAY_URL=http://127.0.0.1:8799 node --test test/doctor.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { RelayClient } from '../src/client.js';
import { generateKeyPair } from '../src/protocol.js';
import { itRequest, mergeDirect, nodeSupportsProxy, runDoctor, writeReport } from '../src/doctor.js';
import { openBridge } from '../src/setup.js';
import { decide, eventually, makeEnv, pairWithReviewer, review, runScript } from './helpers.mjs';
import { startFront, startProxy } from './front.mjs';

const base = process.env.RELAY_URL;
const invite = process.env.RELAY_INVITE ?? 'test-invite-token';
const QUICK = { idleS: 3, wsPingS: 1, longPollS: 3, shortPolls: 3, timeoutMs: 4000 };

test('node version gate for proxy support', () => {
  assert.deepEqual(['22.20.0', '22.21.0', '23.9.0', '24.4.9', '24.5.0', '25.0.0'].map(nodeSupportsProxy), [false, true, false, false, true, true]);
});

test('it request names the blocked layer in both languages', () => {
  const r = { relay: 'relay.example.com', findings: ['ws_blocked', 'clock_skew'], blocked_layer: 'websocket' };
  const en = itRequest(r, {}, 'en');
  const pl = itRequest(r, {}, 'pl');
  assert.match(en, /relay\.example\.com/);
  assert.match(en, /WebSocket upgrades/);
  assert.match(en, /NTP/);
  assert.match(pl, /Prośba o zezwolenie/);
  assert.match(pl, /NTP/);
  assert.doesNotMatch(en, /password|token|secret/i);
});

test('merging a proxied run with a direct run keeps both variants and prefers the better path', () => {
  const t = (...ok) => ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'].map((id, i) => ({ id, ok: ok[i] ?? null }));
  const mk = (transports, findings = []) => ({ relay: 'r.example', tested_at: 1, params: { ws_ping_s: 25, longpoll_wait_s: 25, shortpoll_s: 3 }, findings, tests: [{ id: 'E5', name: 'x', ok: true, ms: 1, layer: 'http' }], transports });
  const blockedDirect = mergeDirect(mk(t(null, true, null, true, true)), mk(t(false, null, false, null, false), ['ws_blocked']));
  assert.deepEqual([blockedDirect.chosen, blockedDirect.status, blockedDirect.exit_code], ['T2', 'ok', 0]); // only the proxy works
  const both = mergeDirect(mk(t(null, true, null, true, true)), mk(t(true, null, true, null, true)));
  assert.equal(both.chosen, 'T1'); // direct is preferred when it works
  const proxyLongPollOnly = mergeDirect(mk(t(null, false, null, true, true)), mk(t(false, null, false, null, false)));
  assert.deepEqual([proxyLongPollOnly.chosen, proxyLongPollOnly.status], ['T4', 'degraded']);
});

if (!base) {
  test('doctor network simulations skipped (set RELAY_URL)', { skip: true }, () => {});
} else {
  const transport = RelayClient.httpTransport(base);
  async function setup(behavior, relayOverride) {
    const env = await makeEnv({ transport, relayUrl: base, invite, pair: false });
    const front = behavior ? await startFront(base, behavior) : null;
    const cfg = { ...env.cfg, relay: relayOverride ?? front?.url ?? base, allow_insecure_localhost: true };
    return { env, front, cfg };
  }
  const run = (cfg, env, extra = {}) => runDoctor({ cfg, deviceKey: env.deviceKey, opts: QUICK, env: {}, execArgv: [], ...extra });

  test('direct path: WebSocket works, transport T1, exit 0, no request to IT', async () => {
    const { env, cfg } = await setup(null);
    const r = await run(cfg, env);
    assert.deepEqual([r.status, r.chosen, r.exit_code, r.it_request], ['ok', 'T1', 0, null]);
    assert.ok(r.tests.find((t) => t.id === 'E6').ok);
    assert.ok(r.tests.find((t) => t.id === 'E10').ok);
    assert.equal(r.tests.find((t) => t.id === 'E12').ok, true);
    writeReport(join(env.contractDir, 'state'), r);
    assert.equal(JSON.parse(readFileSync(join(env.contractDir, 'state', 'transport.json'), 'utf8')).chosen, 'T1');
    assert.ok(existsSync(join(env.contractDir, 'state', 'doctor-report.md')));
  });

  test('WebSocket blocked by the network: falls back to long-poll (T3), degraded, request to IT is produced', async () => {
    const { env, front, cfg } = await setup({ blockUpgrade: true });
    try {
      const r = await run(cfg, env);
      assert.deepEqual([r.status, r.chosen, r.exit_code], ['degraded', 'T3', 10]);
      assert.ok(r.findings.includes('ws_blocked'));
      assert.match(r.it_request, /WebSocket upgrades/);
    } finally {
      await front.close();
    }
  });

  test('long-poll connections cut after 4 s: the wait is shortened and long-poll is still used', async () => {
    const { env, front, cfg } = await setup({ blockUpgrade: true, cutAfterMs: 4000 });
    try {
      const r = await run(cfg, env, { opts: { ...QUICK, longPollS: 8 } });
      assert.equal(r.chosen, 'T3');
      assert.ok(r.findings.includes('longpoll_shortened'));
      assert.ok(r.params.longpoll_wait_s < 4, `wait ${r.params.longpoll_wait_s}`);
    } finally {
      await front.close();
    }
  });

  test('long-poll cut after 1.5 s and WebSocket blocked: short-poll (T5)', async () => {
    const { env, front, cfg } = await setup({ blockUpgrade: true, cutAfterMs: 1500 });
    try {
      const r = await run(cfg, env);
      assert.deepEqual([r.chosen, r.status], ['T5', 'degraded']);
      assert.ok(r.findings.includes('longpoll_cut'));
    } finally {
      await front.close();
    }
  });

  test('idle WebSocket connections are cut after 2 s: a shorter keep-alive interval keeps T1 usable', async () => {
    const { env, front, cfg } = await setup({ idleCutMs: 2000 });
    try {
      const r = await run(cfg, env, { opts: { ...QUICK, idleS: 4, wsPingS: 3 } });
      assert.equal(r.chosen, 'T1');
      assert.ok(r.findings.includes('ws_idle_cut'));
      assert.ok(r.params.ws_ping_s <= 1, `ping ${r.params.ws_ping_s}`);
    } finally {
      await front.close();
    }
  });

  test('relay unreachable: no transport, exit 20, the blocked layer is TCP', async () => {
    const { env, cfg } = await setup(null, 'http://127.0.0.1:9');
    const r = await run(cfg, env);
    assert.deepEqual([r.status, r.chosen, r.exit_code, r.blocked_layer], ['fail', null, 20, 'tcp']);
    assert.match(r.it_request, /TCP connection/);
  });

  test('captive portal answering for the relay host: integrity problem, exit 30', async () => {
    const { env, front, cfg } = await setup({ portal: true });
    try {
      const r = await run(cfg, env);
      assert.deepEqual([r.exit_code, r.findings.includes('portal_or_filter')], [30, true]);
    } finally {
      await front.close();
    }
  });

  test('proxy requiring authentication is reported with a clear finding', async () => {
    const { env, front, cfg } = await setup({ status407: true });
    try {
      const r = await run(cfg, env);
      assert.ok(r.findings.includes('proxy_auth_required'));
      assert.equal(r.exit_code, 20);
      assert.match(r.it_request, /authentication/);
    } finally {
      await front.close();
    }
  });

  test('clock far from the server time: integrity problem, exit 30', async () => {
    const { env, cfg } = await setup(null);
    const r = await run(cfg, env, { now: () => Math.floor(Date.now() / 1000) + 900 });
    assert.deepEqual([r.exit_code, r.findings.includes('clock_skew')], [30, true]);
    assert.match(r.it_request, /NTP/);
  });

  test('proxy variable set but Node not told to use it: reported instead of silently ignored', async () => {
    const { env, cfg } = await setup(null);
    const r = await run(cfg, env, { env: { HTTPS_PROXY: 'http://user:secret@proxy.corp:3128', HTTP_PROXY: 'http://user:secret@proxy.corp:3128' } });
    assert.ok(r.findings.includes('proxy_env_ignored'));
    assert.doesNotMatch(JSON.stringify(r), /secret/); // credentials in the proxy URL are never stored in reports
  });

  test('untrusted TLS certificate (self-signed server): reported as integrity problem', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sltls-'));
    const gen = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost/O=Corporate Inspection Proxy', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { encoding: 'utf8' });
    assert.equal(gen.status, 0, gen.stderr);
    const srv = https.createServer({ key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) }, (req, res) => res.end('{}'));
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { env, cfg } = await setup(null, `https://127.0.0.1:${srv.address().port}`);
    try {
      const r = await run(cfg, env);
      assert.ok(r.findings.includes('tls_untrusted'));
      assert.equal(r.exit_code, 30);
      assert.equal(r.tests.find((t) => t.id === 'E4').issuer, 'Corporate Inspection Proxy');
      assert.match(r.it_request, /certificate is not trusted/);
    } finally {
      srv.close();
      writeFileSync(join(dir, 'done'), '1');
    }
  });

  test('bridge applies the plan: with WebSocket blocked it receives decisions over long-poll and reports T3', async () => {
    const { env, front } = await setup({ blockUpgrade: true });
    const cfg = { ...env.cfg, relay: front.url, allow_insecure_localhost: true };
    const opened = await openBridge({ configPath: env.configPath, cfg, transport: RelayClient.httpTransport(front.url), log: process.env.DEBUG_BRIDGE ? (...a) => console.error('[bridge]', ...a) : () => {} });
    Object.assign(opened.bridge, { wsBackoffMs: 10, longPollWindowMs: 60000 });
    const rev = new RelayClient({ ws: cfg.ws, keypair: await generateKeyPair(), transport });
    await pairWithReviewer({ bridge: opened.bridge, trust: opened.trust, reviewer: rev });
    const running = opened.bridge.run();
    try {
      await eventually(() => opened.bridge.plan?.chosen === 'T3', 90000, 500);
      const rb = review({ task_id: 'D-1', run_id: 'run-d1' });
      assert.equal((await runScript(env.contractDir, 'report.mjs', ['-'], JSON.stringify(rb))).code, 0);
      await eventually(async () => (await rev.tasks(['AWAITING_REVIEW'])).json.items.some((t) => t.task_id === 'D-1'), 15000, 300);
      await rev.postDecision('task.decision', decide(rb));
      const got = await runScript(env.contractDir, 'await.mjs', ['--task', 'D-1', '--run', 'run-d1', '--timeout', '20']);
      assert.equal(got.out.decision, 'ACCEPT');
      assert.equal(opened.bridge.transportCode(), 'T3');
      const st = await runScript(env.contractDir, 'status.mjs');
      assert.equal(st.out.doctor, 'degraded');
    } finally {
      opened.bridge.stop();
      await running;
      await front.close();
    }
  });

  test('through a proxy: the battery uses the proxy (T2), traffic really passes through it, credentials are not stored', async () => {
    const { env } = await setup(null);
    const proxy = await startProxy();
    const BIN = fileURLToPath(new URL('../bin/supervisor-bridge.mjs', import.meta.url));
    try {
      const authProxy = proxy.url.replace('http://', 'http://user:secret@');
      // asynchronous spawn: the proxy lives in this process and must keep serving while the child runs
      const child = spawn(process.execPath, ['--use-env-proxy', BIN, 'doctor', '--config', env.configPath, '--json', '--quick', '--no-also-direct', '--no-write'], {
        env: { ...process.env, HTTP_PROXY: authProxy, http_proxy: authProxy, NO_PROXY: '', no_proxy: '' },
      });
      const r = { stdout: '', stderr: '' };
      child.stdout.on('data', (d) => (r.stdout += d));
      child.stderr.on('data', (d) => (r.stderr += d));
      await new Promise((done) => child.on('close', done));
      const report = JSON.parse(r.stdout);
      assert.equal(report.proxy_active, true, r.stderr);
      assert.equal(report.chosen, 'T2');
      assert.ok(proxy.stats.requests + proxy.stats.connects >= 1, JSON.stringify(proxy.stats)); // without the proxy both counters would stay 0
      assert.doesNotMatch(r.stdout, /secret/);
      assert.equal(report.tests.find((t) => t.id === 'E3').name, 'tcp to proxy');
    } finally {
      await proxy.close();
    }
  });
}
