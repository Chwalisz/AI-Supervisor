// Workspace ids issued by the relay carry a MAC, so the Worker can reject ids it never issued
// without touching a Durable Object. This blocks creation of unlimited objects by random ids.
// id = base64url(8 random bytes || first 8 bytes of HMAC-SHA256(random)), 22 characters like any ws id.

import { b64uDecode, b64uEncode, sha256, utf8 } from './protocol.js';

async function macKey(secret) {
  return crypto.subtle.importKey('raw', await sha256(utf8(`supervisor-link/ws-mac/${secret}`)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
const mac8 = async (secret, bytes) => new Uint8Array(await crypto.subtle.sign('HMAC', await macKey(secret), bytes)).slice(0, 8);

export async function issueWorkspaceId(secret) {
  const rnd = crypto.getRandomValues(new Uint8Array(8));
  const id = new Uint8Array(16);
  id.set(rnd);
  id.set(await mac8(secret, rnd), 8);
  return b64uEncode(id);
}

export async function isIssuedWorkspaceId(secret, ws) {
  try {
    const b = b64uDecode(ws);
    if (b.length !== 16 || b64uEncode(b) !== ws) return false; // reject non-canonical aliases of the same bytes
    const expect = await mac8(secret, b.slice(0, 8));
    let d = 0;
    for (let i = 0; i < 8; i++) d |= expect[i] ^ b[8 + i];
    return d === 0;
  } catch {
    return false;
  }
}

export async function constantTimeEqual(a, b) {
  const [x, y] = await Promise.all([sha256(utf8(a)), sha256(utf8(b))]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
