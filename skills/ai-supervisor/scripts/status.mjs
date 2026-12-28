// Show whether the bridge is alive and which transport it uses.
// Usage: node status.mjs [--dir DIR]
// Exit codes: 0 healthy, 10 degraded, 20 bridge not reachable (stale or missing heartbeat).
import { EXIT, contractDir, fail, maybeReadJson, out, parseArgs, paths } from './lib.mjs';

const args = parseArgs(process.argv.slice(2), { positional: 0, flags: { dir: 'string' } });
const P = paths(contractDir(args));
const hb = maybeReadJson(P.heartbeat);
if (!hb || !Number.isSafeInteger(hb.ts)) fail(EXIT.OFFLINE, 'no_heartbeat', 'the bridge is not running or not installed');
const age = Math.floor(Date.now() / 1000) - hb.ts;
const doctor = maybeReadJson(P.transport);
const info = { ok: age <= 90, heartbeat_age_s: age, transport: hb.transport, latency_ms: hb.latency_ms, relay_ok: hb.relay_ok, isolation: hb.isolation, doctor: doctor?.status ?? null };
out(info);
if (age > 90 || hb.relay_ok === false) process.exit(EXIT.OFFLINE);
process.exit(hb.transport === 'T1' && (doctor?.status ?? 'ok') === 'ok' ? EXIT.OK : EXIT.DEGRADED);
