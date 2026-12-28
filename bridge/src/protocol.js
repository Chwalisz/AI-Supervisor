// supervisor-link protocol v1
// Canonical JSON, signed envelopes, keys, request signing and pairing helpers.
// No dependencies. Runs in Cloudflare Workers, Node 22+ and browsers (WebCrypto).

export const PROTOCOL = 'supervisor-link/v1';

export const LIMITS = Object.freeze({
  envelopeBytes: 65536,
  batch: 20,
  skewS: 120,
  deviceEventMaxLifeS: 604800,
  decisionMaxLifeS: 86400,
  pairMaxLifeS: 600,
  longPollMaxS: 25,
});

export class ProtocolError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ProtocolError';
    this.code = code;
    this.detail = detail ?? null;
  }
}
const bad = (code, detail) => {
  throw new ProtocolError(code, detail);
};
const isPlainObject = (v) =>
  v !== null &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

// ---------- encoding ----------

const te = new TextEncoder();
export const utf8 = (s) => te.encode(s);

export function b64uEncode(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < u8.length; i += 0x2000) bin += String.fromCharCode(...u8.subarray(i, i + 0x2000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str)) bad('bad_base64url');
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  try {
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return bad('bad_base64url');
  }
}

export async function sha256(bytes) {
  const data = typeof bytes === 'string' ? utf8(bytes) : bytes;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}
export const toHex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
export const sha256Hex = async (bytes) => toHex(await sha256(bytes));

// ---------- canonical JSON ----------
// Sorted keys, no whitespace, strings as JSON.stringify. Only strings, safe integers,
// booleans, arrays and plain objects are allowed (no floats, no null).

export function canon(v) {
  switch (typeof v) {
    case 'string':
      return JSON.stringify(v);
    case 'boolean':
      return v ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(v)) bad('canon_number');
      return String(v);
    case 'object': {
      if (v === null) bad('canon_null');
      if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
      if (!isPlainObject(v)) bad('canon_type');
      return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
    }
    default:
      return bad('canon_type');
  }
}

// Wire format is strict: the received text must equal its own canonical form.
// This rejects duplicate keys, reordered keys, extra whitespace and alternative escapes.
export function parseCanonical(text) {
  if (typeof text !== 'string') bad('not_text');
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    return bad('bad_json');
  }
  if (canon(v) !== text) bad('not_canonical');
  return v;
}

// ---------- keys ----------

const B64U_43 = /^[A-Za-z0-9_-]{43}$/;

export function normalizeJwk(jwk) {
  if (!isPlainObject(jwk)) bad('bad_jwk');
  if ('d' in jwk) bad('private_key_rejected');
  const { kty, crv, x, y } = jwk;
  if (kty !== 'EC' || crv !== 'P-256' || !B64U_43.test(x ?? '') || !B64U_43.test(y ?? '')) bad('bad_jwk');
  return { kty, crv, x, y };
}

export async function thumbprint(jwk) {
  const j = normalizeJwk(jwk);
  return b64uEncode(await sha256(`{"crv":"P-256","kty":"EC","x":"${j.x}","y":"${j.y}"}`));
}

export function importPublicKey(jwk) {
  return crypto.subtle.importKey('jwk', normalizeJwk(jwk), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
}

export async function generateKeyPair({ extractable = false } = {}) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, extractable, ['sign', 'verify']);
  const jwk = normalizeJwk(await crypto.subtle.exportKey('jwk', kp.publicKey));
  return { privateKey: kp.privateKey, publicKey: kp.publicKey, jwk, kid: await thumbprint(jwk) };
}

const ECDSA = { name: 'ECDSA', hash: 'SHA-256' };
export const ECDSA_PARAMS = { name: 'ECDSA', namedCurve: 'P-256' };
const sign = async (privateKey, bytes) => b64uEncode(new Uint8Array(await crypto.subtle.sign(ECDSA, privateKey, bytes)));
async function verify(publicKey, sigB64u, bytes) {
  const sig = b64uDecode(sigB64u);
  if (sig.length !== 64) return false;
  return crypto.subtle.verify(ECDSA, publicKey, sig, bytes);
}

// ---------- schemas for message bodies ----------

const ID = { type: 'string', min: 1, max: 128, pattern: /^[A-Za-z0-9_.-]+$/ };
const HEX = { type: 'string', min: 64, max: 64, pattern: /^[0-9a-f]{64}$/ };
const KID = { type: 'string', min: 43, max: 43, pattern: B64U_43 };
const text = (max, min = 0) => ({ type: 'string', min, max });
const int = (min, max) => ({ type: 'int', min, max });
const en = (...values) => ({ type: 'enum', values });
const obj = (props) => ({ type: 'object', props });
const arr = (items, max) => ({ type: 'array', items, max });
const opt = (s) => ({ ...s, optional: true });
const TRANSPORTS = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'none'];
const DEPLOY = ['none', 'stage', 'prod'];
export const TASK_STATES = [
  'QUEUED', 'BLOCKED', 'RUNNING', 'AWAITING_REVIEW', 'ACCEPTED', 'REJECTED',
  'SUPERSEDED', 'HALTED', 'DEPLOYED', 'ERROR',
];

function check(s, v, path) {
  switch (s.type) {
    case 'string':
      if (typeof v !== 'string' || v.length < (s.min ?? 0) || v.length > s.max) bad('bad_field', path);
      if (s.pattern && !s.pattern.test(v)) bad('bad_field', path);
      return;
    case 'int':
      if (!Number.isSafeInteger(v) || v < s.min || v > s.max) bad('bad_field', path);
      return;
    case 'enum':
      if (!s.values.includes(v)) bad('bad_field', path);
      return;
    case 'array':
      if (!Array.isArray(v) || v.length > s.max) bad('bad_field', path);
      v.forEach((x, i) => check(s.items, x, `${path}[${i}]`));
      return;
    case 'jwk':
      if (!isPlainObject(v) || Object.keys(v).length !== 4) bad('bad_jwk', path);
      normalizeJwk(v);
      return;
    case 'object': {
      if (!isPlainObject(v)) bad('bad_field', path);
      for (const k of Object.keys(v)) if (!(k in s.props)) bad('unknown_field', `${path}.${k}`);
      for (const [k, sub] of Object.entries(s.props)) {
        if (!(k in v)) {
          if (!sub.optional) bad('missing_field', `${path}.${k}`);
          continue;
        }
        check(sub, v[k], `${path}.${k}`);
      }
      return;
    }
    default:
      bad('bad_schema');
  }
}

// role: who may sign. route: which relay endpoint carries it ('up' = device to reviewers,
// 'down' = reviewer to device, 'both', 'relay' = handled by the relay only, 'self' = self-certifying, key not yet registered).
export const KINDS = {
  'device.register': {
    role: 'self', route: 'self', maxLife: LIMITS.pairMaxLifeS,
    body: obj({ jwk: { type: 'jwk' }, label: text(60, 1) }),
  },
  'task.review_requested': {
    role: 'device', route: 'up', maxLife: LIMITS.deviceEventMaxLifeS,
    body: obj({
      task_id: ID, title: text(200, 1), mode: en('SEQUENTIAL', 'PARALLEL'), chain_id: opt(ID),
      position: opt(int(1, 100000)), run_id: ID, attempt: int(1, 100), summary: text(2000),
      tests: obj({ passed: int(0, 1e6), failed: int(0, 1e6), skipped: int(0, 1e6), duration_s: int(0, 1e7) }),
      artifacts: arr(obj({ name: text(100, 1), sha256: HEX, size: int(0, Number.MAX_SAFE_INTEGER) }), 20),
      context_hash: HEX, resource_key: opt(text(128, 1)), base_version: opt(text(128, 1)),
      agent: obj({ name: text(40, 1), version: text(40, 1), kind: en('claude-code', 'other-agent', 'local-llm', 'script') }),
      risk: opt(en('low', 'medium', 'high')), ttl_s: opt(int(60, 2592000)),
    }),
    semantic(b) {
      if (b.mode === 'SEQUENTIAL' && !(b.chain_id && b.position)) bad('chain_required');
      if (b.mode === 'PARALLEL' && (b.chain_id || b.position)) bad('chain_not_allowed');
    },
  },
  'task.status': {
    role: 'device', route: 'up', maxLife: LIMITS.deviceEventMaxLifeS,
    body: obj({ task_id: ID, run_id: opt(ID), state: en(...TASK_STATES), note: opt(text(200, 1)) }),
  },
  'release.recorded': {
    role: 'device', route: 'up', maxLife: LIMITS.deviceEventMaxLifeS,
    body: obj({ task_id: ID, release_id: ID, version: text(64, 1), notes: text(2000), deploy: en(...DEPLOY) }),
  },
  'device.heartbeat': {
    role: 'device', route: 'up', maxLife: 3600,
    body: obj({
      transport: en(...TRANSPORTS), latency_ms: int(0, 600000), queue: int(0, 1e6),
      bridge_version: text(40, 1), isolation: en('L0', 'L1', 'L2'),
    }),
  },
  'selftest.result': {
    role: 'device', route: 'up', maxLife: LIMITS.deviceEventMaxLifeS,
    body: obj({
      status: en('ok', 'degraded', 'fail'), transport: en(...TRANSPORTS), p95_ms: int(0, 600000),
      findings: arr(text(40, 1), 10), tested_at: int(0, Number.MAX_SAFE_INTEGER),
    }),
  },
  'selftest.ping': { role: 'device', route: 'up', maxLife: 600, body: obj({ nonce: text(64, 1) }) },
  'selftest.reviewer_ping': { role: 'reviewer', route: 'down', maxLife: 600, body: obj({ nonce: text(64, 1) }) },
  'pair.offer': {
    role: 'device', route: 'up', maxLife: LIMITS.pairMaxLifeS,
    body: obj({ code_hash: HEX, label: text(60, 1) }),
  },
  'pair.accept': {
    role: 'self', route: 'self', maxLife: LIMITS.pairMaxLifeS,
    body: obj({ code_hash: HEX, jwk: { type: 'jwk' }, label: text(60, 1) }),
  },
  'pair.confirm': {
    role: 'device', route: 'up', maxLife: LIMITS.pairMaxLifeS,
    body: obj({ reviewer_kid: KID, action: en('confirm', 'reject') }),
  },
  'key.revoke': {
    role: 'either', route: 'both', maxLife: LIMITS.deviceEventMaxLifeS,
    body: obj({ kid: KID }),
  },
  'task.decision': {
    role: 'reviewer', route: 'down', maxLife: LIMITS.decisionMaxLifeS,
    body: obj({
      task_id: ID, run_id: ID, attempt: int(1, 100), decision: en('ACCEPT', 'REJECT', 'MODIFY'),
      reviewed: obj({ context_hash: HEX, artifacts_sha256: arr(HEX, 20) }),
      comment: opt(text(2000, 1)),
      context_item: opt(obj({ type: en('text'), text: text(4000, 1) })),
      deploy: opt(en(...DEPLOY)), chain_action: opt(en('halt', 'skip', 'abort')),
    }),
    semantic(b) {
      if (b.decision !== 'MODIFY' && b.context_item) bad('context_item_not_allowed');
      if (b.decision === 'MODIFY' && !b.context_item) bad('context_item_required');
      if (b.decision !== 'ACCEPT' && b.deploy) bad('deploy_not_allowed');
      if (b.decision !== 'REJECT' && b.chain_action) bad('chain_action_not_allowed');
      if (b.decision !== 'ACCEPT' && !b.comment) bad('comment_required');
    },
  },
  // The reviewer app signs once, with the decision key, that a second key may read. The relay registers it as read-only.
  'key.delegate': {
    role: 'reviewer', route: 'relay', maxLife: LIMITS.pairMaxLifeS,
    body: obj({ jwk: { type: 'jwk' }, label: text(60, 1), scope: en('read') }),
  },
  'chain.action': {
    role: 'reviewer', route: 'down', maxLife: LIMITS.decisionMaxLifeS,
    body: obj({ chain_id: ID, action: en('skip', 'abort') }),
  },
};

export function validateBody(kind, body) {
  const spec = KINDS[kind];
  if (!spec) bad('unknown_kind');
  check(spec.body, body, 'body');
  spec.semantic?.(body);
}

// ---------- envelopes ----------

const ENVELOPE_KEYS = ['v', 'kind', 'ws', 'kid', 'seq', 'iat', 'exp', 'body', 'sig'];
export const WS_ID = /^[A-Za-z0-9_-]{22}$/;

export function newWorkspaceId() {
  return b64uEncode(crypto.getRandomValues(new Uint8Array(16)));
}

export function checkEnvelopeShape(env) {
  if (!isPlainObject(env)) bad('bad_envelope');
  const keys = Object.keys(env);
  if (keys.length !== ENVELOPE_KEYS.length || !ENVELOPE_KEYS.every((k) => k in env)) bad('bad_envelope', 'fields');
  if (env.v !== 1) bad('unsupported_version');
  if (typeof env.kind !== 'string' || !Object.hasOwn(KINDS, env.kind)) bad('unknown_kind');
  if (typeof env.ws !== 'string' || !WS_ID.test(env.ws)) bad('bad_ws');
  if (typeof env.kid !== 'string' || !B64U_43.test(env.kid)) bad('bad_kid');
  for (const k of ['seq', 'iat', 'exp']) if (!Number.isSafeInteger(env[k]) || env[k] < 0) bad(`bad_${k}`);
  if (env.exp <= env.iat) bad('bad_exp');
  if (typeof env.sig !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(env.sig)) bad('bad_sig');
}

export function signingInput(env) {
  const { sig: _sig, ...rest } = env;
  return utf8(`${PROTOCOL}/${env.kind}\n${canon(rest)}`);
}

// Returns the canonical text of the signed envelope (this exact text is what travels and is stored).
export async function signEnvelope(privateKey, fields) {
  const env = { v: 1, ...fields };
  const sig = await sign(privateKey, signingInput(env));
  return canon({ ...env, sig });
}

export function verifyEnvelopeSignature(env, publicKey) {
  return verify(publicKey, env.sig, signingInput(env));
}

// ---------- HTTP request signing (GET endpoints and non-envelope POSTs) ----------

export function requestSigningInput(method, pathQuery, ts, bodyHashHex) {
  return utf8(`${PROTOCOL}/http\n${method.toUpperCase()}\n${pathQuery}\n${ts}\n${bodyHashHex}`);
}

export async function signRequest(privateKey, kid, method, pathQuery, bodyText = '', ts = Math.floor(Date.now() / 1000)) {
  const input = requestSigningInput(method, pathQuery, ts, await sha256Hex(bodyText));
  return { 'x-sl-kid': kid, 'x-sl-ts': String(ts), 'x-sl-sig': await sign(privateKey, input) };
}

export async function verifyRequestSignature(publicKey, method, pathQuery, ts, bodyText, sigB64u) {
  const input = requestSigningInput(method, pathQuery, ts, await sha256Hex(bodyText));
  return verify(publicKey, sigB64u, input);
}

// ---------- WebSocket hello ----------

export const wsHelloInput = (challenge, ts) => utf8(`${PROTOCOL}/ws\n${challenge}\n${ts}`);
export const signWsHello = async (privateKey, challenge, ts) => sign(privateKey, wsHelloInput(challenge, ts));
export const verifyWsHello = (publicKey, challenge, ts, sigB64u) => verify(publicKey, sigB64u, wsHelloInput(challenge, ts));

// ---------- pairing ----------

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';

export function generatePairingCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}
export const pairingCodeHash = (code) => sha256Hex(`PAIR1${code}`);

// Short Authentication String: both sides display it, the human compares.
export async function sasCode(deviceKid, reviewerKid, code) {
  const h = await sha256(`SAS1${deviceKid}${reviewerKid}${code}`);
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  return String(n % 1000000).padStart(6, '0');
}
