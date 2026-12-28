// Durable Object: one instance per workspace. Owns the SQLite store, the relay core and the
// hibernating WebSockets (devices receive decisions, reviewers receive events).

import { DurableObject } from 'cloudflare:workers';
import { createRelay } from './relay-core.js';
import { SqliteStore } from './sqlite-store.js';
import { createWebPushNotifier } from './notify-webpush.js';
import { createCompositeNotifier, createFcmNotifier } from './notify-fcm.js';
import { b64uEncode } from './protocol.js';

const HELLO_TIMEOUT_MS = 10000;
const DAY_MS = 86400000;

export class Workspace extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = new SqliteStore(ctx.storage);
    const notifier = createCompositeNotifier([
      env.VAPID_PUBLIC && env.VAPID_PRIVATE_JWK
        ? createWebPushNotifier({ vapidPublic: env.VAPID_PUBLIC, vapidPrivateJwk: env.VAPID_PRIVATE_JWK, subject: env.VAPID_SUBJECT })
        : null,
      env.FCM_SERVICE_ACCOUNT ? createFcmNotifier({ serviceAccountJson: env.FCM_SERVICE_ACCOUNT }) : null,
    ]);
    this.relay = createRelay({
      store: this.store,
      env,
      notifier,
      onAppend: (dir, id, text, targetKid, echo) => this.fanout(dir, id, text, targetKid, echo),
    });
    // Keep-alive pings are answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const ws = url.pathname.split('/')[2] ?? '';
    if (request.headers.get('upgrade')?.toLowerCase() === 'websocket' && url.pathname === `/v1/${ws}/ws`) {
      if (!this.store.getMeta('initialized')) return new Response('not found', { status: 404 });
      return this.upgrade();
    }
    const res = await this.relay.handle(request, ws);
    this.ctx.waitUntil(this.relay.drain());
    if (this.store.getMeta('initialized') && (await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
    }
    return res;
  }

  upgrade() {
    const [client, server] = Object.values(new WebSocketPair());
    const challenge = b64uEncode(crypto.getRandomValues(new Uint8Array(16)));
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ state: 'hello', challenge, t0: Date.now() });
    server.send(JSON.stringify({ t: 'challenge', c: challenge }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const a = ws.deserializeAttachment() ?? {};
    if (a.state !== 'hello') return; // authenticated sockets only receive
    if (Date.now() - a.t0 > HELLO_TIMEOUT_MS) return ws.close(4408, 'hello_timeout');
    try {
      const auth = await this.relay.authWsHello(JSON.parse(String(message)), a.challenge);
      ws.serializeAttachment({ state: 'ok', kid: auth.kid, dir: auth.dir, role: auth.role });
      ws.send(JSON.stringify({ t: 'ready', server_time: Math.floor(Date.now() / 1000) }));
      for (const e of this.relay.backlog(auth)) {
        ws.send(JSON.stringify({ t: 'evt', id: e.id, e: e.env, ...(e.echo ? { echo: true } : {}) }));
      }
    } catch {
      ws.close(4401, 'auth_failed');
    }
  }

  fanout(dir, id, text, targetKid, echo) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a?.state !== 'ok' || a.dir !== dir) continue;
      if (dir === 'down' && targetKid && a.kid !== targetKid) continue;
      try {
        ws.send(JSON.stringify({ t: 'evt', id, e: text, ...(echo ? { echo: true } : {}) }));
      } catch {
        /* socket already gone */
      }
    }
  }

  async webSocketClose(ws, code) {
    try {
      ws.close(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000, 'bye');
    } catch {
      /* already closed */
    }
  }

  async alarm() {
    this.relay.purge();
    await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
  }
}
