// Generates vectors/protocol-v1.json: cross-implementation test vectors for the Android app and any other client.
// Test-only keys are stored in vectors/test-keys.json (created once). Signatures are NOT deterministic:
// other implementations must VERIFY the signatures below, not reproduce them.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  PROTOCOL, canon, generateKeyPair, newWorkspaceId, pairingCodeHash, sasCode, signEnvelope, signRequest,
  signWsHello, thumbprint, normalizeJwk,
} from '../src/protocol.js';
import { openEnvelope } from '../src/client.js';
import { importPublicKey } from '../src/protocol.js';

const keysPath = new URL('../vectors/test-keys.json', import.meta.url);
const outPath = new URL('../vectors/protocol-v1.json', import.meta.url);

async function loadKeys() {
  if (!existsSync(keysPath)) {
    const out = {};
    for (const name of ['device', 'reviewer']) {
      const kp = await generateKeyPair({ extractable: true });
      out[name] = { private_jwk: await crypto.subtle.exportKey('jwk', kp.privateKey), public_jwk: kp.jwk, kid: kp.kid };
    }
    out.ws = newWorkspaceId();
    writeFileSync(keysPath, JSON.stringify(out, null, 2) + '\n');
  }
  const k = JSON.parse(readFileSync(keysPath, 'utf8'));
  const priv = async (name) => crypto.subtle.importKey('jwk', k[name].private_jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return { k, device: await priv('device'), reviewer: await priv('reviewer') };
}

const { k, device, reviewer } = await loadKeys();
const ws = k.ws;
const IAT = 1765000000;
const VERIFY_AT = IAT + 1000;

const review = {
  task_id: 'T-1', title: 'Add login form', mode: 'SEQUENTIAL', chain_id: 'C1', position: 1, run_id: 'run-1', attempt: 1,
  summary: 'Zażółć gęślą jaźń 😀', tests: { passed: 12, failed: 0, skipped: 1, duration_s: 31 },
  artifacts: [{ name: 'diff.patch', sha256: 'a'.repeat(64), size: 1200 }], context_hash: 'b'.repeat(64),
  agent: { name: 'claude-code', version: '2.0', kind: 'claude-code' },
};
const decision = {
  task_id: 'T-1', run_id: 'run-1', attempt: 1, decision: 'MODIFY', comment: 'Use the design system',
  reviewed: { context_hash: 'b'.repeat(64), artifacts_sha256: ['a'.repeat(64)] },
  context_item: { type: 'text', text: 'Use the existing Button component.' },
};

const mk = (kid, seq, kind, body, key, who) => signEnvelope(key, { kind, ws, kid, seq, iat: IAT, exp: IAT + 3600, body });
const goodReview = await mk(k.device.kid, 5, 'task.review_requested', review, device);
const goodDecision = await mk(k.reviewer.kid, 9, 'task.decision', decision, reviewer);
const goodDelegate = await mk(k.reviewer.kid, 10, 'key.delegate', { jwk: k.device.public_jwk, label: 'phone read key', scope: 'read' }, reviewer);
const resolver = async (kid) => importPublicKey((kid === k.device.kid ? k.device : k.reviewer).public_jwk);

const envelopeCases = [
  { name: 'valid device review request', text: goodReview, signer: 'device' },
  { name: 'valid reviewer decision', text: goodDecision, signer: 'reviewer' },
  { name: 'valid key delegation by the reviewer key', text: goodDelegate, signer: 'reviewer' },
  { name: 'delegation with a scope outside the schema', text: await mk(k.reviewer.kid, 11, 'key.delegate', { jwk: k.device.public_jwk, label: 'x', scope: 'write' }, reviewer), signer: 'reviewer', valid: false, error: 'bad_field' },
  { name: 'tampered body (attempt 1 to 2)', text: goodReview.replace('"attempt":1', '"attempt":2'), signer: 'device' },
  { name: 'decision flipped to ACCEPT', text: goodDecision.replace('"decision":"MODIFY"', '"decision":"ACCEPT"'), signer: 'reviewer' },
  { name: 'whitespace added', text: goodReview.replace('{"body"', '{ "body"'), signer: 'device' },
  { name: 'duplicate key', text: goodReview.replace('"v":1', '"v":1,"v":1'), signer: 'device' },
  { name: 'unknown body field', text: await mk(k.device.kid, 6, 'task.review_requested', { ...review, extra: 'x' }, device), signer: 'device' },
  { name: 'signed by reviewer key but claims device kid', text: await mk(k.device.kid, 7, 'task.review_requested', review, reviewer), signer: 'device' },
];
for (const c of envelopeCases) {
  try {
    await openEnvelope(c.text, resolver, { now: () => VERIFY_AT, ws });
    c.valid = true;
    c.error = null;
  } catch (e) {
    c.valid = false;
    c.error = e.code ?? String(e);
  }
}
// Same valid envelope after its expiry time.
envelopeCases.push({ name: 'valid but expired at verification time', text: goodReview, signer: 'device', verify_at_override: IAT + 7200, valid: false, error: 'expired' });

const canonInputs = [
  '{"b":1,"a":{"z":true,"y":[3,2,1],"x":"s"}}',
  '{"s":"\\u00e9\\u00DF \\/ slash"}',
  '{"emoji":"\\ud83d\\ude00","cjk":"漢字"}',
  '{"ctl":"a\\u0001b\\u001fc\\bd\\fe\\nf\\rg\\th","q":"\\"quoted\\" \\\\ back"}',
  '{"sep":"\\u2028\\u2029","del":"\\u007f"}',
  '{"lone":"\\ud800 x"}',
  '{"empty_obj":{},"empty_arr":[],"nums":[0,-5,9007199254740991]}',
  '{"B":1,"a":2,"_":3,"é":4,"Z":5}',
];

const reqPath = `/v1/${ws}/poll?cursor=0&wait=0&limit=50`;
const goodReq = await signRequest(device, k.device.kid, 'GET', reqPath, '', IAT);
const postBody = '{"type":"fcm","token":"' + 'x'.repeat(30) + '"}';
const goodPost = await signRequest(reviewer, k.reviewer.kid, 'POST', `/v1/${ws}/push`, postBody, IAT);
const challenge = 'Y2hhbGxlbmdlLWV4YW1wbGU';
const hello = await signWsHello(device, challenge, IAT);

const code = 'ABCD2345';
const vectors = {
  protocol: PROTOCOL,
  warning: 'Test-only keys. Signatures are non-deterministic: implementations must verify them, not reproduce them.',
  canon_rules: [
    'Object keys sorted by UTF-16 code units, no whitespace.',
    'Strings as ECMAScript JSON.stringify: escape quote and backslash, \\b \\t \\n \\f \\r, other control chars below 0x20 as lowercase \\u00xx, lone surrogates as lowercase \\udxxx. Do NOT escape U+007F, U+2028, U+2029 or non-ASCII.',
    'Numbers: safe integers only, printed in decimal. No floats, no null.',
    'Wire texts must equal their own canonical form (this rejects duplicate keys and alternative encodings).',
  ],
  ws,
  keys: { device: { public_jwk: k.device.public_jwk, kid: k.device.kid }, reviewer: { public_jwk: k.reviewer.public_jwk, kid: k.reviewer.kid } },
  verify_at: VERIFY_AT,
  canon: canonInputs.map((input_json) => ({ input_json, canonical: canon(JSON.parse(input_json)) })),
  thumbprints: [
    { jwk: k.device.public_jwk, kid: await thumbprint(k.device.public_jwk) },
    { jwk: k.reviewer.public_jwk, kid: await thumbprint(k.reviewer.public_jwk) },
  ],
  envelopes: envelopeCases.map((c) => ({
    name: c.name, signer_kid: k[c.signer].kid, text: c.text, valid: c.valid, expected_error: c.error, verify_at: c.verify_at_override ?? VERIFY_AT,
  })),
  requests: [
    { method: 'GET', path_query: reqPath, ts: IAT, body: '', kid: k.device.kid, sig: goodReq['x-sl-sig'], valid: true },
    { method: 'POST', path_query: `/v1/${ws}/push`, ts: IAT, body: postBody, kid: k.reviewer.kid, sig: goodPost['x-sl-sig'], valid: true },
    { method: 'GET', path_query: reqPath.replace('cursor=0', 'cursor=1'), ts: IAT, body: '', kid: k.device.kid, sig: goodReq['x-sl-sig'], valid: false },
    { method: 'GET', path_query: reqPath, ts: IAT + 1, body: '', kid: k.device.kid, sig: goodReq['x-sl-sig'], valid: false },
  ],
  ws_hello: [
    { challenge, ts: IAT, kid: k.device.kid, sig: hello, valid: true },
    { challenge: challenge + 'x', ts: IAT, kid: k.device.kid, sig: hello, valid: false },
  ],
  pairing: {
    code, code_hash: await pairingCodeHash(code),
    sas: await sasCode(k.device.kid, k.reviewer.kid, code),
    device_kid: k.device.kid, reviewer_kid: k.reviewer.kid,
  },
};
void normalizeJwk;
writeFileSync(outPath, JSON.stringify(vectors, null, 2) + '\n');
console.log('vectors written:', vectors.envelopes.length, 'envelopes,', vectors.canon.length, 'canon cases');
