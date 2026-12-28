import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemoryStore } from '../../relay/src/memory-store.js';
import { createRelay } from '../../relay/src/relay-core.js';
import { RelayClient } from '../src/client.js';
import { generateKeyPair, newWorkspaceId, sasCode } from '../src/protocol.js';
import { initBridge, openBridge, pairDevice } from '../src/setup.js';

const here = fileURLToPath(new URL('.', import.meta.url));
export const SKILL_SCRIPTS = resolve(here, '../../skills/ai-supervisor/scripts');

export function inProcessRelay(now) {
  const store = new MemoryStore();
  const relay = createRelay({ store, env: { INVITE_TOKEN: 'inv' }, now });
  const control = { down: false };
  const transport = async (method, pathQuery, headers, body) => {
    if (control.down) throw new TypeError('network down');
    const req = new Request('http://relay.test' + pathQuery, { method, headers, body: method === 'GET' ? undefined : body });
    const res = await relay.handle(req, pathQuery.split('/')[2]);
    return { status: res.status, text: await res.text(), headers: res.headers };
  };
  return { store, relay, transport, control };
}

export async function pairWithReviewer({ bridge, trust, reviewer }) {
  let reviewerSas;
  const r = await pairDevice({
    bridge, trust, pollMs: 20, timeoutS: 20,
    onCode: async (code) => {
      assert200(await reviewer.pairAccept(code, 'phone'));
      reviewerSas = await sasCode(bridge.deviceKey.kid, reviewer.keypair.kid, code);
    },
    ask: async () => reviewerSas,
  });
  return r;
}
function assert200(r) {
  if (r.status !== 200) throw new Error(`pairAccept failed: ${r.status} ${r.text}`);
}

export async function makeEnv({ isolation = 'L0', now, transport, relayUrl = 'https://relay.test', ws, invite = 'inv', bridgeOpts = {}, pair = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'slb-'));
  const sim = transport ? null : inProcessRelay(now);
  const tr = transport ?? sim.transport;
  const stateDir = join(root, 'state');
  const contractDir = join(root, 'shared');
  const configPath = join(root, 'config.json');
  const cfg = await initBridge({
    relay: relayUrl, invite, label: 'ai-laptop', configPath, stateDir, contractDir, isolation, ws: ws ?? (transport ? undefined : newWorkspaceId()),
    allowInsecureLocalhost: relayUrl.startsWith('http://'), transport: tr, now,
  });
  const opened = await openBridge({ configPath, cfg, transport: tr, now, log: () => {} });
  Object.assign(opened.bridge, bridgeOpts);
  await opened.bridge.init();
  const reviewer = new RelayClient({ ws: cfg.ws, keypair: await generateKeyPair(), transport: tr, now });
  if (pair) await pairWithReviewer({ bridge: opened.bridge, trust: opened.trust, reviewer });
  return { root, cfg, configPath, contractDir, stateDir, sim, transport: tr, reviewer, ...opened };
}

// Drives the bridge in the background like the production loop would.
export function startPump(bridge, ms = 30) {
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      try {
        await bridge.step({ receive: true });
      } catch {
        /* transient errors are retried on the next pass */
      }
      await new Promise((r) => setTimeout(r, ms));
    }
  })();
  return async () => {
    stop = true;
    await loop;
  };
}

// Runs one skill script as the agent would: a separate process that only touches local files.
export function runScript(contractDir, name, args = [], input) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(SKILL_SCRIPTS, name), ...args, '--dir', contractDir], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => {
      const last = (t) => (t.trim() ? JSON.parse(t.trim().split('\n').pop()) : null);
      done({ code, out: last(out), err: last(err) });
    });
    child.stdin.end(input ?? '');
  });
}

export const review = (o = {}) => ({
  task_id: 'T-1', title: 'Add login form', mode: 'PARALLEL', run_id: 'run-1', attempt: 1,
  summary: 'Implemented and tested', tests: { passed: 12, failed: 0, skipped: 1, duration_s: 31 },
  artifacts: [{ name: 'diff.patch', sha256: 'a'.repeat(64), size: 1200 }], context_hash: 'b'.repeat(64),
  agent: { name: 'claude-code', version: '2.0', kind: 'claude-code' }, ...o,
});
export const seqReview = (task_id, position, o = {}) => review({ task_id, mode: 'SEQUENTIAL', chain_id: 'C1', position, run_id: `run-${task_id}-1`, ...o });
export const decide = (rb, o = {}) => ({
  task_id: rb.task_id, run_id: rb.run_id, attempt: rb.attempt, decision: 'ACCEPT',
  reviewed: { context_hash: rb.context_hash, artifacts_sha256: rb.artifacts.map((a) => a.sha256) }, ...o,
});

export async function eventually(fn, ms = 8000, step = 40) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, step));
  }
  throw new Error(`condition not met in ${ms} ms${last instanceof Error ? `: ${last.message}` : ''}`);
}
export const drained = (bridge) => eventually(() => bridge.sendq.length === 0);
