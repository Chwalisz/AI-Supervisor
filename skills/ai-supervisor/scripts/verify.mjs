// Verify a decision file written by the bridge without waiting for it.
// Usage: node verify.mjs <decision-file> [--dir DIR]
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXIT, contractDir, fail, maybeReadJson, openReviewerEnvelope, out, parseArgs, paths } from './lib.mjs';

const args = parseArgs(process.argv.slice(2), { positional: 1, flags: { dir: 'string' } });
const P = paths(contractDir(args));
const file = resolve(args.positional[0]);
let text;
try {
  if (statSync(file).size > 65536) fail(EXIT.VERIFY, 'decision_file_too_large');
  text = readFileSync(file, 'utf8');
} catch {
  fail(EXIT.USAGE, 'unreadable_file');
}
const res = await openReviewerEnvelope(text, { trust: maybeReadJson(P.trust), view: maybeReadJson(P.view) });
if (!res.ok) fail(res.code === 'expired' ? EXIT.EXPIRED : EXIT.VERIFY, res.code);
out({ ok: true, kind: res.env.kind, body: res.env.body, reviewer_kid: res.env.kid });
