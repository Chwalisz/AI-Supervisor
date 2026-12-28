// SqliteStore: Store implementation on top of Durable Object SQLite storage (synchronous API).
// Free plan compatible. Same behaviour as MemoryStore (see memory-store.js).

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS keys (
     kid TEXT PRIMARY KEY, role TEXT NOT NULL, jwk TEXT NOT NULL, status TEXT NOT NULL,
     label TEXT, last_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, offer_hash TEXT,
     scope TEXT NOT NULL DEFAULT 'full', delegated_by TEXT)`,
  `CREATE TABLE IF NOT EXISTS events (
     id INTEGER PRIMARY KEY AUTOINCREMENT, dir TEXT NOT NULL, kid TEXT NOT NULL, seq INTEGER NOT NULL,
     kind TEXT NOT NULL, env TEXT NOT NULL, hash TEXT NOT NULL, ts INTEGER NOT NULL,
     target_kid TEXT, echo INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS events_dir_id ON events (dir, id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS events_kid_seq ON events (kid, seq)`,
  `CREATE TABLE IF NOT EXISTS tasks (
     task_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt INTEGER NOT NULL, state TEXT NOT NULL,
     title TEXT, mode TEXT, chain_id TEXT, position INTEGER, summary TEXT, tests TEXT, artifacts TEXT,
     context_hash TEXT, resource_key TEXT, base_version TEXT, agent TEXT, risk TEXT, device_kid TEXT,
     decision TEXT, release_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     PRIMARY KEY (task_id, run_id))`,
  `CREATE INDEX IF NOT EXISTS tasks_state ON tasks (state, updated_at)`,
  `CREATE TABLE IF NOT EXISTS offers (
     code_hash TEXT PRIMARY KEY, device_kid TEXT NOT NULL, label TEXT, expires INTEGER NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0, pending_kid TEXT)`,
  `CREATE TABLE IF NOT EXISTS devices (
     kid TEXT PRIMARY KEY, last_seen INTEGER NOT NULL DEFAULT 0, heartbeat TEXT, selftest TEXT)`,
  `CREATE TABLE IF NOT EXISTS subs (
     id INTEGER PRIMARY KEY AUTOINCREMENT, kid TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
     created_at INTEGER NOT NULL)`,
];

const n = (v) => (v === undefined ? null : v);
const j = (v) => (v === undefined || v === null ? null : JSON.stringify(v));
const p = (s) => (s === null || s === undefined ? null : JSON.parse(s));

const TASK_COLS = [
  'task_id', 'run_id', 'attempt', 'state', 'title', 'mode', 'chain_id', 'position', 'summary', 'tests',
  'artifacts', 'context_hash', 'resource_key', 'base_version', 'agent', 'risk', 'device_kid', 'decision',
  'release_id', 'created_at', 'updated_at',
];

const rowToTask = (r) => (r ? { ...r, tests: p(r.tests), artifacts: p(r.artifacts), agent: p(r.agent) } : null);
const rowToKey = (r) => (r ? { ...r, jwk: p(r.jwk) } : null);
const rowToEvent = (r) => (r ? { ...r, echo: r.echo === 1 } : null);

export class SqliteStore {
  constructor(storage) {
    this.storage = storage;
    this.sql = storage.sql;
    for (const stmt of SCHEMA) this.sql.exec(stmt);
  }

  #all(q, ...b) {
    return this.sql.exec(q, ...b.map(n)).toArray();
  }
  #one(q, ...b) {
    return this.#all(q, ...b)[0] ?? null;
  }
  #run(q, ...b) {
    this.sql.exec(q, ...b.map(n));
  }

  transaction(fn) {
    return this.storage.transactionSync(fn);
  }

  getMeta(k) {
    return this.#one('SELECT v FROM meta WHERE k = ?', k)?.v ?? null;
  }
  setMeta(k, v) {
    this.#run('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', k, String(v));
  }

  getKey(kid) {
    return rowToKey(this.#one('SELECT * FROM keys WHERE kid = ?', kid));
  }
  putKey(r) {
    this.#run(
      'INSERT OR REPLACE INTO keys (kid, role, jwk, status, label, last_seq, created_at, offer_hash, scope, delegated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      r.kid, r.role, JSON.stringify(r.jwk), r.status, r.label, r.last_seq, r.created_at, r.offer_hash, r.scope ?? 'full', r.delegated_by ?? null,
    );
  }
  updateKey(kid, patch) {
    const cur = this.getKey(kid);
    this.putKey({ ...cur, ...patch });
  }
  listKeys() {
    return this.#all('SELECT * FROM keys ORDER BY created_at').map(rowToKey);
  }

  getEventBySeq(kid, seq) {
    return rowToEvent(this.#one('SELECT * FROM events WHERE kid = ? AND seq = ?', kid, seq));
  }
  appendEvent(e) {
    this.#run(
      'INSERT INTO events (dir, kid, seq, kind, env, hash, ts, target_kid, echo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      e.dir, e.kid, e.seq, e.kind, e.env, e.hash, e.ts, e.target_kid ?? null, e.echo ? 1 : 0,
    );
    return this.#one('SELECT last_insert_rowid() AS id').id;
  }
  listEvents(dir, afterId, limit, targetKid = null) {
    return this.#all(
      'SELECT * FROM events WHERE dir = ? AND id > ? AND (target_kid IS NULL OR target_kid = ?) ORDER BY id LIMIT ?',
      dir, afterId, targetKid, limit,
    ).map(rowToEvent);
  }

  getTask(task_id, run_id) {
    return rowToTask(this.#one('SELECT * FROM tasks WHERE task_id = ? AND run_id = ?', task_id, run_id));
  }
  upsertTask(t) {
    const vals = TASK_COLS.map((c) => (['tests', 'artifacts', 'agent'].includes(c) ? j(t[c]) : n(t[c])));
    this.#run(`INSERT OR REPLACE INTO tasks (${TASK_COLS.join(', ')}) VALUES (${TASK_COLS.map(() => '?').join(', ')})`, ...vals);
  }
  deleteTask(task_id, run_id) {
    this.#run('DELETE FROM tasks WHERE task_id = ? AND run_id = ?', task_id, run_id);
  }
  latestTaskRun(task_id) {
    return rowToTask(this.#one('SELECT * FROM tasks WHERE task_id = ? ORDER BY attempt DESC, created_at DESC LIMIT 1', task_id));
  }
  listTasks({ states, resource_key, chain_id, limit = 50 } = {}) {
    const where = [];
    const args = [];
    if (states?.length) {
      where.push(`state IN (${states.map(() => '?').join(', ')})`);
      args.push(...states);
    }
    if (resource_key) {
      where.push('resource_key = ?');
      args.push(resource_key);
    }
    if (chain_id) {
      where.push('chain_id = ?');
      args.push(chain_id);
    }
    const q = `SELECT * FROM tasks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC, created_at DESC LIMIT ?`;
    return this.#all(q, ...args, limit).map(rowToTask);
  }

  putOffer(o) {
    this.#run(
      'INSERT OR REPLACE INTO offers (code_hash, device_kid, label, expires, attempts, pending_kid) VALUES (?, ?, ?, ?, ?, ?)',
      o.code_hash, o.device_kid, o.label, o.expires, o.attempts, o.pending_kid,
    );
  }
  getOffer(code_hash) {
    return this.#one('SELECT * FROM offers WHERE code_hash = ?', code_hash);
  }
  updateOffer(code_hash, patch) {
    this.putOffer({ ...this.getOffer(code_hash), ...patch });
  }
  deleteOffer(code_hash) {
    this.#run('DELETE FROM offers WHERE code_hash = ?', code_hash);
  }
  listOffers({ device_kid } = {}) {
    return device_kid
      ? this.#all('SELECT * FROM offers WHERE device_kid = ?', device_kid)
      : this.#all('SELECT * FROM offers');
  }

  upsertDevice(kid, patch) {
    const cur = this.#one('SELECT * FROM devices WHERE kid = ?', kid) ?? { kid, last_seen: 0, heartbeat: null, selftest: null };
    const next = {
      ...cur,
      ...patch,
      heartbeat: 'heartbeat' in patch ? j(patch.heartbeat) : cur.heartbeat,
      selftest: 'selftest' in patch ? j(patch.selftest) : cur.selftest,
    };
    this.#run('INSERT OR REPLACE INTO devices (kid, last_seen, heartbeat, selftest) VALUES (?, ?, ?, ?)', kid, next.last_seen, next.heartbeat, next.selftest);
  }
  listDevices() {
    return this.#all('SELECT * FROM devices').map((r) => ({ ...r, heartbeat: p(r.heartbeat), selftest: p(r.selftest) }));
  }

  addSub(s) {
    this.#run('INSERT INTO subs (kid, type, data, created_at) VALUES (?, ?, ?, ?)', s.kid, s.type, JSON.stringify(s.data), s.created_at);
    return this.#one('SELECT last_insert_rowid() AS id').id;
  }
  listSubs() {
    return this.#all('SELECT * FROM subs').map((r) => ({ ...r, data: p(r.data) }));
  }
  countSubs(kid) {
    return this.#one('SELECT COUNT(*) AS c FROM subs WHERE kid = ?', kid).c;
  }
  deleteSub(id) {
    this.#run('DELETE FROM subs WHERE id = ?', id);
  }

  purge({ eventsBefore, offersBefore, tasksBefore, keysBefore }) {
    this.#run('DELETE FROM events WHERE ts < ?', eventsBefore);
    this.#run('DELETE FROM offers WHERE expires < ?', offersBefore);
    this.#run(
      "DELETE FROM tasks WHERE updated_at < ? AND state NOT IN ('AWAITING_REVIEW','DECISION_SENT','BLOCKED','HALTED')",
      tasksBefore,
    );
    this.#run("DELETE FROM keys WHERE status IN ('rejected','revoked') AND created_at < ?", keysBefore);
  }
}
