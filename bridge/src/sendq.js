// Durable outbound queue. Envelopes keep their order: the relay accepts only increasing sequence numbers.

import { readJson, writeJsonAtomic } from './fsutil.js';

export class SendQueue {
  constructor(file) {
    this.file = file;
    this.items = readJson(file)?.items ?? [];
  }
  save() {
    writeJsonAtomic(this.file, { items: this.items }, 0o600);
  }
  enqueue(text, key = null) {
    if (key) this.items = this.items.filter((i) => i.key !== key); // keep only the newest of a repeating kind
    this.items.push({ text, key });
    this.save();
  }
  peek(n) {
    return this.items.slice(0, n);
  }
  ack(count) {
    this.items.splice(0, count);
    this.save();
  }
  get length() {
    return this.items.length;
  }
  maxSeq() {
    return this.items.reduce((m, i) => Math.max(m, JSON.parse(i.text).seq), 0);
  }
}
