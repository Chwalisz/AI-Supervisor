// Tell which task of a chain may be worked on now, based on the bridge ledger view.
// Usage: node next.mjs --chain ID [--dir DIR]
// Exit codes: 0 task ready, 6 blocked (waiting for a decision), 7 chain halted or aborted, 8 chain complete.
import { EXIT, contractDir, fail, isId, maybeReadJson, out, parseArgs, paths } from './lib.mjs';

const args = parseArgs(process.argv.slice(2), { positional: 0, flags: { dir: 'string', chain: 'string' } });
if (!isId(args.chain)) fail(EXIT.USAGE, 'chain_required');
const view = maybeReadJson(paths(contractDir(args)).view);
const chain = view?.chains?.[args.chain];
if (!chain) fail(EXIT.USAGE, 'unknown_chain');

if (chain.status === 'HALTED' || chain.status === 'ABORTED') {
  out({ ok: false, status: chain.status, reason: chain.reason ?? null });
  process.exit(EXIT.HALTED);
}
for (const id of chain.tasks) {
  const t = view.tasks[id];
  if (t.state === 'ACCEPTED' || t.skipped) continue;
  if (t.state === 'QUEUED' || t.state === 'RUNNING') {
    out({ ok: true, status: 'READY', task_id: id, state: t.state, next_attempt: t.attempt + 1, context: t.context ?? [] });
    process.exit(EXIT.OK);
  }
  out({ ok: false, status: 'BLOCKED', waiting_for: id, state: t.state });
  process.exit(EXIT.BLOCKED);
}
out({ ok: true, status: 'DONE' });
process.exit(EXIT.DONE);
