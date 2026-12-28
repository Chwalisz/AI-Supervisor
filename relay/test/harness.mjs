// Test harness: the same scenarios run in-process (MemoryStore) and over HTTP (wrangler dev, SqliteStore).

import assert from 'node:assert/strict';
import { MemoryStore } from '../src/memory-store.js';
import { createRelay } from '../src/relay-core.js';
import { RelayClient } from '../src/client.js';
import {
  generateKeyPair, generatePairingCode, newWorkspaceId, sasCode,
} from '../src/protocol.js';

export const INVITE = 'test-invite-token';

export function memoryHarness({ env = { INVITE_TOKEN: INVITE }, notifier = null } = {}) {
  let t = Math.floor(Date.now() / 1000);
  const now = () => t;
  const pushes = [];
  // One relay and one store per workspace, like one Durable Object per workspace in production.
  const instances = new Map();
  const instance = (ws) => {
    if (!instances.has(ws)) {
      const store = new MemoryStore();
      const relay = createRelay({
        store,
        env,
        now,
        notifier: notifier ?? { async send(sub) { pushes.push(sub); return { ok: true }; } },
      });
      instances.set(ws, { store, relay });
    }
    return instances.get(ws);
  };
  const transport = async (method, pathQuery, headers, body) => {
    const req = new Request('http://relay.test' + pathQuery, { method, headers, body: method === 'GET' ? undefined : body });
    const { relay } = instance(pathQuery.split('/')[2]);
    const res = await relay.handle(req, pathQuery.split('/')[2]);
    await relay.drain();
    return { status: res.status, text: await res.text(), headers: res.headers };
  };
  return { mode: 'memory', newWs: async () => newWorkspaceId(), instance, now, advance: (s) => { t += s; }, transport, pushes, invite: env.INVITE_TOKEN };
}

export function httpHarness(base, invite) {
  return {
    mode: 'http',
    base,
    now: () => Math.floor(Date.now() / 1000),
    transport: RelayClient.httpTransport(base),
    invite,
    // Real deployments hand out workspace ids; random ids are refused by the Worker.
    newWs: async () => (await (await fetch(base + '/v1/new', { method: 'POST', headers: { 'x-sl-invite': invite } })).json()).ws,
  };
}

export async function pairReviewer(device, reviewer, label = 'phone') {
  const code = generatePairingCode();
  assert.equal((await device.pairOffer(code, 'ai-laptop')).result.status, 'accepted');
  const acc = await reviewer.pairAccept(code, label);
  assert.equal(acc.status, 200, acc.text);
  const pend = await device.pairPending();
  const item = pend.json.items.find((i) => i.kid === reviewer.keypair.kid);
  assert.ok(item, 'pending reviewer visible to the device');
  // Both sides compute the SAS independently from the keys they hold.
  assert.equal(await sasCode(device.keypair.kid, item.kid, code), await sasCode(device.keypair.kid, reviewer.keypair.kid, code));
  assert.equal((await device.pairConfirm(item.kid, 'confirm')).result.status, 'accepted');
  assert.equal((await reviewer.pairStatus()).json.status, 'active');
  return code;
}

export async function setup(h, { pair = true } = {}) {
  const ws = await h.newWs();
  const device = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  const reg = await device.register(h.invite, 'ai-laptop');
  assert.equal(reg.status, 201, reg.text);
  const reviewer = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  if (pair) await pairReviewer(device, reviewer);
  return { ws, device, reviewer };
}

export const reviewBody = (o = {}) => ({
  task_id: 'T-1', title: 'Add login form', mode: 'PARALLEL', run_id: 'run-1', attempt: 1,
  summary: 'Implemented and tested', tests: { passed: 12, failed: 0, skipped: 1, duration_s: 31 },
  artifacts: [{ name: 'diff.patch', sha256: 'a'.repeat(64), size: 1200 }],
  context_hash: 'b'.repeat(64), agent: { name: 'claude-code', version: '2.0', kind: 'claude-code' },
  ...o,
});

export const decisionBody = (rb, o = {}) => ({
  task_id: rb.task_id, run_id: rb.run_id, attempt: rb.attempt, decision: 'ACCEPT',
  reviewed: { context_hash: rb.context_hash, artifacts_sha256: rb.artifacts.map((a) => a.sha256) },
  ...o,
});

export const keyResolver = (...pairs) => async (kid) => pairs.find((p) => p.kid === kid)?.publicKey ?? null;
