// Reference client for the relay API. Used by tests and as the behavioural reference for the
// Android app (Kotlin) and any other client. Works in Node 22+, browsers and Workers.

import {
  KINDS, ProtocolError, checkEnvelopeShape, pairingCodeHash, parseCanonical, signEnvelope, signRequest,
  validateBody, verifyEnvelopeSignature,
} from './protocol.js';

export class RelayClient {
  constructor({ ws, keypair, transport, now = () => Math.floor(Date.now() / 1000), seq = 0 }) {
    this.ws = ws;
    this.keypair = keypair;
    this.transport = transport;
    this.now = now;
    this.seq = seq;
  }

  // transport: async (method, pathQuery, headers, body) => ({ status, text, headers })
  static httpTransport(base) {
    return async (method, pathQuery, headers, body) => {
      const res = await fetch(base + pathQuery, { method, headers, body: method === 'GET' ? undefined : body });
      return { status: res.status, text: await res.text(), headers: res.headers };
    };
  }

  async request(method, path, { query = '', body = '', headers = {}, signed = true } = {}) {
    const pathQuery = `/v1/${this.ws}${path}${query}`;
    const h = { ...headers };
    if (signed) Object.assign(h, await signRequest(this.keypair.privateKey, this.keypair.kid, method, pathQuery, body, this.now()));
    const res = await this.transport(method, pathQuery, h, body);
    let json = null;
    try {
      json = JSON.parse(res.text);
    } catch {
      /* non-JSON body */
    }
    return { status: res.status, json, text: res.text, headers: res.headers };
  }

  // Builds the canonical signed text of an envelope and consumes one sequence number.
  async envelope(kind, body, { ttl, iat } = {}) {
    const t = iat ?? this.now();
    this.seq += 1;
    return signEnvelope(this.keypair.privateKey, {
      kind, ws: this.ws, kid: this.keypair.kid, seq: this.seq, iat: t,
      exp: t + (ttl ?? Math.min(KINDS[kind].maxLife, 3600)), body,
    });
  }

  async #postEnvelope(path, kind, body, opts) {
    const text = await this.envelope(kind, body, opts);
    const r = await this.request('POST', path, { body: text, signed: false });
    return { ...r, text, result: r.json?.results?.[0] };
  }

  postEvent(kind, body, opts) {
    return this.#postEnvelope('/events', kind, body, opts);
  }
  postDecision(kind, body, opts) {
    return this.#postEnvelope('/decisions', kind, body, opts);
  }
  postRaw(path, text) {
    return this.request('POST', path, { body: text, signed: false });
  }

  async register(invite, label) {
    const text = await this.envelope('device.register', { jwk: this.keypair.jwk, label }, { ttl: 600 });
    return this.request('POST', '/register', { body: text, signed: false, headers: { 'x-sl-invite': invite } });
  }

  async pairOffer(code, label) {
    return this.postEvent('pair.offer', { code_hash: await pairingCodeHash(code), label }, { ttl: 600 });
  }
  async pairAccept(code, label) {
    const text = await this.envelope('pair.accept', { code_hash: await pairingCodeHash(code), jwk: this.keypair.jwk, label }, { ttl: 600 });
    return this.request('POST', '/pair/accept', { body: text, signed: false });
  }
  pairConfirm(reviewerKid, action = 'confirm') {
    return this.postEvent('pair.confirm', { reviewer_kid: reviewerKid, action }, { ttl: 600 });
  }
  pairPending() {
    return this.request('GET', '/pair/pending');
  }
  pairStatus() {
    return this.request('GET', '/pair/status');
  }

  poll({ cursor = 0, wait = 0, limit = 50 } = {}) {
    return this.request('GET', '/poll', { query: `?cursor=${cursor}&wait=${wait}&limit=${limit}` });
  }
  inbox({ cursor = 0, wait = 0, limit = 50 } = {}) {
    return this.request('GET', '/inbox', { query: `?cursor=${cursor}&wait=${wait}&limit=${limit}` });
  }
  tasks(states = [], limit = 50) {
    return this.request('GET', '/tasks', { query: `?states=${states.join(',')}&limit=${limit}` });
  }
  devices() {
    return this.request('GET', '/devices');
  }
  seqState() {
    return this.request('GET', '/seq');
  }
  pushRegister(registration) {
    return this.request('POST', '/push', { body: JSON.stringify(registration) });
  }
}

// Full verification of a received envelope text. resolveKey(kid, spec) returns a CryptoKey the
// caller trusts for that kid (pinned reviewer key, device key) or null.
export async function openEnvelope(text, resolveKey, { now = () => Math.floor(Date.now() / 1000), ws } = {}) {
  const env = parseCanonical(text);
  checkEnvelopeShape(env);
  if (ws && env.ws !== ws) throw new ProtocolError('ws_mismatch');
  const key = await resolveKey(env.kid, KINDS[env.kind]);
  if (!key) throw new ProtocolError('unknown_key');
  if (!(await verifyEnvelopeSignature(env, key))) throw new ProtocolError('bad_signature');
  if (env.exp <= now()) throw new ProtocolError('expired');
  validateBody(env.kind, env.body);
  return env;
}
