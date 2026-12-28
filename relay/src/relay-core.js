// Relay core: platform independent request handling for one workspace.
// Trust model: the relay is NOT trusted for integrity. It validates and routes signed envelopes,
// but bridge and clients verify every signature themselves. The relay never holds a signing key.

import {
  KINDS, LIMITS, ProtocolError, WS_ID, checkEnvelopeShape, importPublicKey, parseCanonical,
  sha256Hex, thumbprint, utf8, validateBody, verifyEnvelopeSignature, verifyRequestSignature, verifyWsHello,
} from './protocol.js';
import { constantTimeEqual } from './ws-token.js';

class HttpError extends Error {
  constructor(status, code, detail, headers) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail ?? null;
    this.headers = headers ?? {};
  }
}
const bad = (code, detail) => {
  throw new ProtocolError(code, detail);
};

const DAY = 86400;
const PUSH_HOSTS_DEFAULT = ['googleapis.com', 'mozilla.com', 'push.apple.com', 'notify.windows.com'];
const OPEN_STATES = ['AWAITING_REVIEW', 'DECISION_SENT', 'RUNNING'];

export function createRelay({ store, env = {}, now = () => Math.floor(Date.now() / 1000), notifier = null, onAppend = () => {} }) {
  const keyCache = new Map();
  const rateWindow = new Map();
  const waiters = new Set();
  const background = [];
  const ipFails = new Map();
  const AUTH_FAIL_CODES = new Set(['bad_signature', 'unknown_key', 'wrong_role', 'bad_json', 'not_canonical', 'bad_envelope', 'too_large', 'kid_mismatch']);
  const IP_FAIL_BUDGET = 60;

  // ---------- helpers ----------

  const reply = (status, obj, headers = {}) =>
    new Response(JSON.stringify(obj), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-sl-time': String(now()),
        ...headers,
      },
    });
  const fail = (status, error, detail, headers) => reply(status, detail ? { error, detail } : { error }, headers);

  async function verifyKeyFor(rec) {
    let k = keyCache.get(rec.kid);
    if (!k) {
      k = await importPublicKey(rec.jwk);
      keyCache.set(rec.kid, k);
    }
    return k;
  }

  function wake(dir) {
    for (const w of [...waiters]) {
      if (w.dir === dir) {
        waiters.delete(w);
        clearTimeout(w.timer);
        w.resolve();
      }
    }
  }
  const waitFor = (dir, ms) =>
    new Promise((resolve) => {
      const w = { dir, resolve, timer: setTimeout(() => { waiters.delete(w); resolve(); }, ms) };
      waiters.add(w);
    });

  function rateLimit(kid, limit) {
    const minute = Math.floor(now() / 60);
    const w = rateWindow.get(kid);
    if (!w || w.minute !== minute) {
      if (rateWindow.size > 2000) rateWindow.clear();
      rateWindow.set(kid, { minute, n: 1 });
      return;
    }
    if (++w.n > limit) throw new HttpError(429, 'rate_limited', null, { 'retry-after': '30' });
  }

  async function readBody(request, maxBytes = LIMITS.envelopeBytes * LIMITS.batch) {
    if (Number(request.headers.get('content-length') ?? 0) > maxBytes) throw new HttpError(413, 'too_large');
    const text = await request.text();
    if (utf8(text).length > maxBytes) throw new HttpError(413, 'too_large');
    return text;
  }

  // Failed authentications are counted per client address, so guessing and spam get a hard ceiling
  // without letting an attacker lock out a legitimate key by merely quoting its kid.
  function checkIpBudget(ip) {
    const w = ipFails.get(ip);
    if (w && w.minute === Math.floor(now() / 60) && w.n >= IP_FAIL_BUDGET) throw new HttpError(429, 'ip_rate_limited', null, { 'retry-after': '60' });
  }
  function noteAuthFailure(ip) {
    const minute = Math.floor(now() / 60);
    if (ipFails.size > 2000) ipFails.clear();
    const w = ipFails.get(ip);
    if (!w || w.minute !== minute) ipFails.set(ip, { minute, n: 1 });
    else w.n += 1;
  }

  const intParam = (url, name, dflt, min, max) => {
    const raw = url.searchParams.get(name);
    if (raw === null) return dflt;
    if (!/^\d{1,15}$/.test(raw)) throw new HttpError(400, 'bad_param', name);
    return Math.min(Math.max(Number(raw), min), max);
  };

  // HTTP request authentication: signature over method, path+query, timestamp and body hash.
  async function authHttp(request, url, bodyText, roles, statuses = ['active']) {
    const kid = request.headers.get('x-sl-kid');
    const ts = request.headers.get('x-sl-ts');
    const sig = request.headers.get('x-sl-sig');
    if (!kid || !ts || !sig || !/^\d{1,12}$/.test(ts)) throw new HttpError(401, 'auth_missing');
    if (Math.abs(now() - Number(ts)) > LIMITS.skewS) throw new HttpError(401, 'clock_skew', String(now()));
    const rec = store.getKey(kid);
    if (!rec || !roles.includes(rec.role) || !statuses.includes(rec.status)) throw new HttpError(401, 'unknown_key');
    let ok = false;
    try {
      ok = await verifyRequestSignature(await verifyKeyFor(rec), request.method, url.pathname + url.search, Number(ts), bodyText, sig);
    } catch {
      ok = false;
    }
    if (!ok) throw new HttpError(401, 'bad_signature');
    rateLimit(kid, rec.role === 'device' ? 240 : 120);
    return rec;
  }

  const blankTask = (task_id, run_id, device_kid, t) => ({
    task_id, run_id, attempt: 0, state: 'QUEUED', title: task_id, mode: null, chain_id: null, position: null,
    summary: '', tests: null, artifacts: [], context_hash: null, resource_key: null, base_version: null,
    agent: null, risk: null, device_kid, decision: null, release_id: null, created_at: t, updated_at: t,
  });

  // ---------- envelope handling ----------
  // prepare: asynchronous checks (parse, shape, signature). apply: synchronous state changes only,
  // so check-then-write sequences are atomic inside the single-threaded Durable Object.

  async function prepareEnvelope(line, ws, endpointDir) {
    if (utf8(line).length > LIMITS.envelopeBytes) bad('too_large');
    const envl = parseCanonical(line);
    checkEnvelopeShape(envl);
    if (envl.ws !== ws) bad('ws_mismatch');
    const spec = KINDS[envl.kind];
    const relayOnly = spec.route === 'relay' && endpointDir === 'down'; // key.delegate travels with the decisions
    if (spec.route === 'self' || (!relayOnly && spec.route !== 'both' && spec.route !== endpointDir)) bad('wrong_endpoint');
    const t = now();
    if (envl.iat > t + LIMITS.skewS) bad('iat_future');
    if (envl.exp <= t) bad('expired');
    if (envl.exp - envl.iat > spec.maxLife) bad('lifetime_too_long');
    validateBody(envl.kind, envl.body);
    const rec = store.getKey(envl.kid);
    if (!rec || rec.status !== 'active') bad('unknown_key');
    if (spec.role !== 'either' && rec.role !== spec.role) bad('wrong_role');
    if (rec.scope === 'read') bad('read_only_key'); // a delegated key can read but never sign anything
    if (!(await verifyEnvelopeSignature(envl, await verifyKeyFor(rec)))) bad('bad_signature');
    // derived after the signature check, so that it can never become part of the signed text
    if (envl.kind === 'key.delegate') envl.delegate_kid = await thumbprint(envl.body.jwk);
    return { env: envl, line, spec, hash: await sha256Hex(line) };
  }

  const handlers = {
    'task.review_requested'(e, rec, t) {
      const b = e.body;
      if (store.getTask(b.task_id, b.run_id)) bad('run_exists');
      const latest = store.latestTaskRun(b.task_id);
      if (latest && b.attempt <= latest.attempt) bad('attempt_regression');
      if (store.getTask(b.task_id, '')) store.deleteTask(b.task_id, ''); // placeholder created by an earlier status report
      for (const o of store.listTasks({ states: OPEN_STATES, limit: 500 })) {
        const sameTask = o.task_id === b.task_id;
        const sameResource = b.resource_key && o.resource_key === b.resource_key && o.state === 'AWAITING_REVIEW';
        if (sameTask || sameResource) store.upsertTask({ ...o, state: 'SUPERSEDED', updated_at: t });
      }
      store.upsertTask({
        ...blankTask(b.task_id, b.run_id, e.kid, t),
        attempt: b.attempt, state: 'AWAITING_REVIEW', title: b.title, mode: b.mode, chain_id: b.chain_id ?? null,
        position: b.position ?? null, summary: b.summary, tests: b.tests, artifacts: b.artifacts,
        context_hash: b.context_hash, resource_key: b.resource_key ?? null, base_version: b.base_version ?? null,
        agent: b.agent, risk: b.risk ?? null,
      });
      return { dir: 'up', after: () => scheduleNotify() };
    },

    'task.status'(e, rec, t) {
      const b = e.body;
      if (b.state === 'AWAITING_REVIEW') bad('state_not_allowed');
      let task = b.run_id ? store.getTask(b.task_id, b.run_id) : store.latestTaskRun(b.task_id);
      if (task && task.device_kid !== e.kid) bad('not_owner');
      // The device cannot claim a reviewer outcome that the reviewer did not sign.
      if (b.state === 'ACCEPTED' && task?.decision !== 'ACCEPT') bad('no_matching_decision');
      if (b.state === 'REJECTED' && task?.decision !== 'REJECT') bad('no_matching_decision');
      if (b.state === 'DEPLOYED' && task?.state !== 'ACCEPTED') bad('not_accepted');
      task ??= blankTask(b.task_id, b.run_id ?? '', e.kid, t);
      store.upsertTask({ ...task, state: b.state, updated_at: t });
      return { dir: 'up' };
    },

    'release.recorded'(e, rec, t) {
      const b = e.body;
      const task = store.latestTaskRun(b.task_id);
      if (!task || task.device_kid !== e.kid) bad('unknown_task');
      if (task.state !== 'ACCEPTED' && task.state !== 'DEPLOYED') bad('not_accepted');
      store.upsertTask({ ...task, release_id: b.release_id, updated_at: t });
      return { dir: 'up' };
    },

    'device.heartbeat'(e, rec, t) {
      store.upsertDevice(e.kid, { last_seen: t, heartbeat: { ...e.body, at: t } });
      return { store: false };
    },

    'selftest.result'(e, rec, t) {
      store.upsertDevice(e.kid, { last_seen: t, selftest: { ...e.body, at: t } });
      return { store: false };
    },

    'selftest.ping'(e) {
      return { dir: 'down', target_kid: e.kid, echo: true };
    },

    'selftest.reviewer_ping'() {
      return { dir: 'down', target_kid: null };
    },

    'pair.offer'(e, rec, t) {
      for (const o of store.listOffers({ device_kid: e.kid })) {
        if (o.pending_kid) store.updateKey(o.pending_kid, { status: 'rejected' });
        store.deleteOffer(o.code_hash);
      }
      if (store.getOffer(e.body.code_hash)) bad('code_collision');
      store.putOffer({
        code_hash: e.body.code_hash, device_kid: e.kid, label: e.body.label,
        expires: Math.min(e.exp, t + LIMITS.pairMaxLifeS), attempts: 0, pending_kid: null,
      });
      return { store: false };
    },

    'pair.confirm'(e, rec, t) {
      const b = e.body;
      const rk = store.getKey(b.reviewer_kid);
      if (!rk || rk.role !== 'reviewer' || rk.status !== 'pending') bad('no_pending_key');
      const offer = rk.offer_hash ? store.getOffer(rk.offer_hash) : null;
      if (!offer || offer.device_kid !== e.kid) bad('not_your_offer');
      if (offer.expires < t) {
        store.updateKey(rk.kid, { status: 'rejected' });
        store.deleteOffer(offer.code_hash);
        bad('offer_expired');
      }
      store.updateKey(rk.kid, { status: b.action === 'confirm' ? 'active' : 'rejected' });
      store.deleteOffer(offer.code_hash);
      return { dir: 'up' };
    },

    'key.revoke'(e, rec, t, endpointDir) {
      const target = store.getKey(e.body.kid);
      if (!target || target.role !== 'reviewer') bad('unknown_target');
      for (const k of [target, ...store.listKeys().filter((x) => x.delegated_by === target.kid)]) {
        store.updateKey(k.kid, { status: 'revoked' }); // revoking a key also revokes the keys it delegated
        keyCache.delete(k.kid);
      }
      return { dir: endpointDir, target_kid: null };
    },

    'key.delegate'(e, rec, t) {
      const kid = e.delegate_kid; // computed asynchronously in prepareEnvelope
      const existing = store.getKey(kid);
      if (existing && (existing.delegated_by !== e.kid || existing.status !== 'active')) bad('key_exists');
      if (!existing) {
        if (store.listKeys().filter((k) => k.scope === 'read' && k.status === 'active').length >= 5) bad('too_many_delegated_keys');
        store.putKey({ kid, role: 'reviewer', scope: 'read', jwk: e.body.jwk, status: 'active', label: e.body.label, last_seq: 0, created_at: t, offer_hash: null, delegated_by: e.kid });
      }
      return { store: false };
    },

    'task.decision'(e, rec, t) {
      const b = e.body;
      const task = store.getTask(b.task_id, b.run_id);
      if (!task) bad('unknown_task');
      if (task.state !== 'AWAITING_REVIEW') bad('not_awaiting_review', task.state);
      if (task.attempt !== b.attempt) bad('attempt_mismatch');
      if (b.reviewed.context_hash !== task.context_hash) bad('context_mismatch');
      const have = task.artifacts.map((a) => a.sha256).sort();
      const given = [...b.reviewed.artifacts_sha256].sort();
      if (have.length !== given.length || have.some((h, i) => h !== given[i])) bad('artifacts_mismatch');
      if (b.decision === 'ACCEPT' && task.tests?.failed > 0 && !b.comment) bad('comment_required', 'failed tests');
      if (b.chain_action && task.mode !== 'SEQUENTIAL') bad('chain_action_not_allowed');
      store.upsertTask({ ...task, state: 'DECISION_SENT', decision: b.decision, updated_at: t });
      return { dir: 'down', target_kid: task.device_kid };
    },

    'chain.action'(e) {
      const rows = store.listTasks({ chain_id: e.body.chain_id, limit: 1 });
      if (!rows.length) bad('unknown_chain');
      return { dir: 'down', target_kid: rows[0].device_kid };
    },
  };

  function applyEnvelope(p, endpointDir) {
    const { env: e, hash, line } = p;
    const rec = store.getKey(e.kid);
    if (!rec || rec.status !== 'active') bad('unknown_key');
    const prior = store.getEventBySeq(e.kid, e.seq);
    if (prior) return prior.hash === hash ? { seq: e.seq, status: 'duplicate', id: prior.id } : bad('seq_conflict');
    if (e.seq <= rec.last_seq) return { seq: e.seq, status: 'stale', last_seq: rec.last_seq };
    const t = now();
    const out = store.transaction(() => {
      const r = handlers[e.kind](e, rec, t, endpointDir);
      store.updateKey(e.kid, { last_seq: e.seq });
      if (r.store === false) return { r };
      const id = store.appendEvent({
        dir: r.dir, kid: e.kid, seq: e.seq, kind: e.kind, env: line, hash, ts: t,
        target_kid: r.target_kid ?? null, echo: Boolean(r.echo),
      });
      return { r, id };
    });
    if (out.id !== undefined) {
      onAppend(out.r.dir, out.id, line, out.r.target_kid ?? null, Boolean(out.r.echo));
      wake(out.r.dir);
    }
    out.r.after?.();
    return out.id === undefined ? { seq: e.seq, status: 'accepted' } : { seq: e.seq, status: 'accepted', id: out.id };
  }

  function scheduleNotify() {
    if (!notifier) return;
    background.push(
      (async () => {
        for (const sub of store.listSubs()) {
          try {
            const r = await notifier.send(sub);
            if (r?.gone) store.deleteSub(sub.id);
          } catch {
            /* notification failures never affect the protocol */
          }
        }
      })(),
    );
  }

  async function postEnvelopes(request, ws, endpointDir, ip) {
    const text = await readBody(request);
    const lines = text.split('\n').filter((l) => l.length > 0);
    if (!lines.length || lines.length > LIMITS.batch) bad('bad_batch');
    const results = [];
    for (const line of lines) {
      checkIpBudget(ip);
      try {
        const p = await prepareEnvelope(line, ws, endpointDir);
        rateLimit(p.env.kid, endpointDir === 'up' ? 240 : 120);
        results.push(applyEnvelope(p, endpointDir));
      } catch (err) {
        if (!(err instanceof ProtocolError)) throw err;
        if (AUTH_FAIL_CODES.has(err.code)) noteAuthFailure(ip);
        results.push({ status: 'rejected', reason: err.code, ...(err.detail ? { detail: err.detail } : {}) });
      }
    }
    return reply(200, { results });
  }

  // ---------- endpoints ----------

  async function register(request, ws) {
    if (!env.INVITE_TOKEN) throw new HttpError(503, 'registration_disabled');
    if (!(await constantTimeEqual(request.headers.get('x-sl-invite') ?? '', env.INVITE_TOKEN))) throw new HttpError(403, 'bad_invite');
    if (store.getMeta('initialized')) throw new HttpError(409, 'already_initialized');
    const line = (await readBody(request, LIMITS.envelopeBytes)).trim();
    const e = parseCanonical(line);
    checkEnvelopeShape(e);
    if (e.kind !== 'device.register' || e.ws !== ws) bad('bad_envelope');
    const t = now();
    if (e.iat > t + LIMITS.skewS || e.exp <= t || e.exp - e.iat > KINDS[e.kind].maxLife) bad('bad_time');
    validateBody(e.kind, e.body);
    const kid = await thumbprint(e.body.jwk);
    if (kid !== e.kid) bad('kid_mismatch');
    if (!(await verifyEnvelopeSignature(e, await importPublicKey(e.body.jwk)))) bad('bad_signature');
    if (store.getMeta('initialized')) throw new HttpError(409, 'already_initialized');
    store.transaction(() => {
      store.putKey({ kid, role: 'device', jwk: e.body.jwk, status: 'active', label: e.body.label, last_seq: e.seq, created_at: t, offer_hash: null });
      store.setMeta('initialized', '1');
      store.setMeta('created_at', t);
    });
    return reply(201, { ok: true, kid, server_time: t });
  }

  async function pairAccept(request, ws) {
    if (!store.getMeta('initialized')) throw new HttpError(404, 'not_found');
    const t = now();
    if (Number(store.getMeta('pair_lock_until') ?? 0) > t) throw new HttpError(429, 'pair_locked', null, { 'retry-after': '600' });
    const line = (await readBody(request, LIMITS.envelopeBytes)).trim();
    const e = parseCanonical(line);
    checkEnvelopeShape(e);
    if (e.kind !== 'pair.accept' || e.ws !== ws) bad('bad_envelope');
    if (e.iat > t + LIMITS.skewS || e.exp <= t || e.exp - e.iat > KINDS[e.kind].maxLife) bad('bad_time');
    validateBody(e.kind, e.body);
    const kid = await thumbprint(e.body.jwk);
    if (kid !== e.kid) bad('kid_mismatch');
    if (!(await verifyEnvelopeSignature(e, await importPublicKey(e.body.jwk)))) bad('bad_signature');
    const offer = store.getOffer(e.body.code_hash);
    if (!offer || offer.expires < t || offer.attempts >= 5) {
      // Count failures per hour; lock pairing after 10 to make guessing the code impractical.
      const windowStart = Number(store.getMeta('pair_fail_window') ?? 0);
      const inWindow = windowStart > t - 3600;
      const count = (inWindow ? Number(store.getMeta('pair_fail_count') ?? 0) : 0) + 1;
      store.setMeta('pair_fail_window', inWindow ? windowStart : t);
      store.setMeta('pair_fail_count', count);
      if (count >= 10) store.setMeta('pair_lock_until', t + 3600);
      throw new HttpError(404, 'invalid_code');
    }
    if (offer.pending_kid && offer.pending_kid !== kid) throw new HttpError(409, 'offer_taken');
    if (store.getKey(kid) && store.getKey(kid).status !== 'pending') throw new HttpError(409, 'key_exists');
    store.transaction(() => {
      store.putKey({ kid, role: 'reviewer', jwk: e.body.jwk, status: 'pending', label: e.body.label, last_seq: e.seq, created_at: t, offer_hash: offer.code_hash });
      store.updateOffer(offer.code_hash, { pending_kid: kid, attempts: offer.attempts + 1 });
    });
    // The reviewer pins the device key through the SAS (the code covers the key id), so the relay is not trusted here.
    return reply(200, { ok: true, status: 'pending', device_kid: offer.device_kid, device_jwk: store.getKey(offer.device_kid)?.jwk ?? null });
  }

  async function longPoll(dir, rec, url) {
    const cursor = intParam(url, 'cursor', 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = intParam(url, 'limit', 50, 1, 100);
    const wait = intParam(url, 'wait', 0, 0, LIMITS.longPollMaxS);
    const target = dir === 'down' ? rec.kid : null;
    const deadline = Date.now() + wait * 1000;
    let rows = store.listEvents(dir, cursor, limit, target);
    while (!rows.length && Date.now() < deadline) {
      await waitFor(dir, deadline - Date.now());
      rows = store.listEvents(dir, cursor, limit, target);
    }
    let bytes = 0;
    rows = rows.filter((r, i) => i === 0 || (bytes += r.env.length) <= 1_000_000);
    return reply(200, {
      cursor: rows.length ? rows[rows.length - 1].id : cursor,
      items: rows.map((r) => ({ id: r.id, env: r.env, ...(r.echo ? { echo: true } : {}) })),
    });
  }

  async function poll(request, url) {
    const rec = await authHttp(request, url, '', ['device']);
    return longPoll('down', rec, url);
  }

  async function inbox(request, url) {
    const rec = await authHttp(request, url, '', ['reviewer']);
    return longPoll('up', rec, url);
  }

  async function tasks(request, url) {
    await authHttp(request, url, '', ['reviewer']);
    const states = (url.searchParams.get('states') ?? '').split(',').filter(Boolean);
    const limit = intParam(url, 'limit', 50, 1, 200);
    return reply(200, {
      items: store.listTasks({ states, limit }).map(({ base_version: _b, ...t }) => t),
    });
  }

  async function devices(request, url) {
    await authHttp(request, url, '', ['reviewer']);
    const status = new Map(store.listDevices().map((d) => [d.kid, d]));
    const keys = store.listKeys();
    return reply(200, {
      devices: keys.filter((k) => k.role === 'device').map((k) => ({
        kid: k.kid, jwk: k.jwk, label: k.label, status: k.status, last_seen: status.get(k.kid)?.last_seen ?? 0,
        heartbeat: status.get(k.kid)?.heartbeat ?? null, selftest: status.get(k.kid)?.selftest ?? null,
      })),
      reviewers: keys.filter((k) => k.role === 'reviewer').map((k) => ({ kid: k.kid, label: k.label, status: k.status, scope: k.scope ?? 'full' })),
    });
  }

  async function seqState(request, url) {
    const rec = await authHttp(request, url, '', ['device', 'reviewer'], ['active', 'pending']);
    return reply(200, { last_seq: rec.last_seq });
  }

  async function pairPending(request, url) {
    const rec = await authHttp(request, url, '', ['device']);
    const items = [];
    for (const o of store.listOffers({ device_kid: rec.kid })) {
      if (!o.pending_kid) continue;
      const k = store.getKey(o.pending_kid);
      if (k?.status === 'pending') items.push({ kid: k.kid, jwk: k.jwk, label: k.label, code_hash: o.code_hash });
    }
    return reply(200, { items });
  }

  async function pairStatus(request, url) {
    const rec = await authHttp(request, url, '', ['reviewer'], ['pending', 'active', 'rejected', 'revoked']);
    return reply(200, { status: rec.status });
  }

  async function pushRegister(request, url) {
    const body = await readBody(request, 4096);
    const rec = await authHttp(request, url, body, ['reviewer']);
    let b;
    try {
      b = JSON.parse(body);
    } catch {
      throw new HttpError(400, 'bad_json');
    }
    if (b?.type === 'webpush') {
      const ep = b.subscription?.endpoint;
      let u;
      try { u = new URL(ep); } catch { throw new HttpError(400, 'bad_endpoint'); }
      const hosts = (env.PUSH_HOSTS ? String(env.PUSH_HOSTS).split(',') : PUSH_HOSTS_DEFAULT).map((h) => h.trim());
      if (u.protocol !== 'https:' || ep.length > 2048 || !hosts.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) {
        throw new HttpError(400, 'endpoint_not_allowed');
      }
    } else if (b?.type === 'fcm') {
      if (typeof b.token !== 'string' || b.token.length < 20 || b.token.length > 400) throw new HttpError(400, 'bad_token');
    } else {
      throw new HttpError(400, 'bad_type');
    }
    if (store.countSubs(rec.kid) >= 5) throw new HttpError(429, 'too_many_subscriptions');
    const id = store.addSub({ kid: rec.kid, type: b.type, data: b.type === 'webpush' ? { endpoint: b.subscription.endpoint } : { token: b.token }, created_at: now() });
    return reply(201, { ok: true, id });
  }

  // ---------- public API ----------

  async function handle(request, ws) {
    let ip = 'local';
    try {
      if (!WS_ID.test(ws)) return fail(404, 'not_found');
      ip = request.headers.get('cf-connecting-ip') ?? 'local';
      checkIpBudget(ip);
      const url = new URL(request.url);
      const sub = url.pathname.slice(`/v1/${ws}`.length) || '/';
      const m = request.method;
      if (m === 'POST' && sub === '/register') return await register(request, ws);
      if (m === 'POST' && sub === '/pair/accept') return await pairAccept(request, ws);
      if (!store.getMeta('initialized')) return fail(404, 'not_found');
      if (m === 'POST' && sub === '/events') return await postEnvelopes(request, ws, 'up', ip);
      if (m === 'POST' && sub === '/decisions') return await postEnvelopes(request, ws, 'down', ip);
      if (m === 'POST' && sub === '/push') return await pushRegister(request, url);
      if (m === 'GET' && sub === '/poll') return await poll(request, url);
      if (m === 'GET' && sub === '/inbox') return await inbox(request, url);
      if (m === 'GET' && sub === '/tasks') return await tasks(request, url);
      if (m === 'GET' && sub === '/devices') return await devices(request, url);
      if (m === 'GET' && sub === '/seq') return await seqState(request, url);
      if (m === 'GET' && sub === '/pair/pending') return await pairPending(request, url);
      if (m === 'GET' && sub === '/pair/status') return await pairStatus(request, url);
      return fail(404, 'not_found');
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status === 401 || err.status === 403) noteAuthFailure(ip);
        return fail(err.status, err.code, err.detail, err.headers);
      }
      if (err instanceof ProtocolError) {
        if (AUTH_FAIL_CODES.has(err.code)) noteAuthFailure(ip);
        return fail(400, err.code, err.detail);
      }
      console.error('relay internal error', err?.name, err?.message);
      return fail(500, 'internal');
    }
  }

  async function authWsHello(msg, challenge) {
    if (msg?.t !== 'hello' || typeof msg.kid !== 'string' || typeof msg.sig !== 'string') throw new Error('bad_hello');
    if (!Number.isSafeInteger(msg.ts) || Math.abs(now() - msg.ts) > LIMITS.skewS) throw new Error('clock_skew');
    const rec = store.getKey(msg.kid);
    if (!rec || rec.status !== 'active' || !['device', 'reviewer'].includes(rec.role)) throw new Error('unknown_key');
    if (!(await verifyWsHello(await verifyKeyFor(rec), challenge, msg.ts, msg.sig))) throw new Error('bad_signature');
    return {
      kid: rec.kid, role: rec.role, dir: rec.role === 'device' ? 'down' : 'up',
      cursor: Number.isSafeInteger(msg.cursor) && msg.cursor >= 0 ? msg.cursor : 0,
    };
  }

  const backlog = (auth) => store.listEvents(auth.dir, auth.cursor, 100, auth.role === 'device' ? auth.kid : null);

  function purge() {
    const t = now();
    store.purge({ eventsBefore: t - 30 * DAY, offersBefore: t, tasksBefore: t - 90 * DAY, keysBefore: t - DAY });
  }

  const drain = () => Promise.allSettled(background.splice(0));

  return { handle, authWsHello, backlog, purge, drain, wake };
}
