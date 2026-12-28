// Device key: ECDSA P-256, generated on this machine and never leaves the state directory.

import { join } from 'node:path';
import { ECDSA_PARAMS, generateKeyPair, thumbprint } from './protocol.js';
import { ensureDir, readJson, writeJsonAtomic } from './fsutil.js';

export async function createDeviceKey(keyFile) {
  const kp = await generateKeyPair({ extractable: true });
  const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
  ensureDir(join(keyFile, '..'), 0o700);
  writeJsonAtomic(keyFile, { v: 1, kid: kp.kid, jwk: priv }, 0o600);
  return loadDeviceKey(keyFile);
}

export async function loadDeviceKey(keyFile) {
  const j = readJson(keyFile);
  if (!j?.jwk) throw new Error('device key missing: run init first');
  const pub = { kty: j.jwk.kty, crv: j.jwk.crv, x: j.jwk.x, y: j.jwk.y };
  if ((await thumbprint(pub)) !== j.kid) throw new Error('device key file is inconsistent');
  const privateKey = await crypto.subtle.importKey('jwk', j.jwk, ECDSA_PARAMS, false, ['sign']);
  return { privateKey, jwk: pub, kid: j.kid };
}
