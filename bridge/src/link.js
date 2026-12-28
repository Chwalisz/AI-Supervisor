// Network side: HTTP calls to the relay and the WebSocket receiver. Transport fallback lives in the bridge loop.

import { signWsHello } from './protocol.js';

export class LinkError extends Error {
  constructor(status, code, detail) {
    super(`${code}${detail ? `: ${detail}` : ''}`);
    this.status = status;
    this.code = code;
  }
}

export class RelayLink {
  constructor({ client }) {
    this.client = client;
    this.mode = 'longpoll';
    this.latencyMs = 0;
    this.ok = null;
    this.failures = 0;
  }

  async #call(fn) {
    const t0 = Date.now();
    let r;
    try {
      r = await fn();
    } catch (e) {
      this.ok = false;
      this.failures += 1;
      throw new LinkError(0, 'network', e.message);
    }
    this.latencyMs = Date.now() - t0;
    if (r.status < 200 || r.status >= 300) {
      this.ok = r.status < 500;
      if (r.status >= 500 || r.status === 429) this.failures += 1;
      throw new LinkError(r.status, r.json?.error ?? `http_${r.status}`, r.json?.detail);
    }
    this.ok = true;
    this.failures = 0;
    return r;
  }

  async post(texts) {
    return (await this.#call(() => this.client.postRaw('/events', texts.join('\n')))).json.results;
  }
  async poll(cursor, wait) {
    return (await this.#call(() => this.client.poll({ cursor, wait }))).json;
  }
  async pairPending() {
    return (await this.#call(() => this.client.pairPending())).json.items;
  }
  async lastSeq() {
    return (await this.#call(() => this.client.seqState())).json.last_seq;
  }
}

// Opens one WebSocket session. Resolves when the session ends; `ready` tells whether the handshake succeeded.
// A failed handshake may raise only an error event and never a close event, so every path ends in settle().
export function connectWs({ relayUrl, ws, keypair, getCursor, onItem, onReady = () => {}, pingS = 25, handshakeMs = 10000, now = () => Math.floor(Date.now() / 1000), WebSocketImpl = globalThis.WebSocket, log = () => {} }) {
  let sock;
  let pingTimer;
  let pongTimer;
  let hsTimer;
  let ready = false;
  let settled = false;
  let chain = Promise.resolve();
  const done = new Promise((resolve) => {
    const settle = (res) => {
      if (settled) return;
      settled = true;
      clearInterval(pingTimer);
      clearTimeout(pongTimer);
      clearTimeout(hsTimer);
      try {
        sock?.close(1000, 'bye');
      } catch {
        /* already closed */
      }
      resolve(res);
    };
    try {
      sock = new WebSocketImpl(relayUrl.replace(/^http/, 'ws') + '/v1/' + ws + '/ws');
    } catch (e) {
      log('cannot open websocket', e.message);
      settle({ ready: false, code: 0 });
      return;
    }
    hsTimer = setTimeout(() => {
      if (!ready) settle({ ready: false, code: 0, timeout: true });
    }, handshakeMs);
    sock.onmessage = (ev) => {
      let m;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (m.t === 'challenge') {
        const ts = now();
        signWsHello(keypair.privateKey, m.c, ts).then((sig) => sock.send(JSON.stringify({ t: 'hello', kid: keypair.kid, ts, sig, cursor: getCursor() })));
      } else if (m.t === 'ready') {
        ready = true;
        clearTimeout(hsTimer);
        onReady();
        pingTimer = setInterval(() => {
          sock.send('{"t":"ping"}');
          pongTimer = setTimeout(() => settle({ ready, code: 4000 }), 10000);
        }, pingS * 1000);
      } else if (m.t === 'pong') {
        clearTimeout(pongTimer);
      } else if (m.t === 'evt') {
        chain = chain.then(() => onItem({ id: m.id, env: m.e, echo: Boolean(m.echo) })).catch((e) => {
          log('ws item failed', e.message);
          settle({ ready, code: 4001 });
        });
      }
    };
    sock.onclose = (ev) => settle({ ready, code: ev.code });
    sock.onerror = () => {
      if (!ready) settle({ ready: false, code: 0 });
    };
  });
  return { done, close: () => sock?.close(1000, 'bye') };
}
