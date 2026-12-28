import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  KINDS, ProtocolError, b64uDecode, b64uEncode, canon, checkEnvelopeShape, generateKeyPair, importPublicKey,
  newWorkspaceId, normalizeJwk, pairingCodeHash, parseCanonical, sasCode, signEnvelope, thumbprint, validateBody,
  verifyRequestSignature, verifyWsHello,
} from '../src/protocol.js';
import { openEnvelope } from '../src/client.js';
import { createWebPushNotifier } from '../src/notify-webpush.js';

const V = JSON.parse(readFileSync(new URL('../vectors/protocol-v1.json', import.meta.url), 'utf8'));
const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};

test('canon: sorted keys, no whitespace, strict types', () => {
  assert.equal(canon({ b: 1, a: [true, 'x', { d: 0, c: -1 }] }), '{"a":[true,"x",{"c":-1,"d":0}],"b":1}');
  assert.equal(code(() => canon({ a: 1.5 })), 'canon_number');
  assert.equal(code(() => canon({ a: null })), 'canon_null');
  assert.equal(code(() => canon({ a: undefined })), 'canon_type');
  assert.equal(code(() => canon({ a: 2 ** 53 })), 'canon_number');
  assert.equal(code(() => canon(new Date())), 'canon_type');
});

test('parseCanonical rejects every non-canonical encoding', () => {
  assert.deepEqual(parseCanonical('{"a":1,"b":2}'), { a: 1, b: 2 });
  for (const bad of ['{"b":2,"a":1}', '{ "a":1 }', '{"a":1,"a":2}', '{"a":1.0}', '{"a":"\\u0041"}', '[1] ']) {
    assert.ok(code(() => parseCanonical(bad)), bad);
  }
});

test('base64url round trip and strictness', () => {
  for (const n of [0, 1, 2, 3, 31, 32, 64, 100]) {
    const u8 = crypto.getRandomValues(new Uint8Array(n));
    assert.deepEqual(b64uDecode(b64uEncode(u8)), u8);
  }
  assert.equal(code(() => b64uDecode('a+b')), 'bad_base64url');
  assert.equal(newWorkspaceId().length, 22);
});

test('jwk handling rejects private keys and wrong curves', async () => {
  const kp = await generateKeyPair({ extractable: true });
  const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
  assert.equal(code(() => normalizeJwk(priv)), 'private_key_rejected');
  assert.equal(code(() => normalizeJwk({ ...kp.jwk, crv: 'P-384' })), 'bad_jwk');
  assert.equal(await thumbprint(kp.jwk), kp.kid);
  assert.equal(kp.kid.length, 43);
});

test('schemas: every kind has a body schema, unknown fields and bad values are refused', () => {
  for (const [kind, spec] of Object.entries(KINDS)) assert.ok(spec.body && spec.role && spec.route && spec.maxLife, kind);
  assert.equal(code(() => validateBody('task.status', { task_id: 'a b', state: 'QUEUED' })), 'bad_field');
  assert.equal(code(() => validateBody('task.status', { task_id: 'a', state: 'NOPE' })), 'bad_field');
  assert.equal(code(() => validateBody('task.status', { task_id: '../x', state: 'QUEUED' })), 'bad_field');
  assert.equal(code(() => validateBody('task.status', { task_id: 'a', state: 'QUEUED', x: 1 })), 'unknown_field');
  assert.equal(code(() => checkEnvelopeShape({ v: 1 })), 'bad_envelope');
});

test('vectors: canonical forms', () => {
  for (const c of V.canon) assert.equal(canon(JSON.parse(c.input_json)), c.canonical, c.input_json);
});

test('vectors: thumbprints', async () => {
  for (const t of V.thumbprints) assert.equal(await thumbprint(t.jwk), t.kid);
});

test('vectors: envelopes verify or fail with the documented error', async () => {
  const keys = new Map(Object.values(V.keys).map((k) => [k.kid, k.public_jwk]));
  const resolver = async (kid) => (keys.has(kid) ? importPublicKey(keys.get(kid)) : null);
  for (const e of V.envelopes) {
    try {
      await openEnvelope(e.text, resolver, { now: () => e.verify_at, ws: V.ws });
      assert.equal(e.valid, true, e.name);
    } catch (err) {
      assert.equal(e.valid, false, e.name);
      assert.equal(err.code, e.expected_error, e.name);
    }
  }
});

test('vectors: request signatures, websocket hello, pairing', async () => {
  const pubOf = (kid) => importPublicKey(Object.values(V.keys).find((k) => k.kid === kid).public_jwk);
  for (const r of V.requests) {
    assert.equal(await verifyRequestSignature(await pubOf(r.kid), r.method, r.path_query, r.ts, r.body, r.sig), r.valid, r.path_query);
  }
  for (const h of V.ws_hello) assert.equal(await verifyWsHello(await pubOf(h.kid), h.challenge, h.ts, h.sig), h.valid);
  assert.equal(await pairingCodeHash(V.pairing.code), V.pairing.code_hash);
  assert.equal(await sasCode(V.pairing.device_kid, V.pairing.reviewer_kid, V.pairing.code), V.pairing.sas);
  assert.match(V.pairing.sas, /^\d{6}$/);
});

test('sas differs when either key differs', async () => {
  const a = await generateKeyPair();
  const b = await generateKeyPair();
  const c = await generateKeyPair();
  assert.notEqual(await sasCode(a.kid, b.kid, 'ABCD2345'), await sasCode(a.kid, c.kid, 'ABCD2345'));
});

test('signatures are bound to the kind (domain separation) and to every field', async () => {
  const kp = await generateKeyPair();
  const ws = newWorkspaceId();
  const base = { kind: 'task.status', ws, kid: kp.kid, seq: 1, iat: 1000, exp: 2000, body: { task_id: 'a', state: 'QUEUED' } };
  const text = await signEnvelope(kp.privateKey, base);
  const env = JSON.parse(text);
  const pub = kp.publicKey;
  const { verifyEnvelopeSignature } = await import('../src/protocol.js');
  assert.equal(await verifyEnvelopeSignature(env, pub), true);
  for (const mutate of [
    (e) => (e.seq = 2), (e) => (e.iat = 999), (e) => (e.exp = 2001), (e) => (e.kid = e.kid.replace(/.$/, 'A')),
    (e) => (e.ws = newWorkspaceId()), (e) => (e.body.state = 'RUNNING'), (e) => (e.kind = 'task.decision'),
  ]) {
    const copy = structuredClone(env);
    mutate(copy);
    assert.equal(await verifyEnvelopeSignature(copy, pub), false);
  }
});

test('web push notifier: VAPID JWT is valid, host allow-list and gone handling', async () => {
  const kp = await generateKeyPair({ extractable: true });
  const seen = [];
  const notifier = createWebPushNotifier({
    vapidPublic: 'PUBKEY',
    vapidPrivateJwk: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)),
    subject: 'mailto:ops@example.com',
    now: () => 1000,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return new Response(null, { status: url.includes('gone') ? 410 : 201 });
    },
  });
  const ok = await notifier.send({ type: 'webpush', data: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc' } });
  assert.deepEqual([ok.ok, ok.gone], [true, false]);
  const auth = seen[0].init.headers.authorization;
  assert.match(auth, /^vapid t=[\w-]+\.[\w-]+\.[\w-]{86}, k=PUBKEY$/);
  const [h, c, s] = auth.slice(8, auth.indexOf(',')).split('.');
  assert.deepEqual(JSON.parse(new TextDecoder().decode(b64uDecode(h))), { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(b64uDecode(c))), { aud: 'https://fcm.googleapis.com', exp: 1000 + 43200, sub: 'mailto:ops@example.com' });
  assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, kp.publicKey, b64uDecode(s), new TextEncoder().encode(`${h}.${c}`)), true);
  assert.equal(seen[0].init.body, undefined); // payload-less ping: no content leaves the relay
  assert.equal((await notifier.send({ type: 'webpush', data: { endpoint: 'https://fcm.googleapis.com/gone' } })).gone, true);
  assert.equal((await notifier.send({ type: 'webpush', data: { endpoint: 'https://evil.example/x' } })).skipped, true);
  assert.equal(ProtocolError.name, 'ProtocolError');
});

test('workspace ids issued by the relay carry a MAC', async () => {
  const { issueWorkspaceId, isIssuedWorkspaceId } = await import('../src/ws-token.js');
  const id = await issueWorkspaceId('secret-1');
  assert.equal(id.length, 22);
  assert.equal(await isIssuedWorkspaceId('secret-1', id), true);
  assert.equal(await isIssuedWorkspaceId('secret-2', id), false);
  assert.equal(await isIssuedWorkspaceId('secret-1', newWorkspaceId()), false);
  const flipped = id.slice(0, 10) + (id[10] === 'A' ? 'B' : 'A') + id.slice(11);
  assert.equal(await isIssuedWorkspaceId('secret-1', flipped), false);
  // the last character carries unused bits: a different spelling of the same bytes must not be accepted as an alias
  const alias = id.slice(0, 21) + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('').find((c) => c !== id[21]);
  assert.equal(await isIssuedWorkspaceId('secret-1', alias), false);
  assert.equal(await isIssuedWorkspaceId('secret-1', 'short'), false);
});
