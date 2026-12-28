// Same scenarios against a real local runtime: `npm run dev` (wrangler dev, Durable Object + SQLite)
// then RELAY_URL=http://127.0.0.1:8799 node --test test/relay.http.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { httpHarness, INVITE, setup, reviewBody, decisionBody, keyResolver } from './harness.mjs';
import { portable } from './scenarios.mjs';
import { openEnvelope } from '../src/client.js';
import { signWsHello, generateKeyPair, newWorkspaceId } from '../src/protocol.js';

const base = process.env.RELAY_URL;
const invite = process.env.RELAY_INVITE ?? INVITE;

if (!base) {
  test('http tests skipped (set RELAY_URL)', { skip: true }, () => {});
} else {
  for (const [name, fn] of Object.entries(portable)) test(`http: ${name}`, () => fn(httpHarness(base, invite)));

  test('http: health and time endpoints', async () => {
    const h = await (await fetch(base + '/v1/health')).json();
    assert.equal(h.ok, true);
    assert.deepEqual(h.caps, ['ws', 'longpoll', 'shortpoll']);
    const t = await (await fetch(base + '/v1/time')).json();
    assert.ok(Math.abs(t.server_time - Math.floor(Date.now() / 1000)) < 5);
    assert.equal((await fetch(base + '/v1/not-a-workspace/poll')).status, 404);
  });

  test('http: only relay-issued workspace ids are routed', async () => {
    assert.equal((await fetch(base + '/v1/new', { method: 'POST' })).status, 403);
    assert.equal((await fetch(base + '/v1/new', { method: 'POST', headers: { 'x-sl-invite': 'wrong' } })).status, 403);
    const random = newWorkspaceId();
    assert.equal((await fetch(`${base}/v1/${random}/poll`)).status, 404);
    const reg = await fetch(`${base}/v1/${random}/register`, { method: 'POST', headers: { 'x-sl-invite': invite }, body: '{}' });
    assert.equal(reg.status, 404);
  });

  async function openWs(ws, keypair, cursor = 0, { badSig = false } = {}) {
    const sock = new WebSocket(base.replace(/^http/, 'ws') + `/v1/${ws}/ws`);
    const queue = [];
    let wake;
    let closed = null;
    sock.onmessage = (e) => { queue.push(JSON.parse(e.data)); wake?.(); };
    sock.onclose = (e) => { closed = e.code; wake?.(); };
    await new Promise((res, rej) => { sock.onopen = res; sock.onerror = () => rej(new Error('ws error')); });
    const next = async (ms = 4000) => {
      const end = Date.now() + ms;
      while (!queue.length && closed === null && Date.now() < end) await new Promise((r) => { wake = r; setTimeout(r, 100); });
      if (queue.length) return queue.shift();
      return closed !== null ? { closed } : null;
    };
    const ch = await next();
    assert.equal(ch.t, 'challenge');
    const ts = Math.floor(Date.now() / 1000);
    const signer = badSig ? (await generateKeyPair()).privateKey : keypair.privateKey;
    sock.send(JSON.stringify({ t: 'hello', kid: keypair.kid, ts, sig: await signWsHello(signer, ch.c, ts), cursor }));
    return { sock, next };
  }

  test('http: websocket push to reviewer and device, backlog, keep-alive, bad hello', async () => {
    const h = httpHarness(base, invite);
    const { ws, device, reviewer } = await setup(h);
    const rev = await openWs(ws, reviewer.keypair);
    assert.equal((await rev.next()).t, 'ready');
    // Pairing confirmation was posted before the socket opened: it arrives as backlog.
    assert.equal((await rev.next()).t, 'evt');

    const dev = await openWs(ws, device.keypair);
    assert.equal((await dev.next()).t, 'ready');

    const rb = reviewBody();
    await device.postEvent('task.review_requested', rb);
    const pushed = await rev.next();
    assert.equal(pushed.t, 'evt');
    const env = await openEnvelope(pushed.e, keyResolver(device.keypair), { ws });
    assert.equal(env.kind, 'task.review_requested');

    await reviewer.postDecision('task.decision', decisionBody(rb));
    const dec = await dev.next();
    assert.equal(dec.t, 'evt');
    assert.equal((await openEnvelope(dec.e, keyResolver(reviewer.keypair), { ws })).body.decision, 'ACCEPT');

    dev.sock.send('{"t":"ping"}');
    assert.deepEqual(await dev.next(), { t: 'pong' });

    // Reconnect with a cursor: the missed decision is replayed from the backlog.
    dev.sock.close();
    const again = await openWs(ws, device.keypair, 0);
    assert.equal((await again.next()).t, 'ready');
    assert.equal((await again.next()).t, 'evt');
    again.sock.close();
    rev.sock.close();

    const bad = await openWs(ws, device.keypair, 0, { badSig: true });
    assert.equal((await bad.next()).closed, 4401);
  });
}
