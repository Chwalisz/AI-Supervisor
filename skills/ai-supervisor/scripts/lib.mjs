// Shared helpers for the AI-Supervisor skill scripts.
// Local files only: no network, no environment access, no child processes.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { webcrypto } from 'node:crypto';

const subtle = webcrypto.subtle;
const MAX_FILE_BYTES = 262144;

export const EXIT = { OK: 0, USAGE: 2, TIMEOUT: 3, VERIFY: 4, EXPIRED: 5, BLOCKED: 6, HALTED: 7, DONE: 8, DEGRADED: 10, OFFLINE: 20 };

export function fail(code, error, detail) {
  process.stderr.write(JSON.stringify({ ok: false, error, ...(detail === undefined ? {} : { detail }) }) + '\n');
  process.exit(code);
}
export const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
// Blocking sleep for short polling loops (the scripts are single-purpose command line tools).
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function parseArgs(argv, { positional = 0, flags = {} } = {}) {
  const res = { positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-' || !a.startsWith('--')) {
      res.positional.push(a);
      continue;
    }
    const name = a.slice(2);
    if (!Object.hasOwn(flags, name)) fail(EXIT.USAGE, 'unknown_option', a);
    const val = argv[++i];
    if (val === undefined) fail(EXIT.USAGE, 'missing_value', a);
    if (flags[name] === 'number') {
      if (!/^\d{1,9}$/.test(val)) fail(EXIT.USAGE, 'bad_number', a);
      res[name] = Number(val);
    } else {
      res[name] = val;
    }
  }
  if (res.positional.length !== positional) fail(EXIT.USAGE, 'bad_arguments', 'expected ' + positional + ' positional argument(s)');
  return res;
}

export function contractDir(args) {
  const dir = resolve(args.dir ?? '.supervisor');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) fail(EXIT.USAGE, 'contract_dir_missing', dir);
  return dir;
}

export function readJsonFile(path) {
  if (statSync(path).size > MAX_FILE_BYTES) throw new Error('file_too_large');
  return JSON.parse(readFileSync(path, 'utf8'));
}
export function readInput(source) {
  try {
    const text = source === '-' ? readFileSync(0, 'utf8') : (statSync(resolve(source)).size <= MAX_FILE_BYTES ? readFileSync(resolve(source), 'utf8') : null);
    if (text === null) return fail(EXIT.USAGE, 'file_too_large');
    return JSON.parse(text);
  } catch {
    return fail(EXIT.USAGE, 'unreadable_input', 'expected a JSON file or - for stdin');
  }
}
export const maybeReadJson = (path) => {
  try {
    return existsSync(path) ? readJsonFile(path) : null;
  } catch {
    return null;
  }
};

export function newFileId() {
  const rnd = [...webcrypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return (Date.now().toString(36).padStart(9, '0')) + '-' + rnd;
}

// ---------- canonical JSON and base64url (must match the protocol library; see vectors) ----------

export function canon(v) {
  switch (typeof v) {
    case 'string': return JSON.stringify(v);
    case 'boolean': return v ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(v)) throw new Error('canon_number');
      return String(v);
    case 'object':
      if (v === null) throw new Error('canon_null');
      if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
      return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
    default: throw new Error('canon_type');
  }
}

function b64uDecode(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('bad_base64url');
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
}
const b64uEncode = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function thumbprint(jwk) {
  const raw = new TextEncoder().encode('{"crv":"P-256","kty":"EC","x":"' + jwk.x + '","y":"' + jwk.y + '"}');
  return b64uEncode(new Uint8Array(await subtle.digest('SHA-256', raw)));
}

// ---------- body validation (same rules as the protocol library) ----------

const ID = { t: 's', min: 1, max: 128, pattern: /^[A-Za-z0-9_.-]+$/ };
const HEX = { t: 's', min: 64, max: 64, pattern: /^[0-9a-f]{64}$/ };
const s = (min, max) => ({ t: 's', min, max });
const i = (min, max) => ({ t: 'i', min, max });
const e = (...v) => ({ t: 'e', v });
const o = (props) => ({ t: 'o', props });
const a = (items, max) => ({ t: 'a', items, max });
const opt = (x) => ({ ...x, opt: true });

function validateNode(sch, v, path, errs) {
  const bad = () => errs.push(path);
  switch (sch.t) {
    case 's':
      if (typeof v !== 'string' || v.length < sch.min || v.length > sch.max || (sch.pattern && !sch.pattern.test(v))) bad();
      return;
    case 'i':
      if (!Number.isSafeInteger(v) || v < sch.min || v > sch.max) bad();
      return;
    case 'e':
      if (!sch.v.includes(v)) bad();
      return;
    case 'a':
      if (!Array.isArray(v) || v.length > sch.max) return bad();
      v.forEach((x, k) => validateNode(sch.items, x, path + '[' + k + ']', errs));
      return;
    case 'o':
      if (v === null || typeof v !== 'object' || Array.isArray(v)) return bad();
      for (const k of Object.keys(v)) if (!Object.hasOwn(sch.props, k)) errs.push(path + '.' + k + ' (unknown field)');
      for (const [k, sub] of Object.entries(sch.props)) {
        if (!Object.hasOwn(v, k)) {
          if (!sub.opt) errs.push(path + '.' + k + ' (missing)');
          continue;
        }
        validateNode(sub, v[k], path + '.' + k, errs);
      }
  }
}

const REVIEW = o({
  task_id: ID, title: s(1, 200), mode: e('SEQUENTIAL', 'PARALLEL'), chain_id: opt(ID), position: opt(i(1, 100000)),
  run_id: ID, attempt: i(1, 100), summary: s(0, 2000),
  tests: o({ passed: i(0, 1e6), failed: i(0, 1e6), skipped: i(0, 1e6), duration_s: i(0, 1e7) }),
  artifacts: a(o({ name: s(1, 100), sha256: HEX, size: i(0, Number.MAX_SAFE_INTEGER) }), 20),
  context_hash: HEX, resource_key: opt(s(1, 128)), base_version: opt(s(1, 128)),
  agent: o({ name: s(1, 40), version: s(1, 40), kind: e('claude-code', 'other-agent', 'local-llm', 'script') }),
  risk: opt(e('low', 'medium', 'high')), ttl_s: opt(i(60, 2592000)),
});
const DECISION = o({
  task_id: ID, run_id: ID, attempt: i(1, 100), decision: e('ACCEPT', 'REJECT', 'MODIFY'),
  reviewed: o({ context_hash: HEX, artifacts_sha256: a(HEX, 20) }), comment: opt(s(1, 2000)),
  context_item: opt(o({ type: e('text'), text: s(1, 4000) })), deploy: opt(e('none', 'stage', 'prod')),
  chain_action: opt(e('halt', 'skip', 'abort')),
});
const CHAIN_ACTION = o({ chain_id: ID, action: e('skip', 'abort') });
const CHAIN_DEFINE = o({ chain_id: ID, tasks: a(o({ task_id: ID, title: s(1, 200) }), 50) });
const PROGRESS = o({ task_id: ID, state: e('RUNNING', 'ERROR'), note: opt(s(1, 200)) });

const collectErrors = (sch, v) => {
  const errs = [];
  validateNode(sch, v, 'body', errs);
  return errs;
};
export function validateReviewBody(b) {
  const errs = collectErrors(REVIEW, b);
  if (!errs.length) {
    if (b.mode === 'SEQUENTIAL' && !(b.chain_id && b.position)) errs.push('body.chain_id/position (required for SEQUENTIAL)');
    if (b.mode === 'PARALLEL' && (b.chain_id || b.position)) errs.push('body.chain_id/position (not allowed for PARALLEL)');
  }
  return errs.length ? errs : null;
}
export function validateChainDefine(b) {
  const errs = collectErrors(CHAIN_DEFINE, b);
  if (!errs.length && new Set(b.tasks.map((t) => t.task_id)).size !== b.tasks.length) errs.push('body.tasks (duplicate task_id)');
  if (!errs.length && b.tasks.length < 1) errs.push('body.tasks (empty)');
  return errs.length ? errs : null;
}
export function validateProgress(b) {
  const errs = collectErrors(PROGRESS, b);
  return errs.length ? errs : null;
}
export const isId = (v) => typeof v === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(v);

// ---------- verification of reviewer envelopes ----------

const ENVELOPE_KEYS = ['body', 'exp', 'iat', 'kid', 'kind', 'seq', 'sig', 'v', 'ws'];

export async function openReviewerEnvelope(text, { trust, view, now = Math.floor(Date.now() / 1000) }) {
  const bad = (code) => ({ ok: false, code });
  let env;
  try {
    env = JSON.parse(text);
    if (canon(env) !== text) return bad('not_canonical');
  } catch {
    return bad('not_canonical');
  }
  if (!env || Object.keys(env).sort().join() !== ENVELOPE_KEYS.join() || env.v !== 1) return bad('bad_envelope');
  if (!['task.decision', 'chain.action'].includes(env.kind)) return bad('unexpected_kind');
  if (!trust || env.ws !== trust.ws) return bad('ws_mismatch');
  const key = (trust.keys ?? []).find((k) => k.kid === env.kid && !k.revoked);
  if (!key) return bad('untrusted_key');
  if (typeof key.jwk?.x !== 'string' || (await thumbprint(key.jwk)) !== env.kid) return bad('trust_file_inconsistent');
  const { sig, ...rest } = env;
  let valid = false;
  try {
    const pub = await subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: key.jwk.x, y: key.jwk.y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const sigBytes = b64uDecode(sig);
    valid = sigBytes.length === 64 && (await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sigBytes, new TextEncoder().encode('supervisor-link/v1/' + env.kind + '\n' + canon(rest))));
  } catch {
    valid = false;
  }
  if (!valid) return bad('bad_signature');
  if (!Number.isSafeInteger(env.iat) || env.iat > now + 120) return bad('iat_future');
  if (!Number.isSafeInteger(env.exp) || env.exp <= now) return bad('expired');
  const errs = collectErrors(env.kind === 'task.decision' ? DECISION : CHAIN_ACTION, env.body);
  if (errs.length) return bad('bad_body');
  if (env.kind === 'task.decision') {
    const b = env.body;
    if ((b.decision === 'MODIFY') !== Boolean(b.context_item) || (b.decision !== 'ACCEPT' && b.deploy) || (b.decision !== 'REJECT' && b.chain_action) || (b.decision !== 'ACCEPT' && !b.comment)) {
      return bad('bad_body');
    }
    // The decision must refer to exactly what the bridge sent for review.
    const runInfo = view?.tasks?.[b.task_id]?.runs?.[b.run_id];
    if (runInfo) {
      const given = [...b.reviewed.artifacts_sha256].sort().join();
      if (runInfo.context_hash !== b.reviewed.context_hash || [...runInfo.artifacts_sha256].sort().join() !== given) return bad('review_binding_mismatch');
    }
  }
  return { ok: true, env };
}

export const paths = (dir) => ({
  outbox: join(dir, 'outbox'),
  inbox: join(dir, 'inbox'),
  view: join(dir, 'state', 'ledger-view.json'),
  heartbeat: join(dir, 'state', 'heartbeat.json'),
  transport: join(dir, 'state', 'transport.json'),
  trust: join(dir, 'trust', 'reviewer.pub.json'),
});
