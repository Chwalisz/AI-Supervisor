// Tell the bridge that a task started (RUNNING) or failed technically (ERROR).
// Usage: node progress.mjs --task ID --state RUNNING|ERROR [--note TEXT] [--dir DIR] [--wait SECONDS]
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT, contractDir, fail, maybeReadJson, newFileId, out, parseArgs, paths, sleepSync, validateProgress } from './lib.mjs';

const args = parseArgs(process.argv.slice(2), { positional: 0, flags: { dir: 'string', wait: 'number', task: 'string', state: 'string', note: 'string' } });
const dir = contractDir(args);
const body = { task_id: args.task, state: args.state, ...(args.note ? { note: args.note } : {}) };
const problems = validateProgress(body);
if (problems) fail(EXIT.USAGE, 'invalid_progress', problems);

const id = newFileId();
const { outbox } = paths(dir);
mkdirSync(outbox, { recursive: true });
const tmp = join(outbox, id + '.tmp');
writeFileSync(tmp, JSON.stringify({ type: 'progress', body }), { flag: 'wx', mode: 0o660 });
chmodSync(tmp, 0o640); // the umask of the agent may be 077, the bridge reads this file as another account (group)
renameSync(tmp, join(outbox, id + '.json'));

const deadline = Date.now() + (args.wait ?? 10) * 1000;
while (Date.now() < deadline) {
  if (maybeReadJson(join(outbox, 'done', id + '.json'))) {
    out({ ok: true, id, status: 'accepted', task_id: body.task_id, state: body.state });
    process.exit(EXIT.OK);
  }
  const rejected = maybeReadJson(join(outbox, 'rejected', id + '.json'));
  if (rejected) fail(EXIT.USAGE, 'rejected_by_bridge', rejected);
  sleepSync(250);
}
fail(EXIT.OFFLINE, 'bridge_not_responding', { id });
