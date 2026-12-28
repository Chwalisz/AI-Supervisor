import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as skill from '../../skills/ai-supervisor/scripts/lib.mjs';
import { canon, thumbprint, validateBody } from '../src/protocol.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const SKILL_DIR = resolve(here, '../../skills/ai-supervisor');
const V = JSON.parse(readFileSync(resolve(here, '../../relay/vectors/protocol-v1.json'), 'utf8'));

function rnd(n) {
  return Math.floor(Math.random() * n);
}
function randomString() {
  const pool = ['a', 'Z', '0', ' ', '"', '\\', '\n', '\t', '\u0001', '\u007f', '\u2028', 'é', '漢', '😀', '\ud800', '/'];
  return Array.from({ length: rnd(12) }, () => pool[rnd(pool.length)]).join('');
}
function randomValue(depth = 0) {
  const k = rnd(depth > 2 ? 3 : 5);
  if (k === 0) return randomString();
  if (k === 1) return rnd(2_000_000) - 1_000_000;
  if (k === 2) return Math.random() < 0.5;
  if (k === 3) return Array.from({ length: rnd(4) }, () => randomValue(depth + 1));
  return Object.fromEntries(Array.from({ length: rnd(4) }, () => [randomString(), randomValue(depth + 1)]));
}

test('skill canonical JSON equals the protocol implementation (vectors and 1000 random values)', () => {
  for (const c of V.canon) assert.equal(skill.canon(JSON.parse(c.input_json)), c.canonical);
  for (let i = 0; i < 1000; i++) {
    const v = randomValue();
    assert.equal(skill.canon(v), canon(v));
  }
});

test('skill thumbprints equal the protocol implementation', async () => {
  for (const t of V.thumbprints) assert.equal(await skill.thumbprint(t.jwk), t.kid);
  assert.equal(await skill.thumbprint(V.keys.device.public_jwk), await thumbprint(V.keys.device.public_jwk));
});

test('skill verifies reviewer envelopes exactly like the vectors say', async () => {
  const trust = { ws: V.ws, keys: [{ kid: V.keys.reviewer.kid, jwk: V.keys.reviewer.public_jwk }] };
  const byName = Object.fromEntries(V.envelopes.map((e) => [e.name, e]));
  const good = byName['valid reviewer decision'];
  assert.equal((await skill.openReviewerEnvelope(good.text, { trust, now: good.verify_at })).ok, true);
  assert.equal((await skill.openReviewerEnvelope(good.text, { trust, now: good.verify_at + 90000 })).code, 'expired');
  assert.equal((await skill.openReviewerEnvelope(byName['decision flipped to ACCEPT'].text, { trust, now: good.verify_at })).code, 'bad_signature');
  // device-signed messages are never accepted as decisions
  assert.equal((await skill.openReviewerEnvelope(byName['valid device review request'].text, { trust, now: good.verify_at })).ok, false);
  // wrong workspace, revoked key, no trust file
  assert.equal((await skill.openReviewerEnvelope(good.text, { trust: { ...trust, ws: 'x'.repeat(22) }, now: good.verify_at })).code, 'ws_mismatch');
  assert.equal((await skill.openReviewerEnvelope(good.text, { trust: { ...trust, keys: [{ ...trust.keys[0], revoked: true }] }, now: good.verify_at })).code, 'untrusted_key');
  assert.equal((await skill.openReviewerEnvelope(good.text, { trust: null, now: good.verify_at })).code, 'ws_mismatch');
  assert.equal((await skill.openReviewerEnvelope(good.text.replace('{"body"', '{ "body"'), { trust, now: good.verify_at })).code, 'not_canonical');
});

test('skill input validation agrees with the protocol schema on mutated review requests', () => {
  const base = {
    task_id: 'T-1', title: 'Add login form', mode: 'SEQUENTIAL', chain_id: 'C1', position: 1, run_id: 'run-1', attempt: 1, summary: 's',
    tests: { passed: 1, failed: 0, skipped: 0, duration_s: 1 }, artifacts: [{ name: 'a', sha256: 'a'.repeat(64), size: 1 }],
    context_hash: 'b'.repeat(64), agent: { name: 'x', version: '1', kind: 'script' },
  };
  const protocolOk = (b) => {
    try {
      validateBody('task.review_requested', b);
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(skill.validateReviewBody(base), null);
  assert.equal(protocolOk(base), true);
  const wrong = [undefined, 'x', 1.5, -1, 10 ** 12, [], {}, '../x', 'a b', '', 'z'.repeat(300), true];
  let checked = 0;
  for (const key of Object.keys(base)) {
    for (const w of wrong) {
      const b = { ...base, [key]: w };
      if (w === undefined) delete b[key];
      assert.equal(skill.validateReviewBody(b) === null, protocolOk(b), `${key} = ${JSON.stringify(w)}`);
      checked++;
    }
    const withExtra = { ...base, extra: 1 };
    assert.equal(skill.validateReviewBody(withExtra) === null, protocolOk(withExtra));
  }
  for (const m of [{ mode: 'PARALLEL' }, { chain_id: undefined }, { position: undefined }, { mode: 'PARALLEL', chain_id: undefined, position: undefined }]) {
    const b = { ...base, ...m };
    for (const k of Object.keys(m)) if (m[k] === undefined) delete b[k];
    assert.equal(skill.validateReviewBody(b) === null, protocolOk(b), JSON.stringify(m));
  }
  assert.ok(checked > 100);
});

test('skill folder hygiene: only text files, no network, environment, processes, dynamic code or template literals', () => {
  const files = [];
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(SKILL_DIR);
  assert.ok(files.length >= 9);
  const forbidden = [/\bfetch\s*\(/, /process\.env/, /child_process/, /\beval\s*\(/, /new Function/, /\bimport\s*\(/, /https?:\/\//, /\bXMLHttpRequest\b/, /node:(net|http|https|dns|tls|dgram|worker_threads|vm|cluster)/, /`/, /\bexecSync|spawnSync|execFile/];
  for (const f of files) {
    assert.ok(/\.(mjs|md|yaml)$/.test(f), `unexpected file type: ${f}`);
    assert.ok(statSync(f).size < 16384, `file too large: ${f}`);
    const text = readFileSync(f, 'utf8');
    if (f.endsWith('.mjs')) for (const re of forbidden) assert.ok(!re.test(text), `${f} matches ${re}`);
    assert.ok(!/<!--/.test(text) && !/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/.test(text), `${f} holds hidden markup or invisible characters`);
  }
});

const scanner = spawnSync('skillspector', ['--version'], { encoding: 'utf8' });
test('SkillSpector gate: score 0, SAFE and complete coverage', { skip: scanner.status !== 0 && 'skillspector is not installed' }, () => {
  const r = spawnSync('skillspector', ['scan', SKILL_DIR, '--no-llm', '--fail-on-findings', '--fail-on-incomplete', '--min-coverage', '100', '--format', 'json', '--output', '/tmp/skillspector-gate.json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const rep = JSON.parse(readFileSync('/tmp/skillspector-gate.json', 'utf8'));
  assert.deepEqual([rep.risk_assessment.score, rep.risk_assessment.recommendation, rep.analysis_completeness.coverage_percent], [0, 'SAFE', 100]);
});

test('skill: request files stay readable for the bridge account (group) even when the agent runs with umask 077', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slumask-'));
  mkdirSync(join(dir, 'outbox'), { recursive: true });
  const script = join(SKILL_DIR, 'scripts', 'chain.mjs');
  const input = JSON.stringify({ chain_id: 'C1', tasks: [{ task_id: 'T-1', title: 'a' }] });
  spawnSync('sh', ['-c', 'umask 077; node "$0" - --dir "$1" --wait 1', script, dir], { input, encoding: 'utf8' });
  const files = readdirSync(join(dir, 'outbox')).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  assert.equal(statSync(join(dir, 'outbox', files[0])).mode & 0o777, 0o640); // 0600 would hide the request from the bridge
});
