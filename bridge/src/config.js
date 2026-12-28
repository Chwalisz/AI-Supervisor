// Bridge configuration and filesystem layout.
//   state_dir     private to the bridge (keys, ledger, trust, queue). Mode 0700.
//   contract_dir  shared with the agent. Layout:
//                 outbox/ (agent writes, bridge consumes), inbox/ state/ trust/ (bridge writes, agent reads)

import { join } from 'node:path';
import { WS_ID } from './protocol.js';
import { readJson } from './fsutil.js';

export const BRIDGE_VERSION = '0.1.0';

export function validateConfig(c) {
  const errs = [];
  let url;
  try {
    url = new URL(c.relay);
  } catch {
    errs.push('relay must be a URL');
  }
  if (url && url.protocol !== 'https:' && !(c.allow_insecure_localhost && ['127.0.0.1', 'localhost'].includes(url.hostname))) {
    errs.push('relay must use https (http is allowed only for localhost with allow_insecure_localhost)');
  }
  if (!WS_ID.test(c.ws ?? '')) errs.push('ws must be a 22 character workspace id');
  if (!/^[\w .-]{1,60}$/.test(c.label ?? '')) errs.push('label must be 1-60 simple characters');
  for (const k of ['state_dir', 'contract_dir']) if (typeof c[k] !== 'string' || !c[k].startsWith('/')) errs.push(`${k} must be an absolute path`);
  if (!['L0', 'L1', 'L2'].includes(c.isolation)) errs.push('isolation must be L0, L1 or L2');
  return errs;
}

export function loadConfig(path) {
  const c = readJson(path);
  if (!c) throw new Error(`cannot read config ${path}`);
  const errs = validateConfig(c);
  if (errs.length) throw new Error(`invalid config: ${errs.join('; ')}`);
  return { max_attempts: 5, file_mode: 0o640, ...c };
}

export const layout = (cfg) => ({
  keyFile: join(cfg.state_dir, 'keys', 'device.key.json'),
  trustFile: join(cfg.state_dir, 'trust.json'),
  seqFile: join(cfg.state_dir, 'seq.json'),
  cursorFile: join(cfg.state_dir, 'cursor.json'),
  sendqFile: join(cfg.state_dir, 'sendq.json'),
  ledgerDir: join(cfg.state_dir, 'ledger'),
  lockFile: join(cfg.state_dir, 'bridge.lock'),
  outbox: join(cfg.contract_dir, 'outbox'),
  inbox: join(cfg.contract_dir, 'inbox'),
  sharedState: join(cfg.contract_dir, 'state'),
  sharedTrust: join(cfg.contract_dir, 'trust'),
});
