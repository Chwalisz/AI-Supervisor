// Declare an ordered chain of tasks. Only the first task may start; the next one is released by an ACCEPT decision.
// Usage: node chain.mjs <file|-> [--dir DIR] [--wait SECONDS]
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT, contractDir, fail, maybeReadJson, newFileId, out, parseArgs, paths, readInput, sleepSync, validateChainDefine } from './lib.mjs';

const args = parseArgs(process.argv.slice(2), { positional: 1, flags: { dir: 'string', wait: 'number' } });
const dir = contractDir(args);
const body = readInput(args.positional[0]);
const problems = validateChainDefine(body);
if (problems) fail(EXIT.USAGE, 'invalid_chain', problems);

const id = newFileId();
const { outbox } = paths(dir);
mkdirSync(outbox, { recursive: true });
const tmp = join(outbox, id + '.tmp');
writeFileSync(tmp, JSON.stringify({ type: 'chain_define', body }), { flag: 'wx', mode: 0o660 });
chmodSync(tmp, 0o640); // the umask of the agent may be 077, the bridge reads this file as another account (group)
renameSync(tmp, join(outbox, id + '.json'));

const deadline = Date.now() + (args.wait ?? 10) * 1000;
while (Date.now() < deadline) {
  if (maybeReadJson(join(outbox, 'done', id + '.json'))) {
    out({ ok: true, id, status: 'accepted', chain_id: body.chain_id, tasks: body.tasks.length });
    process.exit(EXIT.OK);
  }
  const rejected = maybeReadJson(join(outbox, 'rejected', id + '.json'));
  if (rejected) fail(EXIT.USAGE, 'rejected_by_bridge', rejected);
  sleepSync(250);
}
fail(EXIT.OFFLINE, 'bridge_not_responding', { id });
