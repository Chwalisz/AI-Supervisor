// Installation-time operations: init (register the device), pair (pin a reviewer key), process lock.

import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RelayClient } from './client.js';
import { RelayLink } from './link.js';
import { layout, loadConfig, validateConfig } from './config.js';
import { createDeviceKey, loadDeviceKey } from './keys.js';
import { Ledger } from './ledger.js';
import { SendQueue } from './sendq.js';
import { TrustStore } from './trust.js';
import { Bridge } from './engine.js';
import { ensureDir, writeJsonAtomic } from './fsutil.js';
import { generatePairingCode, pairingCodeHash, sasCode, thumbprint } from './protocol.js';

const httpTransport = (relay) => RelayClient.httpTransport(relay.replace(/\/$/, ''));

export async function initBridge({ relay, invite, label, configPath, stateDir, contractDir, isolation = 'L1', ws, allowInsecureLocalhost = false, transport, fetchImpl = fetch, now }) {
  let wsId = ws;
  if (!wsId) {
    const r = await fetchImpl(`${relay.replace(/\/$/, '')}/v1/new`, { method: 'POST', headers: { 'x-sl-invite': invite } });
    if (r.status !== 201) throw new Error(`the relay refused to create a workspace (HTTP ${r.status})`);
    wsId = (await r.json()).ws;
  }
  const cfg = { relay, ws: wsId, label, state_dir: stateDir, contract_dir: contractDir, isolation, ...(allowInsecureLocalhost ? { allow_insecure_localhost: true } : {}) };
  const errs = validateConfig(cfg);
  if (errs.length) throw new Error(`invalid configuration: ${errs.join('; ')}`);
  ensureDir(stateDir, 0o700);
  const key = await createDeviceKey(layout(cfg).keyFile);
  const client = new RelayClient({ ws: wsId, keypair: key, transport: transport ?? httpTransport(relay), now });
  const res = await client.register(invite, label);
  if (res.status !== 201) throw new Error(`registration failed: ${res.json?.error ?? res.status}`);
  writeJsonAtomic(join(stateDir, 'seq.json'), { seq: client.seq }, 0o600);
  writeJsonAtomic(configPath, cfg, 0o644);
  return cfg;
}

export async function openBridge({ configPath, cfg: given, transport, now, log }) {
  const cfg = given ? { max_attempts: 5, file_mode: 0o640, ...given } : loadConfig(configPath);
  const p = layout(cfg);
  const deviceKey = await loadDeviceKey(p.keyFile);
  const client = new RelayClient({ ws: cfg.ws, keypair: deviceKey, transport: transport ?? httpTransport(cfg.relay), now });
  const link = new RelayLink({ client });
  const trust = new TrustStore(p.trustFile, cfg.ws);
  const ledger = new Ledger({ dir: p.ledgerDir, now });
  const sendq = new SendQueue(p.sendqFile);
  const bridge = new Bridge({ cfg, paths: p, deviceKey, trust, ledger, link, sendq, now, log });
  return { bridge, cfg, client, trust, deviceKey, link, paths: p };
}

// Pins a reviewer key. The human must type the 6 digit code shown in the reviewer app:
// both sides derive it from both public keys, so a relay that swapped a key cannot produce a matching code.
export async function pairDevice({ bridge, trust, onCode, ask, pollMs = 1500, timeoutS = 600 }) {
  await bridge.init();
  if ((await bridge.flush(), bridge.sendq.length)) throw new Error('the relay is not reachable; pairing needs a working connection');
  const code = generatePairingCode();
  await bridge.makeEnvelope('pair.offer', { code_hash: await pairingCodeHash(code), label: bridge.cfg.label }, { ttl: 600 });
  await bridge.flush();
  await onCode(code, timeoutS);
  const deadline = Date.now() + timeoutS * 1000;
  let item = null;
  while (!item && Date.now() < deadline) {
    item = (await bridge.link.pairPending())[0] ?? null;
    if (!item) await new Promise((r) => setTimeout(r, pollMs));
  }
  if (!item) throw new Error('pairing timed out');
  if ((await thumbprint(item.jwk)) !== item.kid) throw new Error('the relay returned a key that does not match its identifier; pairing aborted');
  const sas = await sasCode(bridge.deviceKey.kid, item.kid, code);
  const typed = await ask({ label: item.label, kid: item.kid });
  const match = String(typed).trim() === sas;
  await bridge.makeEnvelope('pair.confirm', { reviewer_kid: item.kid, action: match ? 'confirm' : 'reject' }, { ttl: 600 });
  await bridge.flush();
  if (match) {
    trust.add(item.kid, item.jwk, item.label, bridge.now());
    bridge.writeViews();
  }
  return { paired: match, kid: item.kid, label: item.label };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
export function acquireLock(lockFile) {
  if (existsSync(lockFile)) {
    const pid = Number(readFileSync(lockFile, 'utf8'));
    if (pid && alive(pid)) throw new Error(`another bridge process is running (pid ${pid}); stop it first`);
    unlinkSync(lockFile);
  }
  writeFileSync(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
  return () => {
    try {
      unlinkSync(lockFile);
    } catch {
      /* already gone */
    }
  };
}
