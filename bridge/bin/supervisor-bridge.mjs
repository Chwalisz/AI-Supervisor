#!/usr/bin/env node
// supervisor-bridge command line. Commands: init, pair, run, status, ledger, doctor.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { layout } from '../src/config.js';
import { acquireLock, initBridge, openBridge, pairDevice } from '../src/setup.js';
import { readJson } from '../src/fsutil.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeDirect, runDoctor, writeReport } from '../src/doctor.js';

const log = (...a) => console.error(new Date().toISOString(), ...a);
const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith('--')) flags._ = [...(flags._ ?? []), rest[i]];
  else flags[rest[i].slice(2)] = rest[i + 1]?.startsWith('--') || rest[i + 1] === undefined ? true : rest[++i];
}
const need = (name) => flags[name] ?? (console.error(`missing --${name}`), process.exit(2));
const configPath = flags.config ?? '/etc/supervisor-link/config.json';

async function prompt(text) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(text);
  } finally {
    rl.close();
  }
}

try {
  if (cmd === 'init') {
    let invite;
    if (flags['invite-file']) invite = readFileSync(flags['invite-file'], 'utf8').trim();
    else if (flags.invite === '-') invite = readFileSync(0, 'utf8').trim();
    else invite = (await prompt('Invite token: ')).trim();
    const cfg = await initBridge({
      relay: need('relay'), invite, label: need('label'), configPath, stateDir: need('state-dir'), contractDir: need('contract-dir'),
      isolation: flags.isolation ?? 'L1', allowInsecureLocalhost: Boolean(flags['allow-insecure-localhost']),
    });
    console.log(JSON.stringify({ ok: true, ws: cfg.ws, config: configPath }));
  } else if (cmd === 'pair') {
    const release = acquireLock(layout(readJson(configPath) ?? {}).lockFile);
    try {
      const { bridge, trust } = await openBridge({ configPath, log });
      const r = await pairDevice({
        bridge, trust,
        onCode: (code, ttl) => {
          const link = `supervisorlink://pair?relay=${encodeURIComponent(bridge.cfg.relay)}&ws=${bridge.cfg.ws}&code=${code}`;
          console.error(`Pairing code: ${code}  (valid ${Math.round(ttl / 60)} minutes)\nPairing link (open it on the phone or paste it into the reviewer app):\n${link}\nThen type here the 6 digit comparison code that the app shows.`);
        },
        ask: ({ label }) => prompt(`6 digit code shown in the app for "${label}": `),
      });
      console.log(JSON.stringify({ ok: r.paired, ...r }));
      process.exitCode = r.paired ? 0 : 1;
    } finally {
      release();
    }
  } else if (cmd === 'run') {
    const { cfg, bridge, paths } = await openBridge({ configPath, log });
    const release = acquireLock(paths.lockFile);
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => bridge.stop());
    log(`bridge ${cfg.label} running for workspace ${cfg.ws} (isolation ${cfg.isolation})`);
    try {
      await bridge.run();
    } finally {
      release();
    }
  } else if (cmd === 'status') {
    const { cfg, paths } = await openBridge({ configPath, log });
    const hb = readJson(join(paths.sharedState, 'heartbeat.json'));
    console.log(JSON.stringify({ ok: Boolean(hb), workspace: cfg.ws, heartbeat: hb }));
  } else if (cmd === 'ledger') {
    const { bridge } = await openBridge({ configPath, log });
    await bridge.ledger.load();
    const S = bridge.ledger.state;
    const what = flags._?.[0] ?? 'accepted';
    console.log(JSON.stringify({ accepted: S.accepted, rejected: S.rejected, releases: S.releases, chains: S.chains, tasks: S.tasks }[what] ?? { error: 'unknown list' }, null, 2));
  } else if (cmd === 'doctor') {
    const { cfg, deviceKey, paths } = await openBridge({ configPath, log });
    const opts = flags.quick ? { idleS: 8, wsPingS: 4, longPollS: 8, shortPolls: 5 } : {};
    if (flags.idle) opts.idleS = Number(flags.idle);
    if (flags.wait) opts.longPollS = Number(flags.wait);
    let report = await runDoctor({ cfg, deviceKey, opts, forceDirect: Boolean(flags.direct) });
    if (report.proxy_active && !flags.direct && !flags['no-also-direct']) {
      // second run without the proxy, in a child process, so that the direct and the proxied variants are both known
      const env = { ...process.env };
      for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NODE_USE_ENV_PROXY']) delete env[k];
      const args = [fileURLToPath(import.meta.url), 'doctor', '--config', configPath, '--json', '--direct', '--no-write', ...(flags.quick ? ['--quick'] : [])];
      const child = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
      try {
        report = mergeDirect(report, JSON.parse(child.stdout));
      } catch {
        log('could not run the direct comparison:', child.stderr.slice(0, 200));
      }
    }
    if (!flags['no-write']) writeReport(paths.sharedState, report);
    if (flags.json) console.log(JSON.stringify(report));
    else {
      const pl = flags.lang === 'pl';
      for (const t of report.tests) console.log(`${t.id.padEnd(4)} ${t.name.padEnd(20)} ${t.ok === null ? 'skipped' : t.ok ? 'ok' : 'FAIL'}${t.ms ? ` (${t.ms} ms)` : ''}${t.error ? ` ${t.error}` : ''}`);
      console.log(`\n${pl ? 'Wynik' : 'Result'}: ${report.status}, transport ${report.chosen ?? 'none'}, ${pl ? 'ustalenia' : 'findings'}: ${report.findings.join(', ') || (pl ? 'brak' : 'none')}`);
      if (report.it_request) console.log(`\n${pl ? report.it_request_pl : report.it_request}`);
    }
    process.exitCode = report.exit_code;
  } else {
    console.error('usage: supervisor-bridge <init|pair|run|status|ledger> [--config PATH] ...');
    process.exit(2);
  }
} catch (e) {
  console.error(JSON.stringify({ ok: false, error: e.message }));
  process.exit(1);
}
