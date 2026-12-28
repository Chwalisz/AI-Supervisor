// Pinned reviewer keys. The private copy (state_dir/trust.json) is authoritative.
// A derived public copy is written for the skill (contract_dir/trust/reviewer.pub.json).

import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';

export class TrustStore {
  constructor(file, ws) {
    this.file = file;
    this.ws = ws;
    const d = readJson(file) ?? { v: 1, ws, keys: [], last_seq: {} };
    this.data = d;
  }
  save() {
    writeJsonAtomic(this.file, this.data, 0o600);
  }
  add(kid, jwk, label, now) {
    if (this.data.keys.some((k) => k.kid === kid)) return;
    this.data.keys.push({ kid, jwk, label, added_at: now, revoked: false });
    this.save();
  }
  revoke(kid) {
    const k = this.data.keys.find((x) => x.kid === kid);
    if (k) k.revoked = true;
    this.save();
  }
  active(kid) {
    return this.data.keys.find((k) => k.kid === kid && !k.revoked) ?? null;
  }
  lastSeq(kid) {
    return this.data.last_seq[kid] ?? 0;
  }
  setLastSeq(kid, seq) {
    this.data.last_seq[kid] = seq;
    this.save();
  }
  exportShared(dir, mode = 0o644) {
    writeJsonAtomic(join(dir, 'reviewer.pub.json'), { v: 1, ws: this.ws, keys: this.data.keys.map(({ kid, jwk, label, revoked }) => ({ kid, jwk, label, revoked })) }, mode);
  }
}
