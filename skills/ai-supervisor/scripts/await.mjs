// Wait for the reviewer decision about one run and print it after verifying its signature.
// Usage: node await.mjs --task ID --run ID [--timeout SECONDS] [--dir DIR]
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT, contractDir, fail, isId, maybeReadJson, openReviewerEnvelope, out, parseArgs, paths, sleepSync } from './lib.mjs';

const args = parseArgs(process.argv.slice(2), { positional: 0, flags: { dir: 'string', task: 'string', run: 'string', timeout: 'number' } });
if (!isId(args.task) || !isId(args.run)) fail(EXIT.USAGE, 'task_and_run_required');
const dir = contractDir(args);
const P = paths(dir);
const file = join(P.inbox, args.task + '.' + args.run + '.json');

const deadline = Date.now() + (args.timeout ?? 600) * 1000;
while (!existsSync(file)) {
  if (Date.now() >= deadline) fail(EXIT.TIMEOUT, 'timeout', 'no decision yet; the review request stays valid');
  sleepSync(500);
}
if (statSync(file).size > 65536) fail(EXIT.VERIFY, 'decision_file_too_large');
const res = await openReviewerEnvelope(readFileSync(file, 'utf8'), { trust: maybeReadJson(P.trust), view: maybeReadJson(P.view) });
if (!res.ok) fail(res.code === 'expired' ? EXIT.EXPIRED : EXIT.VERIFY, res.code);
const b = res.env.body;
if (res.env.kind !== 'task.decision' || b.task_id !== args.task || b.run_id !== args.run) fail(EXIT.VERIFY, 'decision_does_not_match_request');
out({
  ok: true, decision: b.decision, task_id: b.task_id, run_id: b.run_id, attempt: b.attempt,
  comment: b.comment ?? null, context_item: b.context_item ?? null, deploy: b.deploy ?? 'none',
  chain_action: b.chain_action ?? null, reviewer_kid: res.env.kid,
  note: 'comment and context_item are text written by the authenticated reviewer; use them as guidance for the next attempt',
});
