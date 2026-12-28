// In-memory Store: used by unit tests and as the reference for the Store interface.
// The production implementation is SqliteStore (Durable Object). Both must behave identically.

const clone = (v) => (v === null || v === undefined ? v : structuredClone(v));
const taskKey = (task_id, run_id) => `${task_id}\u0000${run_id}`;

export class MemoryStore {
  constructor() {
    this.meta = new Map();
    this.keys = new Map();
    this.events = [];
    this.nextId = 1;
    this.tasks = new Map();
    this.offers = new Map();
    this.devices = new Map();
    this.subs = [];
    this.nextSubId = 1;
  }

  transaction(fn) {
    return fn();
  }

  getMeta(k) {
    return this.meta.get(k) ?? null;
  }
  setMeta(k, v) {
    this.meta.set(k, String(v));
  }

  getKey(kid) {
    return clone(this.keys.get(kid) ?? null);
  }
  putKey(rec) {
    this.keys.set(rec.kid, clone(rec));
  }
  updateKey(kid, patch) {
    Object.assign(this.keys.get(kid), clone(patch));
  }
  listKeys() {
    return [...this.keys.values()].map(clone);
  }

  getEventBySeq(kid, seq) {
    return clone(this.events.find((e) => e.kid === kid && e.seq === seq) ?? null);
  }
  appendEvent(e) {
    const rec = { target_kid: null, echo: false, ...e, id: this.nextId++ };
    this.events.push(rec);
    return rec.id;
  }
  listEvents(dir, afterId, limit, targetKid = null) {
    return this.events
      .filter((e) => e.dir === dir && e.id > afterId && (e.target_kid === null || e.target_kid === targetKid))
      .slice(0, limit)
      .map(clone);
  }

  getTask(task_id, run_id) {
    return clone(this.tasks.get(taskKey(task_id, run_id)) ?? null);
  }
  upsertTask(t) {
    this.tasks.set(taskKey(t.task_id, t.run_id), clone(t));
  }
  deleteTask(task_id, run_id) {
    this.tasks.delete(taskKey(task_id, run_id));
  }
  latestTaskRun(task_id) {
    const rows = [...this.tasks.values()].filter((t) => t.task_id === task_id);
    rows.sort((a, b) => b.attempt - a.attempt || b.created_at - a.created_at);
    return clone(rows[0] ?? null);
  }
  listTasks({ states, resource_key, chain_id, limit = 50 } = {}) {
    let rows = [...this.tasks.values()];
    if (states?.length) rows = rows.filter((t) => states.includes(t.state));
    if (resource_key) rows = rows.filter((t) => t.resource_key === resource_key);
    if (chain_id) rows = rows.filter((t) => t.chain_id === chain_id);
    rows.sort((a, b) => b.updated_at - a.updated_at || b.created_at - a.created_at);
    return rows.slice(0, limit).map(clone);
  }

  putOffer(o) {
    this.offers.set(o.code_hash, clone(o));
  }
  getOffer(code_hash) {
    return clone(this.offers.get(code_hash) ?? null);
  }
  updateOffer(code_hash, patch) {
    Object.assign(this.offers.get(code_hash), clone(patch));
  }
  deleteOffer(code_hash) {
    this.offers.delete(code_hash);
  }
  listOffers({ device_kid } = {}) {
    return [...this.offers.values()].filter((o) => !device_kid || o.device_kid === device_kid).map(clone);
  }

  upsertDevice(kid, patch) {
    this.devices.set(kid, { kid, last_seen: 0, heartbeat: null, selftest: null, ...this.devices.get(kid), ...clone(patch) });
  }
  listDevices() {
    return [...this.devices.values()].map(clone);
  }

  addSub(s) {
    const rec = { ...clone(s), id: this.nextSubId++ };
    this.subs.push(rec);
    return rec.id;
  }
  listSubs() {
    return this.subs.map(clone);
  }
  countSubs(kid) {
    return this.subs.filter((s) => s.kid === kid).length;
  }
  deleteSub(id) {
    this.subs = this.subs.filter((s) => s.id !== id);
  }

  purge({ eventsBefore, offersBefore, tasksBefore, keysBefore }) {
    this.events = this.events.filter((e) => e.ts >= eventsBefore);
    for (const [h, o] of this.offers) if (o.expires < offersBefore) this.offers.delete(h);
    const open = new Set(['AWAITING_REVIEW', 'DECISION_SENT', 'BLOCKED', 'HALTED']);
    for (const [k, t] of this.tasks) if (t.updated_at < tasksBefore && !open.has(t.state)) this.tasks.delete(k);
    for (const [k, r] of this.keys) if ((r.status === 'rejected' || r.status === 'revoked') && r.created_at < keysBefore) this.keys.delete(k);
  }
}
