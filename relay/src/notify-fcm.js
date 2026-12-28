// FCM notifier (HTTP v1): sends a data-only ping without any task content. The app wakes up, fetches the
// details from the relay with its own signed request and shows a local notification.
// Authorisation: a short-lived OAuth 2.0 token minted from a service account key (JWT bearer grant, RS256).

import { b64uEncode, utf8 } from './protocol.js';

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_HOST = 'oauth2.googleapis.com';

function pemToDer(pem) {
  const b64 = pem.replace(/-----BEGIN [A-Z ]+-----/, '').replace(/-----END [A-Z ]+-----/, '').replace(/\s+/g, '');
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function createFcmNotifier({ serviceAccountJson, fetchImpl = fetch, now = () => Math.floor(Date.now() / 1000) }) {
  let sa;
  try {
    sa = typeof serviceAccountJson === 'string' ? JSON.parse(serviceAccountJson) : serviceAccountJson;
  } catch {
    throw new Error('FCM service account is not valid JSON');
  }
  for (const k of ['client_email', 'private_key', 'project_id']) if (typeof sa?.[k] !== 'string' || !sa[k]) throw new Error(`FCM service account lacks ${k}`);
  const tokenUri = new URL(sa.token_uri ?? `https://${TOKEN_HOST}/token`);
  if (tokenUri.protocol !== 'https:' || tokenUri.hostname !== TOKEN_HOST) throw new Error('FCM token_uri must be on oauth2.googleapis.com');
  if (!/^[a-z][a-z0-9-]{4,29}$/.test(sa.project_id)) throw new Error('FCM project_id looks invalid');

  let keyPromise;
  const signingKey = () =>
    (keyPromise ??= crypto.subtle.importKey('pkcs8', pemToDer(sa.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']));
  let cached = null; // { token, expiresAt }

  async function assertion() {
    const iat = now();
    const header = b64uEncode(utf8(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
    const claims = b64uEncode(utf8(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: tokenUri.href, iat, exp: iat + 3600 })));
    const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await signingKey(), utf8(`${header}.${claims}`)));
    return `${header}.${claims}.${b64uEncode(sig)}`;
  }

  async function accessToken(force = false) {
    if (!force && cached && cached.expiresAt - 60 > now()) return cached.token;
    const res = await fetchImpl(tokenUri.href, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(await assertion())}`,
    });
    if (!res.ok) throw new Error(`FCM token request failed with HTTP ${res.status}`);
    const j = await res.json();
    if (typeof j.access_token !== 'string') throw new Error('FCM token response has no access_token');
    cached = { token: j.access_token, expiresAt: now() + (Number.isSafeInteger(j.expires_in) ? j.expires_in : 3000) };
    return cached.token;
  }

  async function post(token, deviceToken) {
    return fetchImpl(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          token: deviceToken,
          data: { t: 'review' }, // no title, no task name, no results: nothing sensitive leaves the relay
          android: { priority: 'high', ttl: '3600s', collapse_key: 'review' },
        },
      }),
    });
  }

  return {
    async send(sub) {
      if (sub.type !== 'fcm') return { ok: false, skipped: true };
      const deviceToken = sub.data?.token;
      if (typeof deviceToken !== 'string' || deviceToken.length < 20 || deviceToken.length > 400) return { ok: false, skipped: true };
      let res = await post(await accessToken(), deviceToken);
      if (res.status === 401) res = await post(await accessToken(true), deviceToken); // the cached token was revoked or expired early
      let code = null;
      if (!res.ok) {
        try {
          code = (await res.json())?.error?.details?.find((d) => d.errorCode)?.errorCode ?? null;
        } catch {
          /* body is not JSON */
        }
      }
      return { ok: res.ok, gone: res.status === 404 || code === 'UNREGISTERED', status: res.status };
    },
  };
}

// Dispatches a subscription to the notifier that handles its type.
export function createCompositeNotifier(notifiers) {
  const list = notifiers.filter(Boolean);
  if (!list.length) return null;
  return {
    async send(sub) {
      for (const n of list) {
        const r = await n.send(sub);
        if (!r?.skipped) return r;
      }
      return { ok: false, skipped: true };
    },
  };
}
