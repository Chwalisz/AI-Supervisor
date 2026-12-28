// Local ledger: append-only, hash-chained event log (JSONL) plus the state derived from it.
// The bridge is the only writer. The agent reads a derived view (state/ledger-view.json).

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from './protocol.js';
import { ensureDir, readJson, writeJsonAtomic } from './fsutil.js';

const ZERO = '0'.repeat(64);

const newTask = (o) => ({
  task_id: o.task_id, title: o.title ?? o.task_id, mode: o.mode ?? 'PARALLEL', chain_id: o.chain_id ?? null,
  position: o.position ?? null, state: o.state ?? 'QUEUED', attempt: 0, skipped: false, runs: {}, context: [],
});
const emptyState = () => ({ tasks: {}, chains: {}, accepted: [], rejected: [], releases: [], seen: {}, counters: { release: 0 } });

export class Ledger {
  constructor({ dir, now = () => Math.floor(Date.now() / 1000) }) {
    this.dir = dir;
    this.file = join(dir, 'events.jsonl');
    this.headFile = join(dir, 'head.json');
    this.now = now;
    this.n = 0;
    this.prev = ZERO;
    this.state = emptyState();
  }

  async load() {
    ensureDir(this.dir, 0o700);
    this.n = 0;
    this.prev = ZERO;
    this.state = emptyState();
    if (!existsSync(this.file)) return;
    let prev = ZERO;
    const hashes = { 0: ZERO };
    for (const line of readFileSync(this.file, 'utf8').split('\n').filter(Boolean)) {
      const ev = JSON.parse(line);
      if (ev.prev !== prev || ev.n !== this.n + 1) throw new Error(`ledger_tampered: chain broken at event ${ev.n}`);
      prev = await sha256Hex(line);
      hashes[ev.n] = prev;
      this.n = ev.n;
      this.apply(ev);
    }
    this.prev = prev;
    // The head anchor catches edits of the last entry and truncation, which the chain alone cannot see.
    const head = readJson(this.headFile);
    if (head && (head.n > this.n || head.n < this.n - 1 || hashes[head.n] !== head.hash)) throw new Error('ledger_tampered: head anchor does not match');
  }

  async append(type, data) {
    const ev = { n: this.n + 1, t: this.now(), type, data, prev: this.prev };
    const line = JSON.stringify(ev);
    appendFileSync(this.file, line + '\n', { mode: 0o600 });
    this.prev = await sha256Hex(line);
    this.n = ev.n;
    writeJsonAtomic(this.headFile, { n: this.n, hash: this.prev }, 0o600);
    this.apply(ev);
    return ev;
  }

  apply(ev) {
    const S = this.state;
    const d = ev.data;
    switch (ev.type) {
      case 'chain.defined':
        S.chains[d.chain_id] = { chain_id: d.chain_id, status: 'OPEN', reason: null, tasks: d.tasks.map((t) => t.task_id) };
        d.tasks.forEach((t, i) => {
          S.tasks[t.task_id] = newTask({ task_id: t.task_id, title: t.title, mode: 'SEQUENTIAL', chain_id: d.chain_id, position: i + 1, state: i === 0 ? 'QUEUED' : 'BLOCKED' });
        });
        break;
      case 'task.progress':
        S.tasks[d.task_id] ??= newTask({ task_id: d.task_id, mode: 'PARALLEL', state: d.state });
        S.tasks[d.task_id].state = d.state;
        break;
      case 'task.state': {
        const t = S.tasks[d.task_id];
        t.state = d.state;
        if (d.skipped) t.skipped = true;
        break;
      }
      case 'chain.status':
        S.chains[d.chain_id].status = d.status;
        S.chains[d.chain_id].reason = d.reason ?? null;
        break;
      case 'review.requested': {
        const t = (S.tasks[d.task_id] ??= newTask({ task_id: d.task_id, title: d.title, mode: d.mode, chain_id: d.chain_id, position: d.position }));
        t.title = d.title;
        t.attempt = d.attempt;
        t.state = 'AWAITING_REVIEW';
        t.runs[d.run_id] = {
          state: 'AWAITING_REVIEW', attempt: d.attempt, context_hash: d.context_hash, artifacts_sha256: d.artifacts_sha256,
          summary: d.summary, tests: d.tests, resource_key: d.resource_key ?? null, requested_at: ev.t,
        };
        break;
      }
      case 'decision.applied': {
        const t = S.tasks[d.task_id];
        const run = t.runs[d.run_id];
        run.state = d.decision;
        run.decided_at = ev.t;
        run.decision_kid = d.kid;
        S.seen[`${d.kid}:${d.seq}`] = ev.n;
        if (d.decision === 'ACCEPT') {
          t.state = 'ACCEPTED';
          S.accepted.push({ task_id: d.task_id, run_id: d.run_id, at: ev.t });
        } else if (d.decision === 'REJECT') {
          t.state = 'REJECTED';
          S.rejected.push({ task_id: d.task_id, run_id: d.run_id, at: ev.t, comment: d.comment });
        } else {
          t.state = 'RUNNING';
          t.context.push({ attempt: d.attempt, text: d.context_item.text, kid: d.kid, seq: d.seq });
        }
        break;
      }
      case 'chainaction.applied':
        S.seen[`${d.kid}:${d.seq}`] = ev.n;
        break;
      case 'release.recorded':
        S.counters.release = Math.max(S.counters.release, d.counter);
        S.releases.push({ release_id: d.release_id, task_id: d.task_id, version: d.version, notes: d.notes, deploy: d.deploy, at: ev.t });
        break;
      default:
        break; // audit entries carry no state
    }
  }

  view(ws) {
    const S = this.state;
    const tasks = {};
    for (const [id, t] of Object.entries(S.tasks)) {
      tasks[id] = {
        state: t.state, mode: t.mode, chain_id: t.chain_id, position: t.position, attempt: t.attempt, skipped: t.skipped || undefined,
        runs: Object.fromEntries(Object.entries(t.runs).map(([rid, r]) => [rid, { state: r.state, attempt: r.attempt, context_hash: r.context_hash, artifacts_sha256: r.artifacts_sha256 }])),
        context: t.context.map((c) => ({ attempt: c.attempt, text: c.text, kid: c.kid, seq: c.seq })),
      };
    }
    return {
      v: 1, updated_at: this.now(), ws, tasks, chains: S.chains,
      lists: { accepted: S.accepted.map((a) => a.task_id), rejected: S.rejected.map((r) => r.task_id) },
      releases: S.releases,
    };
  }
}
