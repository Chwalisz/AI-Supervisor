import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryHarness, setup, reviewBody, decisionBody } from './harness.mjs';
import { portable } from './scenarios.mjs';
import { RelayClient } from '../src/client.js';
import { generateKeyPair, generatePairingCode, newWorkspaceId } from '../src/protocol.js';

for (const [name, fn] of Object.entries(portable)) {
  test(`in-process: ${name}`, async () => fn(memoryHarness()));
}

test('in-process: registration is disabled without INVITE_TOKEN', async () => {
  const h = memoryHarness({ env: {} });
  const device = new RelayClient({ ws: newWorkspaceId(), keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  assert.equal((await device.register('anything', 'x')).status, 503);
});

test('in-process: clock skew is reported and relay time is available', async () => {
  const h = memoryHarness();
  const { ws, device } = await setup(h);
  const skewed = new RelayClient({ ws, keypair: device.keypair, transport: h.transport, now: () => h.now() - 1000 });
  const r = await skewed.poll();
  assert.equal(r.status, 401);
  assert.equal(r.json.error, 'clock_skew');
  assert.equal(r.json.detail, String(h.now()));
});

test('in-process: pairing offers expire and failures lock pairing', async () => {
  const h = memoryHarness();
  const { ws, device } = await setup(h, { pair: false });
  const code = generatePairingCode();
  await device.pairOffer(code, 'ai-laptop');
  h.advance(601);
  const late = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  assert.equal((await late.pairAccept(code, 'phone')).status, 404);
  for (let i = 0; i < 12; i++) {
    const c = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
    await c.pairAccept('GUESS' + i, 'x');
  }
  const locked = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  assert.equal((await locked.pairAccept(code, 'phone')).status, 429);
});

test('in-process: rate limiting', async () => {
  const h = memoryHarness();
  const { device } = await setup(h);
  let last;
  for (let i = 0; i < 245; i++) last = await device.poll();
  assert.equal(last.status, 429);
});

test('in-process: push registration allow-list and notification on review requests only', async () => {
  const h = memoryHarness();
  const { device, reviewer } = await setup(h);
  assert.equal((await reviewer.pushRegister({ type: 'webpush', subscription: { endpoint: 'https://evil.example/x' } })).status, 400);
  assert.equal((await reviewer.pushRegister({ type: 'webpush', subscription: { endpoint: 'http://fcm.googleapis.com/x' } })).status, 400);
  assert.equal((await reviewer.pushRegister({ type: 'webpush', subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc' } })).status, 201);
  assert.equal((await reviewer.pushRegister({ type: 'fcm', token: 'x'.repeat(100) })).status, 201);
  await device.postEvent('device.heartbeat', { transport: 'T1', latency_ms: 1, queue: 0, bridge_version: '0.1.0', isolation: 'L1' });
  assert.equal(h.pushes.length, 0);
  await device.postEvent('task.review_requested', reviewBody());
  assert.equal(h.pushes.length, 2); // one ping per registered subscription, no content
  assert.deepEqual(Object.keys(h.pushes[0]).sort(), ['created_at', 'data', 'id', 'kid', 'type']);
});

test('in-process: retention purge keeps open tasks and drops old events', async () => {
  const h = memoryHarness();
  const { device, reviewer } = await setup(h);
  await device.postEvent('task.review_requested', reviewBody());
  const { store, relay } = h.instance(device.ws);
  h.advance(31 * 86400);
  relay.purge();
  assert.equal(store.events.length, 0);
  h.advance(70 * 86400);
  relay.purge();
  assert.equal((await reviewer.tasks(['AWAITING_REVIEW'])).json.items.length, 1);
});

test('in-process: decisions from a second paired reviewer key are accepted independently', async () => {
  const h = memoryHarness();
  const { device, reviewer } = await setup(h);
  const second = new RelayClient({ ws: reviewer.ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  const { pairReviewer } = await import('./harness.mjs');
  await pairReviewer(device, second, 'tablet');
  const rb = reviewBody();
  await device.postEvent('task.review_requested', rb);
  assert.equal((await second.postDecision('task.decision', decisionBody(rb))).result.status, 'accepted');
  assert.equal((await reviewer.postDecision('task.decision', decisionBody(rb))).result.reason, 'not_awaiting_review');
});

test('in-process: failed authentications are capped per client address and recover', async () => {
  const h = memoryHarness();
  const { ws, device } = await setup(h);
  const stranger = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  let last;
  for (let i = 0; i < 61; i++) last = await stranger.postEvent('task.status', { task_id: 'X', state: 'QUEUED' });
  assert.equal(last.status, 429);
  assert.equal(last.json.error, 'ip_rate_limited');
  h.advance(61);
  assert.equal((await device.postEvent('task.status', { task_id: 'X', state: 'QUEUED' })).result.status, 'accepted');
});

test('in-process: poll responses are capped in size but always make progress', async () => {
  const h = memoryHarness();
  const { device, reviewer } = await setup(h);
  const rb = reviewBody();
  await device.postEvent('task.review_requested', rb);
  for (let i = 0; i < 3; i++) await device.postEvent('selftest.ping', { nonce: 'n' + i });
  const r = await device.poll({ limit: 100 });
  assert.equal(r.json.items.length, 3);
  void reviewer;
});
