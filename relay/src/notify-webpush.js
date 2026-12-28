// Web Push notifier (VAPID, RFC 8292) sending payload-less pings.
// The ping carries no content: the client fetches details from the relay after waking up.

import { b64uEncode, utf8 } from './protocol.js';

const DEFAULT_HOSTS = ['googleapis.com', 'mozilla.com', 'push.apple.com', 'notify.windows.com'];

export function createWebPushNotifier({
  vapidPublic,
  vapidPrivateJwk,
  subject = 'mailto:admin@example.invalid',
  allowedHosts = DEFAULT_HOSTS,
  fetchImpl = fetch,
  now = () => Math.floor(Date.now() / 1000),
}) {
  let keyPromise;
  const signingKey = () =>
    (keyPromise ??= crypto.subtle.importKey('jwk', JSON.parse(vapidPrivateJwk), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']));

  async function jwt(aud) {
    const header = b64uEncode(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const claims = b64uEncode(utf8(JSON.stringify({ aud, exp: now() + 12 * 3600, sub: subject })));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await signingKey(), utf8(`${header}.${claims}`)));
    return `${header}.${claims}.${b64uEncode(sig)}`;
  }

  return {
    async send(sub) {
      if (sub.type !== 'webpush') return { ok: false, skipped: true };
      const endpoint = sub.data.endpoint;
      const u = new URL(endpoint);
      if (u.protocol !== 'https:' || !allowedHosts.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) {
        return { ok: false, skipped: true };
      }
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { authorization: `vapid t=${await jwt(u.origin)}, k=${vapidPublic}`, ttl: '3600', urgency: 'high' },
      });
      return { ok: res.ok, gone: res.status === 404 || res.status === 410, status: res.status };
    },
  };
}
