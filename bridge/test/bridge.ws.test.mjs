// Runs the bridge production loop against a real local runtime (wrangler dev):
//   RELAY_URL=http://127.0.0.1:8799 RELAY_INVITE=test-invite-token node --test test/bridge.ws.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { RelayClient } from '../src/client.js';
import { decide, eventually, makeEnv, review, runScript } from './helpers.mjs';

const base = process.env.RELAY_URL;
const invite = process.env.RELAY_INVITE ?? 'test-invite-token';

if (!base) {
  test('real-runtime tests skipped (set RELAY_URL)', { skip: true }, () => {});
} else {
  const transport = RelayClient.httpTransport(base);

  async function roundTrip(env, taskId) {
    const rb = review({ task_id: taskId, run_id: `run-${taskId}` });
    assert.equal((await runScript(env.contractDir, 'report.mjs', ['-'], JSON.stringify(rb))).code, 0);
    await eventually(() => env.bridge.sendq.length === 0, 10000, 200);
    await eventually(async () => (await env.reviewer.tasks(['AWAITING_REVIEW'])).json.items.some((t) => t.task_id === taskId), 10000, 300);
    const t0 = Date.now();
    await env.reviewer.postDecision('task.decision', decide(rb, { deploy: 'stage' }));
    const r = await runScript(env.contractDir, 'await.mjs', ['--task', taskId, '--run', rb.run_id, '--timeout', '20']);
    assert.deepEqual([r.code, r.out.decision], [0, 'ACCEPT']);
    return Date.now() - t0;
  }

  test('real relay: decisions arrive over WebSocket (T1) and the heartbeat reaches the reviewer', async () => {
    const env = await makeEnv({ transport, relayUrl: base, invite, bridgeOpts: { wsBackoffMs: 50 } });
    const running = env.bridge.run();
    try {
      await eventually(() => env.bridge.link.mode === 'ws', 15000);
      const ms = await roundTrip(env, 'P-1');
      console.log(`# WebSocket round trip (decision posted to decision read by the agent process): ${ms} ms`);
      assert.ok(ms < 3000);
      await eventually(async () => {
        const d = (await env.reviewer.devices()).json.devices?.[0];
        return d?.heartbeat?.transport === 'T1';
      }, 40000, 1000);
      assert.equal((await runScript(env.contractDir, 'status.mjs')).out.transport, 'T1');
    } finally {
      env.bridge.stop();
      await running;
    }
  });

  test('real relay: when WebSocket is blocked the bridge falls back to long-poll (T3) and keeps working', async () => {
    const Blocked = class {
      constructor() {
        throw new Error('websocket blocked by the network');
      }
    };
    const env = await makeEnv({ transport, relayUrl: base, invite, bridgeOpts: { WebSocketImpl: Blocked, wsBackoffMs: 10, longPollWindowMs: 60000 } });
    const running = env.bridge.run();
    try {
      await eventually(() => env.bridge.wsFailures >= 3, 15000, 100);
      const ms = await roundTrip(env, 'P-2');
      console.log(`# long-poll round trip: ${ms} ms`);
      assert.ok(ms < 5000);
      await eventually(async () => (await env.reviewer.devices()).json.devices?.[0]?.heartbeat?.transport === 'T3', 40000, 1000);
    } finally {
      env.bridge.stop();
      await running;
    }
  });
}
