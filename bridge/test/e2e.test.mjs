import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ledger } from '../src/ledger.js';
import { RelayClient } from '../src/client.js';
import { generateKeyPair, sha256Hex } from '../src/protocol.js';
import { decide, drained, eventually, makeEnv, review, runScript, seqReview, startPump } from './helpers.mjs';

async function withEnv(opts, fn) {
  const env = await makeEnv(opts);
  const stop = startPump(env.bridge);
  try {
    await fn(env);
  } finally {
    await stop();
  }
}
const chainOf = (...ids) => JSON.stringify({ chain_id: 'C1', tasks: ids.map((id) => ({ task_id: id, title: `Task ${id}` })) });
const states = async (env, list) => (await env.reviewer.tasks(list)).json.items.map((t) => `${t.task_id}:${t.state}`).sort();

test('sequential chain: accept releases the next task and records a release', () =>
  withEnv({}, async (env) => {
    const dir = env.contractDir;
    assert.equal((await runScript(dir, 'chain.mjs', ['-'], chainOf('T-1', 'T-2'))).code, 0);
    let r = await runScript(dir, 'next.mjs', ['--chain', 'C1']);
    assert.deepEqual([r.code, r.out.task_id, r.out.next_attempt], [0, 'T-1', 1]);

    const rb1 = seqReview('T-1', 1);
    assert.equal((await runScript(dir, 'report.mjs', ['-'], JSON.stringify(rb1))).code, 0);
    r = await runScript(dir, 'report.mjs', ['-'], JSON.stringify(seqReview('T-2', 2)));
    assert.equal(r.code, 2);
    assert.equal(r.err.detail.error, 'task_not_ready'); // the gate holds the second task back
    assert.equal((await runScript(dir, 'next.mjs', ['--chain', 'C1'])).code, 6);

    await eventually(async () => (await env.reviewer.inbox()).json.items.length >= 3);
    assert.equal((await env.reviewer.postDecision('task.decision', decide(rb1, { deploy: 'stage' }))).result.status, 'accepted');
    r = await runScript(dir, 'await.mjs', ['--task', 'T-1', '--run', rb1.run_id, '--timeout', '10']);
    assert.deepEqual([r.code, r.out.decision, r.out.deploy], [0, 'ACCEPT', 'stage']);
    r = await runScript(dir, 'next.mjs', ['--chain', 'C1']);
    assert.deepEqual([r.code, r.out.task_id], [0, 'T-2']);

    await drained(env.bridge);
    assert.deepEqual(await states(env, ['ACCEPTED', 'QUEUED']), ['T-1:ACCEPTED', 'T-2:QUEUED']);
    assert.equal(env.bridge.ledger.state.releases.length, 1);
    assert.match(env.bridge.ledger.state.releases[0].version, /^\d{4}\.\d{2}\.\d{2}-1$/);
    assert.deepEqual(env.bridge.ledger.state.accepted.map((a) => a.task_id), ['T-1']);
  }));

test('sequential chain: reject halts it until the reviewer decides to skip', () =>
  withEnv({}, async (env) => {
    const dir = env.contractDir;
    await runScript(dir, 'chain.mjs', ['-'], chainOf('T-1', 'T-2', 'T-3'));
    const rb1 = seqReview('T-1', 1);
    await runScript(dir, 'report.mjs', ['-'], JSON.stringify(rb1));
    await env.reviewer.postDecision('task.decision', decide(rb1, { decision: 'REJECT', comment: 'Wrong approach', chain_action: 'halt' }));
    let r = await runScript(dir, 'await.mjs', ['--task', 'T-1', '--run', rb1.run_id, '--timeout', '10']);
    assert.deepEqual([r.code, r.out.decision, r.out.chain_action], [0, 'REJECT', 'halt']);
    r = await runScript(dir, 'next.mjs', ['--chain', 'C1']);
    assert.deepEqual([r.code, r.out.status], [7, 'HALTED']);
    await drained(env.bridge);
    assert.deepEqual(await states(env, ['REJECTED', 'HALTED']), ['T-1:REJECTED', 'T-2:HALTED', 'T-3:HALTED']);

    await env.reviewer.postDecision('chain.action', { chain_id: 'C1', action: 'skip' });
    r = await eventually(async () => {
      const x = await runScript(dir, 'next.mjs', ['--chain', 'C1']);
      return x.code === 0 ? x : null;
    });
    assert.equal(r.out.task_id, 'T-2');
    assert.equal(env.bridge.ledger.state.tasks['T-3'].state, 'BLOCKED');
    assert.equal(env.bridge.ledger.state.tasks['T-1'].skipped, true);
  }));

test('sequential chain: abort ends the chain', () =>
  withEnv({}, async (env) => {
    const dir = env.contractDir;
    await runScript(dir, 'chain.mjs', ['-'], chainOf('T-1', 'T-2'));
    const rb1 = seqReview('T-1', 1);
    await runScript(dir, 'report.mjs', ['-'], JSON.stringify(rb1));
    await env.reviewer.postDecision('task.decision', decide(rb1, { decision: 'REJECT', comment: 'Stop this', chain_action: 'abort' }));
    await runScript(dir, 'await.mjs', ['--task', 'T-1', '--run', rb1.run_id, '--timeout', '10']);
    const r = await runScript(dir, 'next.mjs', ['--chain', 'C1']);
    assert.deepEqual([r.code, r.out.status], [7, 'ABORTED']);
    assert.equal(env.bridge.ledger.state.tasks['T-2'].state, 'SUPERSEDED');
  }));

test('modify returns reviewer context and requires a new attempt', () =>
  withEnv({}, async (env) => {
    const dir = env.contractDir;
    await runScript(dir, 'chain.mjs', ['-'], chainOf('T-1', 'T-2'));
    const rb1 = seqReview('T-1', 1);
    await runScript(dir, 'report.mjs', ['-'], JSON.stringify(rb1));
    await env.reviewer.postDecision('task.decision', decide(rb1, { decision: 'MODIFY', comment: 'Use the design system', context_item: { type: 'text', text: 'Use the existing Button component.' } }));
    let r = await runScript(dir, 'await.mjs', ['--task', 'T-1', '--run', rb1.run_id, '--timeout', '10']);
    assert.equal(r.out.context_item.text, 'Use the existing Button component.');
    r = await runScript(dir, 'next.mjs', ['--chain', 'C1']);
    assert.deepEqual([r.code, r.out.task_id, r.out.next_attempt, r.out.context[0].text], [0, 'T-1', 2, 'Use the existing Button component.']);
    // same attempt number again is refused, the new attempt is accepted
    r = await runScript(dir, 'report.mjs', ['-'], JSON.stringify(seqReview('T-1', 1, { run_id: 'again' })));
    assert.equal(r.err.detail.error, 'attempt_out_of_order');
    const rb2 = seqReview('T-1', 1, { run_id: 'run-T-1-2', attempt: 2, context_hash: 'c'.repeat(64) });
    assert.equal((await runScript(dir, 'report.mjs', ['-'], JSON.stringify(rb2))).code, 0);
    await env.reviewer.postDecision('task.decision', decide(rb2));
    r = await runScript(dir, 'await.mjs', ['--task', 'T-1', '--run', rb2.run_id, '--timeout', '10']);
    assert.equal(r.out.decision, 'ACCEPT');
  }));

test('modify stops at the attempt limit and halts the chain', () =>
  withEnv({ bridgeOpts: {} }, async (env) => {
    env.bridge.cfg.max_attempts = 2;
    const dir = env.contractDir;
    await runScript(dir, 'chain.mjs', ['-'], chainOf('T-1', 'T-2'));
    for (const n of [1, 2]) {
      const rb = seqReview('T-1', 1, { run_id: `r${n}`, attempt: n });
      await runScript(dir, 'report.mjs', ['-'], JSON.stringify(rb));
      await env.reviewer.postDecision('task.decision', decide(rb, { decision: 'MODIFY', comment: 'again', context_item: { type: 'text', text: `round ${n}` } }));
      await runScript(dir, 'await.mjs', ['--task', 'T-1', '--run', rb.run_id, '--timeout', '10']);
    }
    assert.equal(env.bridge.ledger.state.tasks['T-1'].state, 'ERROR');
    assert.equal((await runScript(dir, 'next.mjs', ['--chain', 'C1'])).code, 7);
  }));

test('parallel tasks are independent and decided in any order', () =>
  withEnv({}, async (env) => {
    const dir = env.contractDir;
    const rbs = ['P-1', 'P-2', 'P-3'].map((id) => review({ task_id: id, run_id: `run-${id}` }));
    for (const rb of rbs) assert.equal((await runScript(dir, 'report.mjs', ['-'], JSON.stringify(rb))).code, 0);
    await env.reviewer.postDecision('task.decision', decide(rbs[2]));
    await env.reviewer.postDecision('task.decision', decide(rbs[0]));
    await env.reviewer.postDecision('task.decision', decide(rbs[1], { decision: 'REJECT', comment: 'Source outdated' }));
    const got = [];
    for (const rb of rbs) got.push((await runScript(dir, 'await.mjs', ['--task', rb.task_id, '--run', rb.run_id, '--timeout', '10'])).out.decision);
    assert.deepEqual(got, ['ACCEPT', 'REJECT', 'ACCEPT']);
    assert.deepEqual(env.bridge.ledger.state.accepted.map((a) => a.task_id).sort(), ['P-1', 'P-3']);
    assert.deepEqual(env.bridge.ledger.state.rejected.map((a) => a.task_id), ['P-2']);
    // a parallel task cannot claim a chain
    const r = await runScript(dir, 'report.mjs', ['-'], JSON.stringify(seqReview('P-9', 1)));
    assert.equal(r.err.detail.error, 'unknown_chain');
  }));

test('agent cannot forge decisions: tampered, foreign and mismatched files fail verification', () =>
  withEnv({}, async (env) => {
    const dir = env.contractDir;
    const rb = review({ task_id: 'T-1', run_id: 'run-1' });
    const other = review({ task_id: 'T-2', run_id: 'run-2' });
    await runScript(dir, 'report.mjs', ['-'], JSON.stringify(rb));
    await runScript(dir, 'report.mjs', ['-'], JSON.stringify(other));
    await env.reviewer.postDecision('task.decision', decide(other, { decision: 'REJECT', comment: 'no' }));
    await runScript(dir, 'await.mjs', ['--task', 'T-2', '--run', 'run-2', '--timeout', '10']);
    const legit = readFileSync(join(dir, 'inbox', 'T-2.run-2.json'), 'utf8');

    // the agent tries to place its own decision
    const stranger = new RelayClient({ ws: env.cfg.ws, keypair: await generateKeyPair(), transport: env.transport });
    const fake = await stranger.envelope('task.decision', decide(rb));
    const target = join(dir, 'inbox', 'T-1.run-1.json');
    writeFileSync(target, fake);
    let r = await runScript(dir, 'await.mjs', ['--task', 'T-1', '--run', 'run-1', '--timeout', '2']);
    assert.deepEqual([r.code, r.err.error], [4, 'untrusted_key']);

    writeFileSync(target, legit); // a genuine decision, but for another task
    r = await runScript(dir, 'await.mjs', ['--task', 'T-1', '--run', 'run-1', '--timeout', '2']);
    assert.deepEqual([r.code, r.err.error], [4, 'decision_does_not_match_request']);

    writeFileSync(target, legit.replace('"decision":"REJECT"', '"decision":"ACCEPT"'));
    r = await runScript(dir, 'verify.mjs', [target]);
    assert.deepEqual([r.code, r.err.error], [4, 'bad_signature']);

    writeFileSync(target, 'not json');
    r = await runScript(dir, 'verify.mjs', [target]);
    assert.equal(r.code, 4);
    assert.equal(env.bridge.ledger.state.tasks['T-1'].state, 'AWAITING_REVIEW'); // the ledger never moved
  }));

test('malicious relay: forged, mis-bound and replayed decisions are rejected by the bridge', () =>
  withEnv({}, async (env) => {
    const dir = env.contractDir;
    const rb = review({ task_id: 'T-1', run_id: 'run-1' });
    await runScript(dir, 'report.mjs', ['-'], JSON.stringify(rb));
    await drained(env.bridge);
    const inject = async (client, kind, body) => {
      const text = await client.envelope(kind, body);
      env.sim.store.appendEvent({ dir: 'down', kid: client.keypair.kid, seq: client.seq, kind, env: text, hash: await sha256Hex(text), ts: Math.floor(Date.now() / 1000), target_kid: env.deviceKey.kid, echo: false });
      return text;
    };
    const audits = () => readFileSync(join(env.stateDir, 'ledger', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'audit' && e.data.kind === 'decision.rejected').map((e) => e.data.reason);

    const stranger = new RelayClient({ ws: env.cfg.ws, keypair: await generateKeyPair(), transport: env.transport });
    await inject(stranger, 'task.decision', decide(rb));
    await inject(env.reviewer, 'task.decision', decide(rb, { reviewed: { context_hash: 'd'.repeat(64), artifacts_sha256: ['a'.repeat(64)] } }));
    await eventually(() => audits().length >= 2);
    assert.deepEqual(audits(), ['untrusted_key', 'review_binding_mismatch']);
    assert.equal(env.bridge.ledger.state.tasks['T-1'].state, 'AWAITING_REVIEW');

    // a genuine decision is applied once, even when the relay delivers it again
    const text = await inject(env.reviewer, 'task.decision', decide(rb));
    await runScript(dir, 'await.mjs', ['--task', 'T-1', '--run', 'run-1', '--timeout', '10']);
    env.sim.store.appendEvent({ dir: 'down', kid: env.reviewer.keypair.kid, seq: env.reviewer.seq, kind: 'task.decision', env: text, hash: 'x', ts: 1, target_kid: env.deviceKey.kid, echo: false });
    await eventually(() => env.bridge.cursor() >= 5);
    assert.equal(env.bridge.ledger.state.accepted.length, 1);
    assert.equal(env.bridge.ledger.state.releases.length, 1);
  }));

test('offline: requests queue in order and heartbeats coalesce; delivery resumes without gaps', () =>
  withEnv({}, async (env) => {
    const dir = env.contractDir;
    env.sim.control.down = true;
    for (const id of ['P-1', 'P-2', 'P-3']) assert.equal((await runScript(dir, 'report.mjs', ['-'], JSON.stringify(review({ task_id: id, run_id: `run-${id}` })))).code, 0);
    for (let i = 0; i < 5; i++) await env.bridge.heartbeat();
    assert.equal(env.bridge.sendq.items.filter((i) => i.key === 'heartbeat').length, 1);
    assert.equal(env.bridge.sendq.length, 4);
    env.sim.control.down = false;
    await drained(env.bridge);
    const seen = (await env.reviewer.tasks(['AWAITING_REVIEW'])).json.items.map((t) => t.task_id).sort();
    assert.deepEqual(seen, ['P-1', 'P-2', 'P-3']);
    assert.ok(env.sim.store.listDevices().length === 1);
  }));

test('restart: sequence numbers continue, the ledger is replayed and the queue survives', async () => {
  const env = await makeEnv();
  const dir = env.contractDir;
  const stop = startPump(env.bridge);
  await runScript(dir, 'report.mjs', ['-'], JSON.stringify(review({ task_id: 'P-1', run_id: 'r1' })));
  await drained(env.bridge);
  await stop();
  const seqBefore = env.bridge.link.client.seq;
  env.sim.control.down = true;
  const { openBridge } = await import('../src/setup.js');
  const again = await openBridge({ configPath: env.configPath, transport: env.transport, log: () => {} });
  await again.bridge.init();
  assert.equal(again.bridge.ledger.state.tasks['P-1'].state, 'AWAITING_REVIEW');
  assert.ok(again.bridge.link.client.seq >= seqBefore);
  await again.bridge.makeEnvelope('task.status', { task_id: 'P-1', state: 'RUNNING' });
  assert.equal(again.bridge.sendq.length, 1);
  env.sim.control.down = false;
  await again.bridge.flush();
  assert.equal(again.bridge.sendq.length, 0);
});

test('ledger is tamper evident: edits, truncation and a rewritten last entry are detected', async () => {
  const env = await makeEnv();
  await env.bridge.ledger.append('chain.defined', { chain_id: 'C9', tasks: [{ task_id: 'X', title: 'x' }] });
  await env.bridge.ledger.append('audit', { kind: 'note' });
  const dir = join(env.stateDir, 'ledger');
  const file = join(dir, 'events.jsonl');
  const original = readFileSync(file, 'utf8');
  const load = () => new Ledger({ dir }).load();

  await load(); // untouched history loads
  writeFileSync(file, original.replace('"title":"x"', '"title":"y"')); // edit in the middle
  await assert.rejects(load(), /ledger_tampered/);
  writeFileSync(file, original.replace('"kind":"note"', '"kind":"nope"')); // edit of the last entry
  await assert.rejects(load(), /head anchor/);
  writeFileSync(file, original.split('\n').slice(0, 1).join('\n') + '\n'); // truncation
  await assert.rejects(load(), /head anchor|ledger_tampered/);
  writeFileSync(file, original);
  await load();
});

test('revoking a reviewer key stops its decisions from being accepted', () =>
  withEnv({}, async (env) => {
    const dir = env.contractDir;
    const rb = review({ task_id: 'T-1', run_id: 'run-1' });
    await runScript(dir, 'report.mjs', ['-'], JSON.stringify(rb));
    await drained(env.bridge);
    const text = await env.reviewer.envelope('key.revoke', { kid: env.reviewer.keypair.kid });
    env.sim.store.appendEvent({ dir: 'down', kid: env.reviewer.keypair.kid, seq: env.reviewer.seq, kind: 'key.revoke', env: text, hash: 'h', ts: Math.floor(Date.now() / 1000), target_kid: null, echo: false });
    await eventually(() => env.bridge.trust.active(env.reviewer.keypair.kid) === null);
    const t = await env.reviewer.envelope('task.decision', decide(rb));
    env.sim.store.appendEvent({ dir: 'down', kid: env.reviewer.keypair.kid, seq: env.reviewer.seq, kind: 'task.decision', env: t, hash: 'h2', ts: Math.floor(Date.now() / 1000), target_kid: env.deviceKey.kid, echo: false });
    await eventually(() => env.bridge.cursor() >= 2);
    assert.equal(env.bridge.ledger.state.tasks['T-1'].state, 'AWAITING_REVIEW');
    const shared = JSON.parse(readFileSync(join(dir, 'trust', 'reviewer.pub.json'), 'utf8'));
    assert.equal(shared.keys[0].revoked, true);
  }));

test('status reflects heartbeat freshness', () =>
  withEnv({}, async (env) => {
    const dir = env.contractDir;
    assert.equal((await runScript(dir, 'status.mjs')).code, 20); // no heartbeat yet
    await env.bridge.heartbeat();
    const r = await runScript(dir, 'status.mjs');
    assert.deepEqual([r.out.ok, r.out.isolation], [true, 'L0']);
    assert.equal(r.code, 10); // longpoll mode counts as degraded compared with a WebSocket session
  }));

test('isolation L1: the shared directories get their modes at start, outbox keeps the setgid bit', async () => {
  const env = await makeEnv({ isolation: 'L1', pair: false });
  const mode = (p) => statSync(p).mode & 0o7777;
  assert.equal(mode(join(env.contractDir, 'outbox')), 0o2770); // a plain chmod to 0770 would silently drop setgid
  assert.equal(mode(join(env.contractDir, 'outbox', 'done')), 0o2770);
  assert.equal(mode(join(env.contractDir, 'inbox')), 0o750);
  assert.equal(mode(join(env.contractDir, 'state')), 0o750);
  assert.equal(mode(join(env.contractDir, 'trust')), 0o750);
});
