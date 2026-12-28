// Bridge engine: turns agent requests into signed envelopes, verifies reviewer decisions,
// keeps the ledger and the chain gate, and publishes read-only views for the agent.

import { readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  KINDS, ProtocolError, checkEnvelopeShape, importPublicKey, parseCanonical, sha256Hex, validateBody, verifyEnvelopeSignature,
} from './protocol.js';
import { BRIDGE_VERSION } from './config.js';
import { ensureDir, readJson, writeAtomic, writeJsonAtomic } from './fsutil.js';
import { connectWs } from './link.js';
import { runDoctor, writeReport } from './doctor.js';

class Reject extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail ?? null;
  }
}
const reject = (code, detail) => {
  throw new Reject(code, detail);
};

const ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const DOWN_KINDS = new Set(['task.decision', 'chain.action', 'key.revoke', 'selftest.reviewer_ping']);
const MAX_OUTBOX_FILE = 262144;
const FINAL = (t) => t.state === 'ACCEPTED' || t.skipped;

function validateChainDefine(b) {
  if (!b || typeof b !== 'object' || Object.keys(b).sort().join() !== 'chain_id,tasks' || !ID_RE.test(b.chain_id)) reject('invalid_chain');
  if (!Array.isArray(b.tasks) || b.tasks.length < 1 || b.tasks.length > 50) reject('invalid_chain', 'tasks must hold 1 to 50 entries');
  for (const t of b.tasks) {
    if (!t || Object.keys(t).sort().join() !== 'task_id,title' || !ID_RE.test(t.task_id) || typeof t.title !== 'string' || t.title.length < 1 || t.title.length > 200) reject('invalid_chain');
  }
  if (new Set(b.tasks.map((t) => t.task_id)).size !== b.tasks.length) reject('invalid_chain', 'duplicate task_id');
}
function validateProgress(b) {
  if (!b || typeof b !== 'object' || !ID_RE.test(b.task_id) || !['RUNNING', 'ERROR'].includes(b.state)) reject('invalid_progress');
  if (Object.keys(b).some((k) => !['task_id', 'state', 'note'].includes(k)) || (b.note !== undefined && (typeof b.note !== 'string' || b.note.length < 1 || b.note.length > 200))) reject('invalid_progress');
}

export class Bridge {
  constructor({ cfg, paths, deviceKey, trust, ledger, link, sendq, now = () => Math.floor(Date.now() / 1000), log = () => {}, WebSocketImpl = globalThis.WebSocket, wsBackoffMs = 2000, longPollWindowMs = 600000 }) {
    Object.assign(this, { cfg, p: paths, deviceKey, trust, ledger, link, sendq, now, log, WebSocketImpl, wsBackoffMs, longPollWindowMs });
    this.keyCache = new Map();
    this.lock = Promise.resolve();
    this.stopped = false;
    this.stopSignal = new Promise((r) => {
      this.stopResolve = r;
    });
    this.lastEchoAt = null;
    this.lastEchoNonce = null;
    this.plan = null;
    this.lastSelfTest = 0;
    this.selfTestRunning = false;
  }

  // ---------- startup ----------

  async init() {
    const { cfg, p } = this;
    const shared = cfg.isolation === 'L0' ? 0o755 : 0o750;
    const open = cfg.isolation === 'L0' ? 0o755 : 0o2770; // setgid: files created by the agent keep the shared group
    for (const [d, m] of [[p.inbox, shared], [p.sharedState, shared], [p.sharedTrust, shared], [p.outbox, open], [join(p.outbox, 'done'), open], [join(p.outbox, 'rejected'), open]]) ensureDir(d, m);
    await this.ledger.load();
    this.link.client.seq = Math.max(readJson(p.seqFile)?.seq ?? 0, this.sendq.maxSeq(), this.link.client.seq);
    this.saveSeq();
    await this.reconcile();
    this.writeViews();
  }

  saveSeq() {
    writeJsonAtomic(this.p.seqFile, { seq: this.link.client.seq }, 0o600);
  }
  cursor() {
    return readJson(this.p.cursorFile)?.cursor ?? 0;
  }
  saveCursor(id) {
    if (id > this.cursor()) writeJsonAtomic(this.p.cursorFile, { cursor: id }, 0o600);
  }

  // ---------- envelopes ----------

  makeEnvelope(kind, body, { ttl, replaceKey } = {}) {
    const p = this.lock.then(async () => {
      const text = await this.link.client.envelope(kind, body, { ttl });
      this.saveSeq(); // the counter is persisted before the envelope can leave the machine
      this.sendq.enqueue(text, replaceKey ?? null);
      return text;
    });
    this.lock = p.catch(() => {});
    return p;
  }
  emitStatus(task_id, state, { run_id, note } = {}) {
    return this.makeEnvelope('task.status', { task_id, state, ...(run_id ? { run_id } : {}), ...(note ? { note } : {}) });
  }

  // Only one flush at a time: two concurrent flushes would both acknowledge the same batch.
  flush() {
    this.flushing ??= this.flushOnce().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  async flushOnce() {
    let sent = 0;
    while (this.sendq.length) {
      const batch = this.sendq.peek(20);
      let results;
      try {
        results = await this.link.post(batch.map((i) => i.text));
      } catch (e) {
        this.lastError = e;
        this.log('send failed', e.message);
        return sent;
      }
      if (!Array.isArray(results) || results.length !== batch.length) return sent;
      for (const r of results) if (r.status === 'rejected') await this.ledger.append('audit', { kind: 'relay.rejected', reason: r.reason, seq: r.seq ?? null });
      this.sendq.ack(batch.length);
      sent += batch.length;
    }
    return sent;
  }

  // ---------- chain logic ----------

  chainTasks(chain) {
    return chain.tasks.map((id) => this.ledger.state.tasks[id]);
  }
  async setState(task_id, state, { note, run_id, skipped, emit = true } = {}) {
    await this.ledger.append('task.state', { task_id, state, skipped: skipped || undefined });
    if (emit) await this.emitStatus(task_id, state, { note, run_id });
  }
  async advanceChain(chain) {
    const next = this.chainTasks(chain).find((t) => !FINAL(t));
    if (!next) return this.ledger.append('chain.status', { chain_id: chain.chain_id, status: 'DONE', reason: null });
    if (next.state === 'BLOCKED' || next.state === 'HALTED') await this.setState(next.task_id, 'QUEUED');
    return null;
  }
  async haltChain(chain, reason) {
    await this.ledger.append('chain.status', { chain_id: chain.chain_id, status: 'HALTED', reason });
    for (const t of this.chainTasks(chain)) if (t.state === 'BLOCKED') await this.setState(t.task_id, 'HALTED');
  }
  async abortChain(chain) {
    await this.ledger.append('chain.status', { chain_id: chain.chain_id, status: 'ABORTED', reason: 'aborted_by_reviewer' });
    for (const t of this.chainTasks(chain)) {
      if (!FINAL(t) && t.state !== 'REJECTED') await this.setState(t.task_id, 'SUPERSEDED', { note: 'chain_aborted' });
    }
  }
  // Repairs a chain after a crash between two ledger events.
  async reconcile() {
    for (const chain of Object.values(this.ledger.state.chains)) {
      if (chain.status !== 'OPEN') continue;
      const next = this.chainTasks(chain).find((t) => !FINAL(t));
      if (next?.state === 'BLOCKED') await this.setState(next.task_id, 'QUEUED');
    }
  }

  // ---------- outbox (agent to bridge) ----------

  async processOutboxOnce() {
    const files = readdirSync(this.p.outbox).filter((f) => f.endsWith('.json')).sort();
    for (const f of files) {
      const full = join(this.p.outbox, f);
      const id = f.slice(0, -5);
      let res = {};
      try {
        const st = statSync(full);
        if (!st.isFile() || st.size > MAX_OUTBOX_FILE) reject('bad_file');
        res = await this.handleOutbox(JSON.parse(readFileSync(full, 'utf8')));
      } catch (e) {
        res = { error: e instanceof Reject || e instanceof ProtocolError ? e.code : 'internal', detail: e.detail ?? (e instanceof Reject || e instanceof ProtocolError ? null : e.message) };
        if (res.error === 'internal') this.log('outbox error', e.message);
      }
      if (res.error) {
        writeJsonAtomic(join(this.p.outbox, 'rejected', `${id}.json`), res, this.cfg.file_mode);
        unlinkSync(full);
        await this.ledger.append('audit', { kind: 'outbox.rejected', id, error: res.error });
      } else {
        renameSync(full, join(this.p.outbox, 'done', f));
      }
    }
    if (files.length) this.writeViews();
    return files.length;
  }

  async handleOutbox(msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.body !== 'object') reject('bad_message');
    if (msg.type === 'chain_define') return this.defineChain(msg.body);
    if (msg.type === 'review_request') return this.requestReview(msg.body);
    if (msg.type === 'progress') return this.progress(msg.body);
    return reject('unknown_message_type');
  }

  async defineChain(b) {
    validateChainDefine(b);
    const S = this.ledger.state;
    if (S.chains[b.chain_id]) reject('chain_exists');
    for (const t of b.tasks) if (S.tasks[t.task_id]) reject('task_exists', t.task_id);
    await this.ledger.append('chain.defined', b);
    for (const [i, t] of b.tasks.entries()) await this.emitStatus(t.task_id, i === 0 ? 'QUEUED' : 'BLOCKED');
    return {};
  }

  // The chain gate: a sequential task may be reported only when every earlier task is accepted or skipped.
  checkGate(task, chain, taskId) {
    if (!chain) reject('unknown_chain');
    if (chain.status !== 'OPEN') reject('chain_not_open', chain.status);
    const idx = chain.tasks.indexOf(taskId);
    if (idx < 0) reject('task_not_in_chain');
    if (!task || !['QUEUED', 'RUNNING'].includes(task.state)) reject('task_not_ready', task?.state);
    if (this.chainTasks(chain).slice(0, idx).some((t) => !FINAL(t))) reject('chain_blocked');
  }

  async requestReview(b) {
    validateBody('task.review_requested', b);
    const S = this.ledger.state;
    const task = S.tasks[b.task_id];
    if (b.mode === 'SEQUENTIAL') {
      const chain = S.chains[b.chain_id];
      this.checkGate(task, chain, b.task_id);
      if (task.position !== b.position) reject('position_mismatch');
    } else {
      if (task?.chain_id) reject('task_belongs_to_chain');
      if (task && !['QUEUED', 'RUNNING', 'ERROR'].includes(task.state)) reject('task_not_ready', task.state);
    }
    if (b.attempt !== (task?.attempt ?? 0) + 1) reject('attempt_out_of_order', `expected ${(task?.attempt ?? 0) + 1}`);
    if (task?.runs[b.run_id]) reject('run_exists');
    await this.ledger.append('review.requested', {
      task_id: b.task_id, run_id: b.run_id, attempt: b.attempt, mode: b.mode, chain_id: b.chain_id, position: b.position, title: b.title,
      summary: b.summary, tests: b.tests, context_hash: b.context_hash, artifacts_sha256: b.artifacts.map((a) => a.sha256), resource_key: b.resource_key,
    });
    await this.makeEnvelope('task.review_requested', b, { ttl: Math.min(b.ttl_s ?? 604800, 604800) });
    return {};
  }

  async progress(b) {
    validateProgress(b);
    const S = this.ledger.state;
    const task = S.tasks[b.task_id];
    if (b.state === 'RUNNING') {
      if (task?.chain_id) this.checkGate(task, S.chains[task.chain_id], b.task_id);
      else if (task && !['QUEUED', 'RUNNING', 'ERROR'].includes(task.state)) reject('task_not_ready', task.state);
    } else if (!task) reject('unknown_task');
    await this.ledger.append('task.progress', { task_id: b.task_id, state: b.state });
    await this.emitStatus(b.task_id, b.state, { note: b.note });
    return {};
  }

  // ---------- decisions (relay to bridge) ----------

  async publicKeyFor(rec) {
    let k = this.keyCache.get(rec.kid);
    if (!k) this.keyCache.set(rec.kid, (k = await importPublicKey(rec.jwk)));
    return k;
  }

  async handleRelayItem(item) {
    try {
      await this.verifyAndApply(item);
    } catch (e) {
      if (!(e instanceof Reject || e instanceof ProtocolError)) throw e; // I/O problems: keep the cursor so the item is retried
      await this.ledger.append('audit', { kind: 'decision.rejected', reason: e.code, detail: e.detail ?? null, id: item.id });
    }
    this.saveCursor(item.id);
  }

  async verifyAndApply({ env: text, echo }) {
    const env = parseCanonical(text);
    checkEnvelopeShape(env);
    if (env.ws !== this.cfg.ws) reject('ws_mismatch');
    const t = this.now();
    if (env.iat > t + 120) reject('iat_future');
    if (env.exp <= t) reject('expired');
    validateBody(env.kind, env.body);

    if (echo) {
      if (env.kind !== 'selftest.ping' || env.kid !== this.deviceKey.kid) reject('bad_echo');
      if (!(await verifyEnvelopeSignature(env, await importPublicKey(this.deviceKey.jwk)))) reject('bad_signature');
      this.lastEchoAt = Date.now();
      this.lastEchoNonce = env.body.nonce;
      return;
    }
    if (!DOWN_KINDS.has(env.kind)) reject('unexpected_kind');
    const rec = this.trust.active(env.kid);
    if (!rec) reject('untrusted_key');
    if (!(await verifyEnvelopeSignature(env, await this.publicKeyFor(rec)))) reject('bad_signature');

    if (env.seq <= this.trust.lastSeq(env.kid)) {
      if (this.ledger.state.seen[`${env.kid}:${env.seq}`] && env.kind === 'task.decision') this.writeInbox(env, text); // redelivery after a crash
      return;
    }
    if (env.kind === 'task.decision') await this.applyDecision(env, text);
    else if (env.kind === 'chain.action') await this.applyChainAction(env, text);
    else if (env.kind === 'key.revoke') {
      this.trust.revoke(env.body.kid);
      this.keyCache.delete(env.body.kid);
      await this.ledger.append('audit', { kind: 'key.revoked', kid: env.body.kid, by: env.kid });
    }
    this.trust.setLastSeq(env.kid, env.seq);
    this.writeViews();
  }

  writeInbox(env, text) {
    const b = env.body;
    writeAtomic(join(this.p.inbox, `${b.task_id}.${b.run_id}.json`), text, this.cfg.file_mode);
  }

  async applyDecision(env, text) {
    const b = env.body;
    const S = this.ledger.state;
    const task = S.tasks[b.task_id];
    const run = task?.runs[b.run_id];
    if (S.seen[`${env.kid}:${env.seq}`]) return this.writeInbox(env, text);
    if (!run || run.state !== 'AWAITING_REVIEW') reject('not_awaiting_review');
    if (run.attempt !== b.attempt) reject('attempt_mismatch');
    if (run.context_hash !== b.reviewed.context_hash || [...run.artifacts_sha256].sort().join() !== [...b.reviewed.artifacts_sha256].sort().join()) reject('review_binding_mismatch');
    if (b.decision === 'ACCEPT' && run.tests.failed > 0 && !b.comment) reject('comment_required');

    await this.ledger.append('decision.applied', {
      task_id: b.task_id, run_id: b.run_id, attempt: b.attempt, decision: b.decision, kid: env.kid, seq: env.seq,
      comment: b.comment, context_item: b.context_item, deploy: b.deploy, chain_action: b.chain_action,
    });
    const chain = task.chain_id ? S.chains[task.chain_id] : null;

    if (b.decision === 'ACCEPT') {
      await this.emitStatus(b.task_id, 'ACCEPTED', { run_id: b.run_id });
      const counter = S.counters.release + 1;
      const d = new Date(this.now() * 1000);
      const version = `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${String(d.getUTCDate()).padStart(2, '0')}-${counter}`;
      const rel = { release_id: `rel-${counter}`, task_id: b.task_id, version, notes: (run.summary ?? '').slice(0, 2000), deploy: b.deploy ?? 'none', counter };
      await this.ledger.append('release.recorded', rel);
      await this.makeEnvelope('release.recorded', { task_id: rel.task_id, release_id: rel.release_id, version: rel.version, notes: rel.notes, deploy: rel.deploy });
      if (chain) await this.advanceChain(chain);
    } else if (b.decision === 'REJECT') {
      await this.emitStatus(b.task_id, 'REJECTED', { run_id: b.run_id });
      if (chain) {
        const action = b.chain_action ?? 'halt';
        if (action === 'halt') await this.haltChain(chain, `task_rejected:${b.task_id}`);
        else if (action === 'skip') {
          await this.setState(b.task_id, 'REJECTED', { skipped: true, emit: false });
          await this.advanceChain(chain);
        } else await this.abortChain(chain);
      }
    } else if (task.attempt >= this.cfg.max_attempts) {
      await this.setState(b.task_id, 'ERROR', { note: 'max_attempts_reached' });
      if (chain) await this.haltChain(chain, `max_attempts:${b.task_id}`);
    } else {
      await this.emitStatus(b.task_id, 'RUNNING', { run_id: b.run_id });
    }
    this.writeViews();
    this.writeInbox(env, text); // last: the agent sees a decision only after the views are consistent
  }

  async applyChainAction(env, text) {
    const b = env.body;
    const S = this.ledger.state;
    const chain = S.chains[b.chain_id];
    if (S.seen[`${env.kid}:${env.seq}`]) return;
    if (!chain || chain.status !== 'HALTED') reject('chain_not_halted');
    await this.ledger.append('chainaction.applied', { kid: env.kid, seq: env.seq, chain_id: b.chain_id, action: b.action });
    if (b.action === 'abort') await this.abortChain(chain);
    else {
      const culprit = this.chainTasks(chain).find((t) => t.state === 'REJECTED' && !t.skipped);
      if (culprit) await this.setState(culprit.task_id, 'REJECTED', { skipped: true, emit: false });
      await this.ledger.append('chain.status', { chain_id: chain.chain_id, status: 'OPEN', reason: null });
      for (const t of this.chainTasks(chain)) if (t.state === 'HALTED') await this.setState(t.task_id, 'BLOCKED');
      await this.advanceChain(chain);
    }
    writeAtomic(join(this.p.inbox, `chain.${b.chain_id}.${env.seq}.json`), text, this.cfg.file_mode);
  }

  // ---------- views and heartbeat ----------

  writeViews() {
    writeJsonAtomic(join(this.p.sharedState, 'ledger-view.json'), this.ledger.view(this.cfg.ws), 0o644);
    this.trust.exportShared(this.p.sharedTrust);
  }
  async heartbeat() {
    const body = {
      transport: this.transportCode(), latency_ms: Math.min(this.link.latencyMs, 600000), queue: Math.min(this.sendq.length, 1e6),
      bridge_version: BRIDGE_VERSION, isolation: this.cfg.isolation,
    };
    await this.makeEnvelope('device.heartbeat', body, { ttl: 3600, replaceKey: 'heartbeat' });
    writeJsonAtomic(join(this.p.sharedState, 'heartbeat.json'), { ts: this.now(), transport: body.transport, latency_ms: body.latency_ms, relay_ok: this.link.ok, bridge_version: BRIDGE_VERSION, isolation: this.cfg.isolation }, 0o644);
  }

  // ---------- loops ----------

  async pollOnce(wait = 0) {
    const r = await this.link.poll(this.cursor(), wait);
    for (const item of r.items) await this.handleRelayItem(item);
    return r.items.length;
  }

  // One deterministic pass; used by tests and by the periodic loop.
  async step({ receive = false } = {}) {
    await this.processOutboxOnce();
    await this.flush();
    if (receive) {
      try {
        await this.pollOnce(0);
      } catch (e) {
        this.log('poll failed', e.message);
      }
    }
  }

  loadPlan() {
    this.plan = readJson(join(this.p.sharedState, 'transport.json'));
    return this.plan;
  }
  transportCode() {
    const proxied = Boolean(this.plan?.proxy_active);
    return { ws: proxied ? 'T2' : 'T1', longpoll: proxied ? 'T4' : 'T3', shortpoll: 'T5' }[this.link.mode] ?? 'none';
  }
  tierFromPlan() {
    const c = this.plan?.chosen;
    return c === 'T5' ? 'shortpoll' : c === 'T3' || c === 'T4' ? 'longpoll' : 'ws';
  }

  // Receive tiers: ws, then longpoll, then shortpoll. A lower tier is left again after a while.
  async receiveLoop() {
    const pause = (ms) => Promise.race([new Promise((r) => setTimeout(r, ms)), this.stopSignal]);
    const params = () => this.plan?.params ?? {};
    let tier = this.tierFromPlan();
    let wsFails = 0;
    while (!this.stopped) {
      if (this.planChanged) {
        this.planChanged = false;
        tier = this.tierFromPlan();
        wsFails = 0;
      }
      this.tier = tier;
      this.log('receive tier', tier);
      if (tier === 'ws') {
        let s;
        try {
          s = connectWs({
            relayUrl: this.cfg.relay, ws: this.cfg.ws, keypair: this.deviceKey, getCursor: () => this.cursor(), log: this.log, WebSocketImpl: this.WebSocketImpl,
            pingS: params().ws_ping_s ?? 25,
            onItem: (item) => this.handleRelayItem(item).then(() => this.writeViews()),
            onReady: () => { this.link.mode = 'ws'; },
          });
        } catch (e) {
          wsFails += 1;
          await pause(Math.min(30000, this.wsBackoffMs * 2 ** wsFails));
          if (wsFails >= 3) tier = 'longpoll';
          continue;
        }
        this.session = s;
        let res;
        try {
          res = await Promise.race([s.done, this.stopSignal.then(() => ({ ready: false }))]);
        } catch (e) {
          res = { ready: false };
        }
        this.session = null;
        this.link.mode = 'longpoll';
        this.log('websocket session ended', JSON.stringify(res));
        wsFails = res.ready ? 0 : wsFails + 1;
        this.wsFailures = wsFails;
        if (wsFails >= 3) tier = 'longpoll';
        await pause(res.ready ? 1000 : Math.min(30000, this.wsBackoffMs * 2 ** wsFails));
        continue;
      }
      this.link.mode = tier;
      this.wsFailures = wsFails;
      const until = Date.now() + this.longPollWindowMs;
      let fails = 0;
      while (!this.stopped && !this.planChanged && Date.now() < until) {
        try {
          await Promise.race([this.pollOnce(tier === 'longpoll' ? params().longpoll_wait_s ?? 25 : 0), this.stopSignal]);
          fails = 0;
          if (tier === 'shortpoll') await pause((params().shortpoll_s ?? 3) * 1000);
        } catch (e) {
          fails += 1;
          this.log(tier + ' failed', e.message);
          if (tier === 'longpoll' && fails >= 3) {
            tier = 'shortpoll';
            this.link.mode = tier;
            fails = 0;
          }
          await pause(tier === 'shortpoll' ? 3000 : 5000);
        }
      }
      if (!this.planChanged) {
        tier = tier === 'shortpoll' ? 'longpoll' : 'ws'; // try the better tier again
        wsFails = 0;
      }
    }
  }

  // Runs the self-test inside the service, stores the report and applies the transport plan.
  async selfTest({ quick = true } = {}) {
    if (this.selfTestRunning) return null;
    this.selfTestRunning = true;
    try {
      const ping = async () => {
        const nonce = newId();
        const t0 = Date.now();
        await this.makeEnvelope('selftest.ping', { nonce }, { ttl: 600 });
        await this.flush();
        for (let i = 0; i < 80; i++) {
          if (this.lastEchoNonce === nonce) return { ok: true, rtt_ms: Date.now() - t0 };
          await new Promise((r) => setTimeout(r, 100));
        }
        return { ok: false };
      };
      const report = await runDoctor({
        cfg: this.cfg, deviceKey: this.deviceKey, now: this.now, WebSocketImpl: this.WebSocketImpl, ping,
        opts: quick ? { idleS: 8, wsPingS: 4, longPollS: 8, shortPolls: 5 } : {},
      });
      writeReport(this.p.sharedState, report);
      this.plan = report;
      this.planChanged = true;
      this.session?.close();
      this.lastSelfTest = Date.now();
      await this.makeEnvelope('selftest.result', {
        status: report.status, transport: report.chosen ?? 'none', p95_ms: Math.min(600000, Math.round(this.link.latencyMs)),
        findings: report.findings.slice(0, 10).map((f) => f.slice(0, 40)), tested_at: report.tested_at,
      }, { replaceKey: 'selftest' });
      return report;
    } finally {
      this.selfTestRunning = false;
    }
  }

  async run() {
    await this.init();
    this.loadPlan();
    const loops = [this.receiveLoop()];
    let hb = 0;
    const startedAt = Date.now();
    while (!this.stopped) {
      try {
        const age = Date.now() - this.lastSelfTest;
        const due = (this.lastSelfTest === 0 && Date.now() - startedAt > 3000) || age > 6 * 3600000 || (this.link.failures >= 3 && age > 300000);
        if (due && !this.selfTestRunning) this.selfTest().catch((e) => this.log('self-test failed', e.message));
        await this.step();
        if (Date.now() - hb > 30000) {
          hb = Date.now();
          await this.heartbeat();
        }
      } catch (e) {
        this.log('step failed', e.message);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    await Promise.allSettled(loops);
  }

  stop() {
    this.stopped = true;
    this.stopResolve();
    this.session?.close();
  }
}
