import test from 'node:test';
import assert from 'node:assert/strict';
import { b64uDecode } from '../src/protocol.js';
import { createCompositeNotifier, createFcmNotifier } from '../src/notify-fcm.js';

async function serviceAccount(extra = {}) {
  const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey));
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
  return { sa: { client_email: 'relay@demo-project.iam.gserviceaccount.com', private_key: pem, project_id: 'demo-project', token_uri: 'https://oauth2.googleapis.com/token', ...extra }, publicKey: kp.publicKey };
}
const TOKEN = 'x'.repeat(120);

function mockGoogle({ publicKey, now, fcmStatus = 200, fcmBody = { name: 'projects/demo-project/messages/1' }, tokenTtl = 3600 }) {
  const calls = { token: [], fcm: [] };
  let issued = 0;
  const fetchImpl = async (url, init) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      const [h, c, s] = form.get('assertion').split('.');
      const claims = JSON.parse(new TextDecoder().decode(b64uDecode(c)));
      const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, b64uDecode(s), new TextEncoder().encode(`${h}.${c}`));
      calls.token.push({ ok, header: JSON.parse(new TextDecoder().decode(b64uDecode(h))), claims });
      issued += 1;
      return new Response(JSON.stringify({ access_token: `tok-${issued}`, expires_in: tokenTtl }), { status: 200 });
    }
    calls.fcm.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
    const status = typeof fcmStatus === 'function' ? fcmStatus(calls.fcm.length, init.headers.authorization) : fcmStatus;
    return new Response(JSON.stringify(status === 200 ? fcmBody : fcmBody), { status });
  };
  return { fetchImpl, calls };
}

test('fcm: mints a token with a valid RS256 assertion and sends a data-only ping without task content', async () => {
  const { sa, publicKey } = await serviceAccount();
  let t = 1000;
  const g = mockGoogle({ publicKey });
  const n = createFcmNotifier({ serviceAccountJson: JSON.stringify(sa), fetchImpl: g.fetchImpl, now: () => t });
  const r = await n.send({ type: 'fcm', data: { token: TOKEN } });
  assert.deepEqual([r.ok, r.gone], [true, false]);
  const tk = g.calls.token[0];
  assert.equal(tk.ok, true); // the assertion is signed with the service account key
  assert.deepEqual(tk.header, { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual([tk.claims.iss, tk.claims.scope, tk.claims.aud, tk.claims.exp - tk.claims.iat], [sa.client_email, 'https://www.googleapis.com/auth/firebase.messaging', 'https://oauth2.googleapis.com/token', 3600]);
  const f = g.calls.fcm[0];
  assert.equal(f.url, 'https://fcm.googleapis.com/v1/projects/demo-project/messages:send');
  assert.equal(f.auth, 'Bearer tok-1');
  assert.deepEqual(f.body, { message: { token: TOKEN, data: { t: 'review' }, android: { priority: 'high', ttl: '3600s', collapse_key: 'review' } } });
  assert.equal(f.body.message.notification, undefined); // no title or text: the content stays on the relay
  assert.doesNotMatch(JSON.stringify(g.calls), /BEGIN PRIVATE KEY/);
  t += 10;
});

test('fcm: reuses the access token until shortly before it expires', async () => {
  const { sa, publicKey } = await serviceAccount();
  let t = 1000;
  const g = mockGoogle({ publicKey, tokenTtl: 3600 });
  const n = createFcmNotifier({ serviceAccountJson: sa, fetchImpl: g.fetchImpl, now: () => t });
  await n.send({ type: 'fcm', data: { token: TOKEN } });
  t += 3000;
  await n.send({ type: 'fcm', data: { token: TOKEN } });
  assert.equal(g.calls.token.length, 1);
  t += 600; // inside the last minute of validity
  await n.send({ type: 'fcm', data: { token: TOKEN } });
  assert.equal(g.calls.token.length, 2);
  assert.equal(g.calls.fcm[2].auth, 'Bearer tok-2');
});

test('fcm: a 401 refreshes the token once and retries', async () => {
  const { sa, publicKey } = await serviceAccount();
  const g = mockGoogle({ publicKey, fcmStatus: (n, auth) => (auth === 'Bearer tok-1' ? 401 : 200) });
  const n = createFcmNotifier({ serviceAccountJson: sa, fetchImpl: g.fetchImpl, now: () => 1000 });
  const r = await n.send({ type: 'fcm', data: { token: TOKEN } });
  assert.equal(r.ok, true);
  assert.deepEqual(g.calls.fcm.map((c) => c.auth), ['Bearer tok-1', 'Bearer tok-2']);
});

test('fcm: unregistered tokens are reported as gone, other types and bad tokens are skipped', async () => {
  const { sa, publicKey } = await serviceAccount();
  const gone = mockGoogle({ publicKey, fcmStatus: 404, fcmBody: { error: { code: 404, status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } } });
  const n = createFcmNotifier({ serviceAccountJson: sa, fetchImpl: gone.fetchImpl, now: () => 1000 });
  const r = await n.send({ type: 'fcm', data: { token: TOKEN } });
  assert.deepEqual([r.ok, r.gone], [false, true]);
  const other = mockGoogle({ publicKey, fcmStatus: 500, fcmBody: { error: { status: 'INTERNAL' } } });
  const m = createFcmNotifier({ serviceAccountJson: sa, fetchImpl: other.fetchImpl, now: () => 1000 });
  assert.deepEqual([(await m.send({ type: 'fcm', data: { token: TOKEN } })).gone], [false]); // a server error never deletes a subscription
  assert.equal((await n.send({ type: 'webpush', data: { endpoint: 'https://x' } })).skipped, true);
  assert.equal((await n.send({ type: 'fcm', data: { token: 'short' } })).skipped, true);
});

test('fcm: refuses a service account that points the token request elsewhere or lacks fields', async () => {
  const { sa } = await serviceAccount();
  assert.throws(() => createFcmNotifier({ serviceAccountJson: JSON.stringify({ ...sa, token_uri: 'https://evil.example/token' }) }), /oauth2\.googleapis\.com/);
  assert.throws(() => createFcmNotifier({ serviceAccountJson: JSON.stringify({ ...sa, token_uri: 'http://oauth2.googleapis.com/token' }) }), /oauth2\.googleapis\.com/);
  assert.throws(() => createFcmNotifier({ serviceAccountJson: JSON.stringify({ ...sa, project_id: '../x' }) }), /project_id/);
  assert.throws(() => createFcmNotifier({ serviceAccountJson: '{not json' }), /not valid JSON/);
  for (const k of ['client_email', 'private_key', 'project_id']) {
    const copy = { ...sa };
    delete copy[k];
    assert.throws(() => createFcmNotifier({ serviceAccountJson: copy }), new RegExp(k));
  }
});

test('composite notifier hands each subscription to the notifier of its type', async () => {
  const seen = [];
  const a = { send: async (s) => (s.type === 'webpush' ? (seen.push('a'), { ok: true }) : { skipped: true }) };
  const b = { send: async (s) => (s.type === 'fcm' ? (seen.push('b'), { ok: true }) : { skipped: true }) };
  const c = createCompositeNotifier([null, a, b]);
  await c.send({ type: 'fcm' });
  await c.send({ type: 'webpush' });
  assert.deepEqual(seen, ['b', 'a']);
  assert.equal((await c.send({ type: 'other' })).skipped, true);
  assert.equal(createCompositeNotifier([null, null]), null);
});
