// Portable scenarios: run in-process against MemoryStore and over HTTP against wrangler dev (SqliteStore).
// AT1: six main scenarios. AT2: negative cases. AT3: idempotency and delivery semantics.

import assert from 'node:assert/strict';
import { openEnvelope, RelayClient } from '../src/client.js';
import { generateKeyPair, signRequest, generatePairingCode, sasCode } from '../src/protocol.js';
import { decisionBody, keyResolver, pairReviewer, reviewBody, setup } from './harness.mjs';

const ok = (r, status = 200) => {
  assert.equal(r.status, status, r.text);
  return r;
};
const accepted = (r) => {
  assert.equal(r.status, 200, r.text);
  assert.equal(r.result?.status, 'accepted', r.text);
  return r;
};
const rejected = (r, reason) => {
  assert.equal(r.status, 200, r.text);
  assert.equal(r.result?.status, 'rejected', r.text);
  assert.equal(r.result.reason, reason, r.text);
};
const rawRejected = (r, reason) => {
  assert.equal(r.json?.results?.[0]?.status, 'rejected', r.text);
  assert.equal(r.json.results[0].reason, reason, r.text);
};
const states = (r) => r.json.items.map((t) => `${t.task_id}:${t.state}`).sort();

async function deviceInbox(device, reviewer, h, cursor = 0) {
  const r = ok(await device.poll({ cursor }));
  const envs = [];
  for (const it of r.json.items) envs.push(await openEnvelope(it.env, keyResolver(reviewer.keypair, device.keypair), { now: h.now }));
  return { cursor: r.json.cursor, envs, items: r.json.items };
}
async function reviewerInbox(device, reviewer, h, cursor = 0) {
  const r = ok(await reviewer.inbox({ cursor }));
  const envs = [];
  for (const it of r.json.items) {
    const e = await openEnvelope(it.env, keyResolver(device.keypair), { now: h.now });
    if (e.kind !== 'pair.confirm') envs.push(e); // pairing confirmations are part of the setup, not of the scenario
  }
  return { cursor: r.json.cursor, envs };
}

// ---------------- AT1: six scenarios ----------------

export async function at1_sequential_accept(h) {
  const { device, reviewer } = await setup(h);
  accepted(await device.postEvent('task.status', { task_id: 'T-2', state: 'BLOCKED' }));
  const rb = reviewBody({ mode: 'SEQUENTIAL', chain_id: 'C1', position: 1 });
  accepted(await device.postEvent('task.review_requested', rb));
  const seen = await reviewerInbox(device, reviewer, h);
  assert.deepEqual(seen.envs.map((e) => e.kind), ['task.status', 'task.review_requested']);
  assert.deepEqual(states(ok(await reviewer.tasks(['AWAITING_REVIEW']))), ['T-1:AWAITING_REVIEW']);

  accepted(await reviewer.postDecision('task.decision', decisionBody(rb, { deploy: 'stage' })));
  const got = await deviceInbox(device, reviewer, h);
  assert.equal(got.envs.length, 1);
  assert.equal(got.envs[0].body.decision, 'ACCEPT');
  assert.equal(got.envs[0].body.deploy, 'stage');

  accepted(await device.postEvent('task.status', { task_id: 'T-1', run_id: 'run-1', state: 'ACCEPTED' }));
  accepted(await device.postEvent('release.recorded', { task_id: 'T-1', release_id: 'rel-1', version: '0.1.0', notes: 'login form', deploy: 'stage' }));
  accepted(await device.postEvent('task.status', { task_id: 'T-2', state: 'QUEUED' }));
  const acc = ok(await reviewer.tasks(['ACCEPTED']));
  assert.equal(acc.json.items[0].release_id, 'rel-1');
  assert.deepEqual(states(ok(await reviewer.tasks(['QUEUED']))), ['T-2:QUEUED']);
}

export async function at1_sequential_reject(h) {
  const { device, reviewer } = await setup(h);
  accepted(await device.postEvent('task.status', { task_id: 'T-2', state: 'BLOCKED' }));
  const rb = reviewBody({ mode: 'SEQUENTIAL', chain_id: 'C1', position: 1 });
  accepted(await device.postEvent('task.review_requested', rb));
  accepted(await reviewer.postDecision('task.decision', decisionBody(rb, { decision: 'REJECT', comment: 'Wrong approach', chain_action: 'halt' })));
  const got = await deviceInbox(device, reviewer, h);
  assert.equal(got.envs[0].body.decision, 'REJECT');
  assert.equal(got.envs[0].body.chain_action, 'halt');
  accepted(await device.postEvent('task.status', { task_id: 'T-1', run_id: 'run-1', state: 'REJECTED' }));
  accepted(await device.postEvent('task.status', { task_id: 'T-2', state: 'HALTED' }));
  assert.deepEqual(states(ok(await reviewer.tasks(['REJECTED', 'HALTED']))), ['T-1:REJECTED', 'T-2:HALTED']);
  accepted(await reviewer.postDecision('chain.action', { chain_id: 'C1', action: 'skip' }));
  const next = await deviceInbox(device, reviewer, h, got.cursor);
  assert.deepEqual(next.envs.map((e) => [e.kind, e.body.action]), [['chain.action', 'skip']]);
}

export async function at1_sequential_modify(h) {
  const { device, reviewer } = await setup(h);
  const rb = reviewBody({ mode: 'SEQUENTIAL', chain_id: 'C1', position: 1 });
  accepted(await device.postEvent('task.review_requested', rb));
  accepted(await reviewer.postDecision('task.decision', decisionBody(rb, { decision: 'MODIFY', comment: 'Use the design system', context_item: { type: 'text', text: 'Use the existing Button component.' } })));
  const got = await deviceInbox(device, reviewer, h);
  assert.equal(got.envs[0].body.decision, 'MODIFY');
  assert.equal(got.envs[0].body.context_item.text, 'Use the existing Button component.');
  accepted(await device.postEvent('task.status', { task_id: 'T-1', run_id: 'run-1', state: 'RUNNING' }));
  const rb2 = reviewBody({ mode: 'SEQUENTIAL', chain_id: 'C1', position: 1, run_id: 'run-2', attempt: 2, context_hash: 'c'.repeat(64) });
  accepted(await device.postEvent('task.review_requested', rb2));
  assert.deepEqual(states(ok(await reviewer.tasks(['SUPERSEDED', 'AWAITING_REVIEW']))), ['T-1:AWAITING_REVIEW', 'T-1:SUPERSEDED']);
  accepted(await reviewer.postDecision('task.decision', decisionBody(rb2)));
}

export async function at1_parallel_accept_in_completion_order(h) {
  const { device, reviewer } = await setup(h);
  const bodies = ['P-1', 'P-2', 'P-3'].map((id) => reviewBody({ task_id: id, run_id: `run-${id}`, title: `Dividend update ${id}` }));
  for (const b of bodies) accepted(await device.postEvent('task.review_requested', b));
  assert.equal(ok(await reviewer.tasks(['AWAITING_REVIEW'])).json.items.length, 3);
  // Independent decisions in any order; nothing blocks anything else.
  accepted(await reviewer.postDecision('task.decision', decisionBody(bodies[2])));
  accepted(await reviewer.postDecision('task.decision', decisionBody(bodies[0])));
  accepted(await reviewer.postDecision('task.decision', decisionBody(bodies[1], { decision: 'REJECT', comment: 'Source is outdated' })));
  const got = await deviceInbox(device, reviewer, h);
  assert.deepEqual(got.envs.map((e) => [e.body.task_id, e.body.decision]), [['P-3', 'ACCEPT'], ['P-1', 'ACCEPT'], ['P-2', 'REJECT']]);
  for (const [id, st] of [['P-3', 'ACCEPTED'], ['P-1', 'ACCEPTED'], ['P-2', 'REJECTED']]) {
    accepted(await device.postEvent('task.status', { task_id: id, run_id: `run-${id}`, state: st }));
  }
  assert.deepEqual(states(ok(await reviewer.tasks(['ACCEPTED', 'REJECTED']))), ['P-1:ACCEPTED', 'P-2:REJECTED', 'P-3:ACCEPTED']);
}

export async function at1_parallel_reject(h) {
  const { device, reviewer } = await setup(h);
  const rb = reviewBody({ task_id: 'P-1', run_id: 'r1' });
  accepted(await device.postEvent('task.review_requested', rb));
  accepted(await reviewer.postDecision('task.decision', decisionBody(rb, { decision: 'REJECT', comment: 'Not needed' })));
  accepted(await device.postEvent('task.status', { task_id: 'P-1', run_id: 'r1', state: 'REJECTED' }));
  assert.deepEqual(states(ok(await reviewer.tasks(['REJECTED']))), ['P-1:REJECTED']);
}

export async function at1_parallel_modify(h) {
  const { device, reviewer } = await setup(h);
  const other = reviewBody({ task_id: 'P-9', run_id: 'r9' });
  const rb = reviewBody({ task_id: 'P-1', run_id: 'r1' });
  accepted(await device.postEvent('task.review_requested', other));
  accepted(await device.postEvent('task.review_requested', rb));
  accepted(await reviewer.postDecision('task.decision', decisionBody(rb, { decision: 'MODIFY', comment: 'Add source link', context_item: { type: 'text', text: 'Cite the exchange announcement.' } })));
  accepted(await device.postEvent('task.status', { task_id: 'P-1', run_id: 'r1', state: 'RUNNING' }));
  const rb2 = reviewBody({ task_id: 'P-1', run_id: 'r2', attempt: 2, context_hash: 'c'.repeat(64) });
  accepted(await device.postEvent('task.review_requested', rb2));
  // The other parallel task is untouched by the modification.
  assert.deepEqual(states(ok(await reviewer.tasks(['AWAITING_REVIEW']))), ['P-1:AWAITING_REVIEW', 'P-9:AWAITING_REVIEW']);
}

export async function at1_resource_supersede(h) {
  const { device, reviewer } = await setup(h);
  const a = reviewBody({ task_id: 'D-1', run_id: 'ra', resource_key: 'dividend:PKN' });
  const b = reviewBody({ task_id: 'D-2', run_id: 'rb', resource_key: 'dividend:PKN' });
  accepted(await device.postEvent('task.review_requested', a));
  accepted(await device.postEvent('task.review_requested', b));
  assert.deepEqual(states(ok(await reviewer.tasks(['SUPERSEDED', 'AWAITING_REVIEW']))), ['D-1:SUPERSEDED', 'D-2:AWAITING_REVIEW']);
  rejected(await reviewer.postDecision('task.decision', decisionBody(a)), 'not_awaiting_review');
  accepted(await reviewer.postDecision('task.decision', decisionBody(b)));
}

// ---------------- AT2: negative cases ----------------

export async function at2_envelope_validation(h) {
  const { ws, device, reviewer } = await setup(h);
  const rb = reviewBody();
  const signed = await device.envelope('task.review_requested', rb);
  const cases = [
    ['bad_signature', signed.replace('"attempt":1', '"attempt":2')],
    ['not_canonical', signed.replace('{"body"', '{ "body"')],
    ['not_canonical', signed.replace('"v":1', '"v":1,"v":1')],
    ['bad_json', 'not json at all'],
    ['too_large', 'x'.repeat(70000)],
  ];
  for (const [reason, text] of cases) rawRejected(ok(await device.postRaw('/events', text)), reason);

  rejected(await device.postEvent('task.review_requested', { ...rb, extra: 1 }), 'unknown_field');
  const { title: _t, ...noTitle } = rb;
  rejected(await device.postEvent('task.review_requested', noTitle), 'missing_field');
  rejected(await device.postEvent('task.review_requested', { ...rb, mode: 'SEQUENTIAL' }), 'chain_required');
  rejected(await device.postEvent('task.review_requested', { ...rb, chain_id: 'C9', position: 1 }), 'chain_not_allowed');
  // Floats are refused by the signer and, if smuggled in by hand, by the relay.
  await assert.rejects(device.postEvent('task.review_requested', { ...rb, tests: { passed: 1.5, failed: 0, skipped: 0, duration_s: 1 } }), /canon_number/);
  rawRejected(ok(await device.postRaw('/events', signed.replace('"passed":12', '"passed":1.5'))), 'canon_number');

  const stranger = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  rejected(await stranger.postEvent('task.status', { task_id: 'X', state: 'QUEUED' }), 'unknown_key');
  rejected(await reviewer.postEvent('task.review_requested', rb), 'wrong_role');
  rejected(await device.postDecision('task.decision', decisionBody(rb)), 'wrong_role');
  rejected(await device.postDecision('task.review_requested', rb), 'wrong_endpoint');
  rejected(await device.postEvent('task.decision', decisionBody(rb)), 'wrong_endpoint');

  const now = h.now();
  rejected(await device.postEvent('task.status', { task_id: 'X', state: 'QUEUED' }, { iat: now - 1000, ttl: 100 }), 'expired');
  rejected(await device.postEvent('task.status', { task_id: 'X', state: 'QUEUED' }, { iat: now + 1000, ttl: 100 }), 'iat_future');
  rejected(await device.postEvent('device.heartbeat', { transport: 'T1', latency_ms: 5, queue: 0, bridge_version: '0.1.0', isolation: 'L1' }, { ttl: 7200 }), 'lifetime_too_long');

  // Envelope signed for workspace A is refused by workspace B.
  const other = await setup(h);
  const forA = await device.envelope('task.status', { task_id: 'X', state: 'QUEUED' });
  rawRejected(ok(await other.device.postRaw('/events', forA)), 'ws_mismatch');

  const empty = await device.postRaw('/events', '');
  assert.equal(empty.status, 400);
  assert.equal(empty.json.error, 'bad_batch');
  const many = await device.postRaw('/events', Array.from({ length: 21 }, () => forA).join('\n'));
  assert.equal(many.json.error, 'bad_batch');
}

export async function at2_sequence_rules(h) {
  const { device } = await setup(h);
  const first = await device.postEvent('task.status', { task_id: 'X1', state: 'QUEUED' });
  accepted(first);
  const s = device.seq;
  device.seq = s - 1; // same sequence number, different content
  rejected(await device.postEvent('task.status', { task_id: 'X1', state: 'RUNNING' }), 'seq_conflict');
  device.seq = 0; // behind the stored counter
  const stale = await device.postEvent('task.status', { task_id: 'X1', state: 'RUNNING' });
  assert.equal(stale.result.status, 'stale');
  device.seq = ok(await device.seqState()).json.last_seq;
  accepted(await device.postEvent('task.status', { task_id: 'X1', state: 'RUNNING' }));
}

export async function at2_decision_rules(h) {
  const { device, reviewer } = await setup(h);
  const rb = reviewBody();
  accepted(await device.postEvent('task.review_requested', rb));
  const d = (o) => reviewer.postDecision('task.decision', decisionBody(rb, o));
  rejected(await reviewer.postDecision('task.decision', decisionBody(reviewBody({ task_id: 'T-none' }))), 'unknown_task');
  rejected(await d({ run_id: 'nope' }), 'unknown_task');
  rejected(await d({ attempt: 2 }), 'attempt_mismatch');
  rejected(await d({ reviewed: { context_hash: 'd'.repeat(64), artifacts_sha256: ['a'.repeat(64)] } }), 'context_mismatch');
  rejected(await d({ reviewed: { context_hash: rb.context_hash, artifacts_sha256: ['e'.repeat(64)] } }), 'artifacts_mismatch');
  rejected(await d({ decision: 'REJECT' }), 'comment_required');
  rejected(await d({ decision: 'MODIFY', comment: 'x' }), 'context_item_required');
  rejected(await d({ decision: 'REJECT', comment: 'no', deploy: 'prod' }), 'deploy_not_allowed');
  rejected(await d({ decision: 'REJECT', comment: 'no', chain_action: 'halt' }), 'chain_action_not_allowed');
  rejected(await d({ context_item: { type: 'text', text: 'x' } }), 'context_item_not_allowed');
  // Device cannot claim reviewer outcomes that were never signed.
  rejected(await device.postEvent('task.status', { task_id: 'T-1', run_id: 'run-1', state: 'ACCEPTED' }), 'no_matching_decision');
  rejected(await device.postEvent('task.status', { task_id: 'T-1', run_id: 'run-1', state: 'AWAITING_REVIEW' }), 'state_not_allowed');
  rejected(await device.postEvent('task.status', { task_id: 'T-1', run_id: 'run-1', state: 'DEPLOYED' }), 'not_accepted');
  rejected(await device.postEvent('release.recorded', { task_id: 'T-1', release_id: 'r', version: '1', notes: '', deploy: 'none' }), 'not_accepted');
  // Failed tests require an explicit comment on ACCEPT.
  const failing = reviewBody({ task_id: 'T-F', run_id: 'run-f', tests: { passed: 1, failed: 2, skipped: 0, duration_s: 3 } });
  accepted(await device.postEvent('task.review_requested', failing));
  rejected(await reviewer.postDecision('task.decision', decisionBody(failing)), 'comment_required');
  accepted(await reviewer.postDecision('task.decision', decisionBody(failing, { comment: 'Known flaky test' })));
  // First valid decision wins.
  accepted(await d({}));
  rejected(await d({ comment: 'again' }), 'not_awaiting_review');
}

export async function at2_http_auth(h) {
  const { ws, device, reviewer } = await setup(h);
  const base = `/v1/${ws}/poll?cursor=0&wait=0&limit=50`;
  const raw = await h.transport('GET', base, {}, '');
  assert.equal(raw.status, 401);
  assert.equal(JSON.parse(raw.text).error, 'auth_missing');
  assert.equal((await reviewer.poll()).json.error, 'unknown_key'); // reviewer key on a device endpoint
  assert.equal((await device.inbox()).json.error, 'unknown_key'); // device key on a reviewer endpoint
  const forged = await signRequest(reviewer.keypair.privateKey, device.keypair.kid, 'GET', base, '', h.now());
  const r = await h.transport('GET', base, forged, '');
  assert.equal(JSON.parse(r.text).error, 'bad_signature');
  const stale = await signRequest(device.keypair.privateKey, device.keypair.kid, 'GET', base, '', h.now() - 1000);
  assert.equal(JSON.parse((await h.transport('GET', base, stale, '')).text).error, 'clock_skew');
  // A valid signature for another path must not be reusable.
  const other = await signRequest(device.keypair.privateKey, device.keypair.kid, 'GET', `/v1/${ws}/poll?cursor=5&wait=0&limit=50`, '', h.now());
  assert.equal(JSON.parse((await h.transport('GET', base, other, '')).text).error, 'bad_signature');
}

export async function at2_registration_and_pairing(h) {
  const ws = await h.newWs();
  const device = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  assert.equal((await device.register('wrong-invite', 'x')).status, 403);
  ok(await device.register(h.invite, 'ai-laptop'), 201);
  const again = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  assert.equal((await again.register(h.invite, 'x')).status, 409);

  const code = generatePairingCode();
  accepted(await device.pairOffer(code, 'ai-laptop'));
  const r1 = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  const r2 = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  assert.equal((await r1.pairAccept('WRONGCODE', 'phone')).status, 404);
  ok(await r1.pairAccept(code, 'phone'));
  assert.equal((await r2.pairAccept(code, 'tablet')).status, 409); // offer already taken
  assert.equal((await r1.inbox()).status, 401); // pending key has no access to data
  // Key substitution by a malicious relay changes the SAS, so the human notices.
  assert.notEqual(await sasCode(device.keypair.kid, r1.keypair.kid, code), await sasCode(device.keypair.kid, r2.keypair.kid, code));
  const pend = ok(await device.pairPending());
  accepted(await device.pairConfirm(pend.json.items[0].kid, 'reject'));
  assert.equal(ok(await r1.pairStatus()).json.status, 'rejected');
  assert.equal((await r1.inbox()).status, 401);
}

export async function at2_revocation(h) {
  const { device, reviewer } = await setup(h);
  const second = new RelayClient({ ws: reviewer.ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  await pairReviewer(device, second, 'tablet');
  assert.equal((await second.inbox()).status, 200);
  accepted(await reviewer.postDecision('key.revoke', { kid: second.keypair.kid }));
  assert.equal((await second.inbox()).status, 401);
  rejected(await second.postDecision('selftest.reviewer_ping', { nonce: 'n' }), 'unknown_key');
  const got = await deviceInbox(device, reviewer, h);
  assert.deepEqual(got.envs.map((e) => [e.kind, e.body.kid]), [['key.revoke', second.keypair.kid]]);
}

// ---------------- AT3: idempotency and delivery ----------------

export async function at3_idempotency(h) {
  const { device, reviewer } = await setup(h);
  const rb = reviewBody();
  const first = await device.postEvent('task.review_requested', rb);
  accepted(first);
  const again = ok(await device.postRaw('/events', first.text));
  assert.equal(again.json.results[0].status, 'duplicate');
  assert.equal((await reviewerInbox(device, reviewer, h)).envs.length, 1);

  const dec = await reviewer.postDecision('task.decision', decisionBody(rb));
  accepted(dec);
  assert.equal(ok(await reviewer.postRaw('/decisions', dec.text)).json.results[0].status, 'duplicate');
  const got = await deviceInbox(device, reviewer, h);
  assert.equal(got.envs.length, 1); // delivered exactly once

  // At-least-once: the same items come back until the cursor advances.
  assert.equal((await deviceInbox(device, reviewer, h, 0)).envs.length, 1);
  assert.equal((await deviceInbox(device, reviewer, h, got.cursor)).envs.length, 0);

  // NDJSON batch, then retry of the whole batch.
  const lines = [
    await device.envelope('device.heartbeat', { transport: 'T1', latency_ms: 12, queue: 0, bridge_version: '0.1.0', isolation: 'L1' }),
    await device.envelope('task.status', { task_id: 'B-1', state: 'QUEUED' }),
    await device.envelope('task.status', { task_id: 'B-2', state: 'QUEUED' }),
  ];
  const batch = lines.join('\n');
  assert.deepEqual(ok(await device.postRaw('/events', batch)).json.results.map((x) => x.status), ['accepted', 'accepted', 'accepted']);
  assert.deepEqual(ok(await device.postRaw('/events', batch)).json.results.map((x) => x.status), ['stale', 'duplicate', 'duplicate']);
}

export async function at3_selftest_and_devices(h) {
  const { device, reviewer } = await setup(h);
  accepted(await device.postEvent('device.heartbeat', { transport: 'T3', latency_ms: 80, queue: 2, bridge_version: '0.1.0', isolation: 'L1' }));
  accepted(await device.postEvent('selftest.result', { status: 'degraded', transport: 'T3', p95_ms: 900, findings: ['ws_blocked'], tested_at: h.now() }));
  const ping = await device.postEvent('selftest.ping', { nonce: 'n-1' });
  accepted(ping);
  const echo = ok(await device.poll());
  assert.equal(echo.json.items.length, 1);
  assert.equal(echo.json.items[0].echo, true);
  const env = await openEnvelope(echo.json.items[0].env, keyResolver(device.keypair), { now: h.now });
  assert.equal(env.body.nonce, 'n-1');
  const dev = ok(await reviewer.devices()).json;
  assert.equal(dev.devices[0].heartbeat.transport, 'T3');
  assert.equal(dev.devices[0].selftest.status, 'degraded');
  assert.equal(dev.reviewers[0].status, 'active');
}

export async function at3_long_poll_wakes(h) {
  const { device, reviewer } = await setup(h);
  const rb = reviewBody();
  accepted(await device.postEvent('task.review_requested', rb));
  const t0 = Date.now();
  const waiting = device.poll({ wait: 10 });
  await new Promise((r) => setTimeout(r, 200));
  accepted(await reviewer.postDecision('task.decision', decisionBody(rb)));
  const r = ok(await waiting);
  assert.equal(r.json.items.length, 1);
  assert.ok(Date.now() - t0 < 3000, 'long-poll returned promptly after the decision');
}

export async function at3_long_poll_times_out(h) {
  const { device } = await setup(h);
  const t0 = Date.now();
  const r = ok(await device.poll({ wait: 1 }));
  assert.equal(r.json.items.length, 0);
  assert.ok(Date.now() - t0 >= 900);
}

export async function at3_placeholder_is_replaced(h) {
  const { device, reviewer } = await setup(h);
  accepted(await device.postEvent('task.status', { task_id: 'T-1', state: 'QUEUED' }));
  assert.deepEqual(states(ok(await reviewer.tasks(['QUEUED']))), ['T-1:QUEUED']);
  accepted(await device.postEvent('task.review_requested', reviewBody()));
  assert.deepEqual(states(ok(await reviewer.tasks([]))), ['T-1:AWAITING_REVIEW']); // no stale placeholder row
}

// ---------------- delegated read-only key (used by the Android app) ----------------

export async function at2_delegated_read_key(h) {
  const { ws, device, reviewer } = await setup(h);
  const reader = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  assert.equal((await reader.inbox()).status, 401); // unknown until the decision key delegates it
  const del = { jwk: reader.keypair.jwk, label: 'phone read key', scope: 'read' };

  // only a full reviewer key may delegate; the device and the new key itself cannot
  rejected(await device.postDecision('key.delegate', del), 'wrong_role');
  rejected(await reader.postDecision('key.delegate', del), 'unknown_key');
  accepted(await reviewer.postDecision('key.delegate', del));
  accepted(await reviewer.postDecision('key.delegate', del)); // idempotent for the same key and delegator, a new envelope is a different seq

  // the read key can read ...
  assert.equal((await reader.inbox()).status, 200);
  assert.equal((await reader.tasks(['AWAITING_REVIEW'])).status, 200);
  const devs = ok(await reader.devices()).json;
  assert.deepEqual(devs.reviewers.map((k) => k.scope).sort(), ['full', 'read']);
  // ... but never sign anything the bridge or the relay would act on
  rejected(await reader.postDecision('selftest.reviewer_ping', { nonce: 'n' }), 'read_only_key');
  rejected(await reader.postDecision('key.delegate', { ...del, label: 'again' }), 'read_only_key');
  rejected(await reader.postDecision('key.revoke', { kid: reviewer.keypair.kid }), 'read_only_key');

  // the bridge never sees the delegation
  const got = ok(await device.poll({ cursor: 0 })).json.items;
  assert.equal(got.filter((i) => i.kind === 'key.delegate').length, 0);
  assert.equal(got.filter((i) => (i.env ?? '').includes('key.delegate')).length, 0);
}

export async function at2_delegation_limits_and_cascade(h) {
  const { ws, device, reviewer } = await setup(h);
  const mk = async () => new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  const readers = [];
  for (let i = 0; i < 5; i++) {
    readers.push(await mk());
    accepted(await reviewer.postDecision('key.delegate', { jwk: readers[i].keypair.jwk, label: `r${i}`, scope: 'read' }));
  }
  const sixth = await mk();
  rejected(await reviewer.postDecision('key.delegate', { jwk: sixth.keypair.jwk, label: 'r5', scope: 'read' }), 'too_many_delegated_keys');
  // the same key cannot be delegated by somebody else: a second full reviewer key
  const second = await mk();
  await pairReviewer(device, second, 'tablet');
  rejected(await second.postDecision('key.delegate', { jwk: readers[0].keypair.jwk, label: 'steal', scope: 'read' }), 'key_exists');
  // a field outside the schema is refused before anything is stored
  rawRejected(await reviewer.postDecision('key.delegate', { jwk: sixth.keypair.jwk, label: 'x', scope: 'write' }), 'bad_field');
  // revoking the delegating key revokes everything it delegated
  accepted(await second.postDecision('key.revoke', { kid: reviewer.keypair.kid }));
  for (const r of readers) assert.equal((await r.inbox()).status, 401);
  assert.equal((await reviewer.inbox()).status, 401);
  assert.equal((await second.inbox()).status, 200);
}

export async function at2_device_key_reaches_the_reviewer(h) {
  const { thumbprint } = await import('../src/protocol.js');
  const ws = await h.newWs();
  const device = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  assert.equal((await device.register(h.invite, 'ai-laptop')).status, 201);
  const reviewer = new RelayClient({ ws, keypair: await generateKeyPair(), transport: h.transport, now: h.now });
  const code = generatePairingCode();
  accepted(await device.pairOffer(code, 'ai-laptop'));
  const acc = ok(await reviewer.pairAccept(code, 'phone')).json;
  // the reviewer can check that the key matches the key id that goes into the SAS
  assert.equal(acc.device_kid, device.keypair.kid);
  assert.equal(await thumbprint(acc.device_jwk), acc.device_kid);
  const pend = ok(await device.pairPending()).json.items[0];
  accepted(await device.pairConfirm(pend.kid, 'confirm'));
  const devs = ok(await reviewer.devices()).json.devices;
  assert.equal(await thumbprint(devs[0].jwk), device.keypair.kid);
  assert.equal(devs[0].jwk.d, undefined); // public key only
}

export const portable = {
  at1_sequential_accept, at1_sequential_reject, at1_sequential_modify,
  at1_parallel_accept_in_completion_order, at1_parallel_reject, at1_parallel_modify, at1_resource_supersede,
  at2_envelope_validation, at2_sequence_rules, at2_decision_rules, at2_http_auth,
  at2_registration_and_pairing, at2_revocation, at2_delegated_read_key, at2_delegation_limits_and_cascade, at2_device_key_reaches_the_reviewer,
  at3_idempotency, at3_placeholder_is_replaced, at3_selftest_and_devices, at3_long_poll_wakes, at3_long_poll_times_out,
};
