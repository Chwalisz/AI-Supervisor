// Self-test of the path from this machine to the relay, layer by layer, with a diagnosis for every failure.
// It only talks to the configured relay hosts, never scans the local network and never tries to evade controls.
// When the network blocks the traffic, the answer is a ready request to the network owners ("it_request").

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { join } from 'node:path';
import { signRequest } from './protocol.js';
import { ensureDir, writeAtomic, writeJsonAtomic } from './fsutil.js';
import { BRIDGE_VERSION } from './config.js';

const msNow = () => Number(process.hrtime.bigint() / 1000000n);
const LADDER = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'];
const INTEGRITY = new Set(['clock_skew', 'tls_untrusted', 'portal_or_filter', 'relay_identity_mismatch']);

export function nodeSupportsProxy(v) {
  const [maj, min] = v.split('.').map(Number);
  return (maj === 22 && min >= 21) || (maj === 24 && min >= 5) || maj >= 25;
}

let rootFps = null;
function publicRootFingerprints() {
  rootFps ??= new Set(tls.rootCertificates.map((pem) => new X509Certificate(pem).fingerprint256));
  return rootFps;
}

function tlsProbe(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const s = tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      let top = s.getPeerCertificate(true);
      const issuer = top.issuer?.O ?? top.issuer?.CN ?? 'unknown';
      for (let i = 0; i < 10 && top.issuerCertificate && top.issuerCertificate !== top; i++) top = top.issuerCertificate;
      const res = { authorized: s.authorized, authError: s.authorizationError ?? null, issuer, public_root: publicRootFingerprints().has(top.fingerprint256), protocol: s.getProtocol() };
      s.end();
      resolve(res);
    });
    s.on('error', (e) => resolve({ error: e.message }));
    s.on('timeout', () => {
      s.destroy();
      resolve({ error: 'timeout' });
    });
  });
}

function tcpProbe(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port, timeout: timeoutMs }, () => {
      s.end();
      resolve({ ok: true });
    });
    s.on('error', (e) => resolve({ ok: false, error: e.code ?? e.message }));
    s.on('timeout', () => {
      s.destroy();
      resolve({ ok: false, error: 'timeout' });
    });
  });
}

// fetch() rejects some responses (for example 407) without exposing the status, so ask again with the plain http module.
function rawStatus(urlStr, timeoutMs) {
  return new Promise((resolve) => {
    const u = new URL(urlStr);
    const req = (u.protocol === 'https:' ? https : http).request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', timeout: timeoutMs, rejectUnauthorized: false }, (res) => {
      res.resume();
      resolve({ status: res.statusCode });
    });
    req.on('error', (e) => resolve({ error: e.code ?? e.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ error: 'timeout' });
    });
    req.end();
  });
}

function wsProbe({ url, WebSocketImpl, idleS, pingS, timeoutMs }) {
  return new Promise((resolve) => {
    const t0 = msNow();
    let sock;
    try {
      sock = new WebSocketImpl(url);
    } catch (e) {
      resolve({ ok: false, error: e.message });
      return;
    }
    let stage = 'connect';
    let rtt = null;
    let sentAt = 0;
    let idleStart = 0;
    let timer;
    let pinger;
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(pinger);
      try {
        sock.close(1000, 'doctor');
      } catch {
        /* already closed */
      }
      resolve(r);
    };
    timer = setTimeout(() => finish({ ok: false, error: `timeout during ${stage}` }), timeoutMs);
    sock.onmessage = (ev) => {
      const m = String(ev.data);
      if (stage === 'connect' && m.includes('"challenge"')) {
        stage = 'ping';
        sentAt = msNow();
        sock.send('{"t":"ping"}');
      } else if (m.includes('"pong"')) {
        if (stage === 'ping') {
          rtt = msNow() - sentAt;
          stage = 'idle';
          idleStart = msNow();
          clearTimeout(timer);
          timer = setTimeout(() => finish({ ok: true, handshake_ms: sentAt - t0, rtt_ms: rtt, idle_survived_s: idleS }), idleS * 1000);
          pinger = setInterval(() => sock.send('{"t":"ping"}'), pingS * 1000);
        }
      }
    };
    sock.onclose = () => {
      if (stage === 'idle') finish({ ok: false, error: 'closed while idle', handshake_ms: sentAt - t0, rtt_ms: rtt, idle_cut_at_s: Math.round((msNow() - idleStart) / 100) / 10 });
      else finish({ ok: false, error: `closed during ${stage}` });
    };
    // A rejected handshake raises only an error event in Node, never a close event.
    sock.onerror = () => {
      if (stage === 'connect') finish({ ok: false, error: 'handshake failed' });
    };
  });
}

const maskProxy = (v) => {
  try {
    const u = new URL(v);
    u.username = '';
    u.password = '';
    return u.href;
  } catch {
    return 'invalid proxy url';
  }
};

export async function runDoctor({
  cfg, deviceKey, now = () => Math.floor(Date.now() / 1000), env = process.env, execArgv = process.execArgv,
  WebSocketImpl = globalThis.WebSocket, fetchImpl = globalThis.fetch, opts = {}, ping = null, forceDirect = false,
}) {
  const o = { timeoutMs: 8000, idleS: 45, wsPingS: 15, longPollS: 20, shortPolls: 10, ...opts };
  const url = new URL(cfg.relay);
  const secure = url.protocol === 'https:';
  const host = url.hostname;
  const port = Number(url.port || (secure ? 443 : 80));
  const base = cfg.relay.replace(/\/$/, '');
  const tests = [];
  const findings = new Set();
  const add = (id, name, ok, ms, layer, detail = {}) => tests.push({ id, name, ok, ms: Math.round(ms), layer, ...detail });
  const get = async (path, { signed = false, scoped = signed, timeoutMs = o.timeoutMs, method = 'GET', body } = {}) => {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), timeoutMs);
    const t0 = msNow();
    try {
      const headers = signed ? await signRequest(deviceKey.privateKey, deviceKey.kid, method, `/v1/${cfg.ws}${path}`, body ?? '', now()) : {};
      const r = await fetchImpl(`${base}${scoped ? `/v1/${cfg.ws}` : ''}${path}`, { method, headers, body, signal: ctl.signal });
      const text = await r.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      return { status: r.status, json, text, headers: r.headers, ms: msNow() - t0, elapsed: msNow() - t0 };
    } catch (e) {
      return { error: e.cause?.code ?? e.name ?? e.message, elapsed: msNow() - t0, aborted: e.name === 'AbortError' };
    } finally {
      clearTimeout(to);
    }
  };

  // E0 environment
  const nodeOk = nodeSupportsProxy(process.versions.node);
  if (!nodeOk) findings.add('node_too_old');
  if (process.getuid?.() === 0 && cfg.isolation !== 'L0') findings.add('running_as_root');
  add('E0', 'environment', nodeOk, 0, 'host', { node: process.versions.node, platform: process.platform, isolation: cfg.isolation });

  // E1 proxy
  const proxyVar = (secure ? env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy : env.HTTP_PROXY ?? env.http_proxy) ?? '';
  const noProxy = String(env.NO_PROXY ?? env.no_proxy ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const excluded = noProxy.some((p) => p === '*' || host === p || host.endsWith(p.replace(/^\*/, '')));
  const flag = env.NODE_USE_ENV_PROXY === '1' || execArgv.includes('--use-env-proxy');
  const proxy = { configured: Boolean(proxyVar) && !excluded, flag, active: Boolean(proxyVar) && !excluded && flag && !forceDirect, url: proxyVar ? maskProxy(proxyVar) : null };
  if (proxy.configured && !flag) findings.add('proxy_env_ignored');
  add('E1', 'proxy configuration', !findings.has('proxy_env_ignored'), 0, 'host', { proxy });

  // E2 DNS and E3 TCP
  if (proxy.active || net.isIP(host)) add('E2', 'dns', null, 0, 'dns', { skipped: proxy.active ? 'resolved by the proxy' : 'address given as IP' });
  else {
    const t0 = msNow();
    const r = await dns.lookup(host).then((a) => ({ ok: true, address: a.address }), (e) => ({ ok: false, error: e.code ?? e.message }));
    add('E2', 'dns', r.ok, msNow() - t0, 'dns', r.ok ? { address: r.address } : { error: r.error });
  }
  const target = proxy.active ? new URL(proxyVar) : { hostname: host, port };
  const tcp = await (async () => {
    const t0 = msNow();
    const r = await tcpProbe(target.hostname, Number(target.port || port), o.timeoutMs);
    add('E3', proxy.active ? 'tcp to proxy' : 'tcp', r.ok, msNow() - t0, 'tcp', r.ok ? {} : { error: r.error });
    return r;
  })();

  // E4 TLS (direct connections only: through a proxy the tunnel is opaque to this probe)
  if (secure && !proxy.active && tcp.ok) {
    const t0 = msNow();
    const r = await tlsProbe(host, port, o.timeoutMs);
    if (r.error) add('E4', 'tls', false, msNow() - t0, 'tls', { error: r.error });
    else {
      if (!r.authorized) findings.add('tls_untrusted');
      else if (!r.public_root) findings.add('tls_private_ca_trusted');
      add('E4', 'tls', r.authorized, msNow() - t0, 'tls', { issuer: r.issuer, authorized: r.authorized, public_root: r.public_root, auth_error: r.authError });
    }
  } else add('E4', 'tls', null, 0, 'tls', { skipped: secure ? (proxy.active ? 'tunnel through proxy' : 'no tcp') : 'relay uses http (development only)' });

  // E5 health and E12 clock
  let serverTime = null;
  let healthOk = false;
  if (tcp.ok) {
    const h = await get('/v1/health');
    if (h.error) {
      const raw = await rawStatus(`${base}/v1/health`, o.timeoutMs);
      if (raw.status === 407) {
        findings.add('proxy_auth_required');
        add('E5', 'http health', false, h.elapsed, 'proxy', { status: 407 });
      } else add('E5', 'http health', false, h.elapsed, 'http', { error: h.error, ...(raw.status ? { raw_status: raw.status } : {}) });
    } else if (h.status === 407) {
      findings.add('proxy_auth_required');
      add('E5', 'http health', false, h.ms, 'proxy', { status: 407 });
    } else if (h.json?.ok === true && h.json?.v === 1) {
      healthOk = true;
      serverTime = h.json.server_time ?? Number(h.headers.get('x-sl-time'));
      add('E5', 'http health', true, h.ms, 'http', { status: h.status, caps: h.json.caps });
    } else {
      findings.add(h.status === 200 ? 'portal_or_filter' : 'blocked_by_filter');
      add('E5', 'http health', false, h.ms, 'http', { status: h.status, note: h.status === 200 ? 'response is not from the relay (captive portal or filter)' : 'request refused by the network' });
    }
  } else add('E5', 'http health', false, 0, 'tcp', { skipped: 'no tcp connection' });
  if (serverTime) {
    const skew = now() - serverTime;
    if (Math.abs(skew) > 300) findings.add('clock_skew');
    else if (Math.abs(skew) > 60) findings.add('clock_skew_warn');
    add('E12', 'clock', Math.abs(skew) <= 300, 0, 'host', { skew_s: skew });
  } else add('E12', 'clock', null, 0, 'host', { skipped: 'no server time' });

  // E10 signed path: proves the relay accepts this device key (no sequence number is consumed)
  let appOk = false;
  if (healthOk) {
    const r = await get('/seq', { signed: true });
    appOk = r.status === 200 && Number.isSafeInteger(r.json?.last_seq);
    if (r.status === 401 && r.json?.error === 'clock_skew') findings.add('clock_skew');
    if (r.status === 401 && r.json?.error === 'unknown_key') findings.add('device_not_registered');
    const echo = appOk && ping ? await ping().catch((e) => ({ ok: false, error: e.message })) : null;
    add('E10', 'signed request', appOk, r.ms ?? r.elapsed, 'app', { status: r.status, ...(echo ? { echo_ok: echo.ok, echo_rtt_ms: echo.rtt_ms } : {}) });
  } else add('E10', 'signed request', false, 0, 'app', { skipped: 'health check failed' });
  add('E11', 'reviewer path', null, 0, 'app', { skipped: 'needs the reviewer app (stage 4)' });

  // E6 websocket
  let ws = { ok: false };
  if (healthOk) {
    const wsUrl = `${base.replace(/^http/, 'ws')}/v1/${cfg.ws}/ws`;
    ws = await wsProbe({ url: wsUrl, WebSocketImpl, idleS: o.idleS, pingS: o.wsPingS, timeoutMs: o.timeoutMs + o.idleS * 1000 });
    if (!ws.ok && ws.idle_cut_at_s !== undefined && ws.idle_cut_at_s > 1) {
      const shorter = Math.max(1, Math.floor(ws.idle_cut_at_s / 2));
      const again = await wsProbe({ url: wsUrl, WebSocketImpl, idleS: o.idleS, pingS: shorter, timeoutMs: o.timeoutMs + o.idleS * 1000 });
      if (again.ok) {
        findings.add('ws_idle_cut');
        ws = { ...again, ping_s: shorter, idle_cut_at_s: ws.idle_cut_at_s };
      }
    }
    if (!ws.ok) findings.add('ws_blocked');
    add('E6', 'websocket', ws.ok, ws.handshake_ms ?? 0, 'websocket', ws.ok ? { rtt_ms: ws.rtt_ms, idle_survived_s: ws.idle_survived_s, ping_s: ws.ping_s ?? o.wsPingS } : { error: ws.error, idle_cut_at_s: ws.idle_cut_at_s });
  } else add('E6', 'websocket', false, 0, 'websocket', { skipped: 'health check failed' });

  // E7 long-poll: the connection must be held open for the whole wait
  let lp = { ok: false };
  const tryLongPoll = async (waitS) => {
    const r = await get(`/poll?cursor=999999999999999&wait=${waitS}&limit=1`, { signed: true, timeoutMs: (waitS + 6) * 1000 });
    const heldS = (r.elapsed ?? 0) / 1000;
    if (r.status === 200 && heldS >= waitS - 1.5) return { ok: true, wait_s: waitS, held_s: Math.round(heldS * 10) / 10 };
    return { ok: false, wait_s: waitS, held_s: Math.round(heldS * 10) / 10, error: r.error ?? (r.status === 200 ? 'answered early' : `status ${r.status}`) };
  };
  if (healthOk && appOk) {
    lp = await tryLongPoll(o.longPollS);
    if (!lp.ok && lp.held_s >= 2) {
      const shorter = Math.max(3, Math.floor(lp.held_s * 0.7));
      if (shorter < o.longPollS) {
        const second = await tryLongPoll(shorter);
        if (second.ok) {
          findings.add('longpoll_shortened');
          lp = { ...second, cut_at_s: lp.held_s };
        }
      }
    }
    if (!lp.ok) findings.add('longpoll_cut');
    add('E7', 'long-poll', lp.ok, (lp.held_s ?? 0) * 1000, 'http', lp);
  } else add('E7', 'long-poll', false, 0, 'http', { skipped: 'no signed path' });

  // E8 short-poll and E9 upload size
  const lat = [];
  if (healthOk) for (let i = 0; i < o.shortPolls; i++) lat.push((await get('/v1/time')).ms ?? 99999);
  lat.sort((a, b) => a - b);
  const spOk = lat.length > 0 && lat[lat.length - 1] < 99999;
  add('E8', 'short-poll', spOk, lat[Math.floor(lat.length / 2)] ?? 0, 'http', { p50_ms: lat[Math.floor(lat.length / 2)] ?? null, p95_ms: lat[Math.min(lat.length - 1, Math.ceil(lat.length * 0.95) - 1)] ?? null });
  if (healthOk && appOk) {
    const up = await get('/events', { scoped: true, method: 'POST', body: '\n'.repeat(60000) });
    add('E9', 'upload 60 KB', up.status === 400 || up.status === 200, up.ms ?? up.elapsed ?? 0, 'http', { status: up.status ?? null, error: up.error });
  } else add('E9', 'upload 60 KB', false, 0, 'http', { skipped: 'no signed path' });

  // T6: alternative relay hostnames from the configuration
  const alternates = [];
  for (const alt of cfg.relay_alternates ?? []) {
    const ok = await fetchImpl(`${alt.replace(/\/$/, '')}/v1/health`, { signal: AbortSignal.timeout(o.timeoutMs) }).then((res) => res.ok, () => false);
    alternates.push({ host: new URL(alt).host, ok });
  }

  // ladder
  const wsId = proxy.active ? 'T2' : 'T1';
  const lpId = proxy.active ? 'T4' : 'T3';
  const transports = LADDER.map((id) => {
    if (id === wsId) return { id, ok: ws.ok && appOk };
    if (id === lpId) return { id, ok: lp.ok && appOk, ...(lp.wait_s ? { wait_s: lp.wait_s } : {}) };
    if (id === 'T5') return { id, ok: spOk && appOk };
    if (id === 'T6') return { id, ok: alternates.length ? alternates.some((a) => a.ok) : null, alternates };
    return { id, ok: null, note: proxy.configured ? 'not tested in this run' : 'not applicable: no proxy configured' };
  });

  return finalize({ cfg, o, tests, findings, transports, proxy, ws, lp, now });
}

function finalize({ cfg, o, tests, findings, transports, proxy, ws, lp, now }) {
  const chosen = LADDER.find((id) => transports.find((t) => t.id === id)?.ok === true) ?? null;
  const integrity = [...findings].some((f) => INTEGRITY.has(f));
  const status = !chosen ? 'fail' : chosen === 'T1' || chosen === 'T2' ? 'ok' : 'degraded';
  const exit = integrity ? 30 : status === 'fail' ? 20 : status === 'degraded' ? 10 : 0;
  const params = {
    ws_ping_s: ws.ping_s ?? Math.min(25, o.wsPingS),
    longpoll_wait_s: lp.wait_s ?? Math.min(25, o.longPollS),
    shortpoll_s: 3,
  };
  const report = {
    v: 1, tested_at: now(), bridge_version: BRIDGE_VERSION, relay: new URL(cfg.relay).host, status, chosen, exit_code: exit, integrity_problem: integrity,
    proxy_active: proxy.active, params, findings: [...findings].sort(), transports, tests,
  };
  const blocking = tests.find((t) => t.ok === false && t.layer && !t.skipped);
  report.blocked_layer = status === 'fail' || chosen !== 'T1' ? blocking?.layer ?? null : null;
  report.it_request = status === 'ok' && !integrity ? null : itRequest(report, cfg, 'en');
  report.it_request_pl = report.it_request ? itRequest(report, cfg, 'pl') : null;
  return report;
}

const LAYER_TEXT = {
  en: { dns: 'DNS resolution of the host', tcp: 'the TCP connection', tls: 'the TLS handshake', http: 'ordinary HTTPS requests', proxy: 'the HTTP proxy (authentication required)', websocket: 'WebSocket upgrades', app: 'application requests', host: 'the local environment' },
  pl: { dns: 'rozwiązywanie nazwy hosta (DNS)', tcp: 'połączenie TCP', tls: 'uzgodnienie TLS', http: 'zwykłe żądania HTTPS', proxy: 'serwer proxy (wymagane uwierzytelnianie)', websocket: 'połączenia WebSocket', app: 'żądania aplikacji', host: 'środowisko lokalne' },
};

export function itRequest(report, cfg, lang = 'en') {
  const host = report.relay;
  const where = LAYER_TEXT[lang][report.blocked_layer ?? 'http'];
  const f = new Set(report.findings);
  const lines = lang === 'pl'
    ? [
      'Temat: Prośba o zezwolenie na ruch wychodzący HTTPS dla narzędzia nadzoru pracy AI',
      `Host: ${host}, HTTPS (TCP ${host.includes(':') ? host.split(':')[1] : 443})${f.has('ws_blocked') ? ', z możliwością połączeń WebSocket lub połączeń utrzymywanych co najmniej 25 s' : ''}`,
      'Kierunek: wyłącznie wychodzący z tej maszyny; nie są potrzebne żadne porty przychodzące.',
      'Wolumen: pojedyncze kilobajty na zdarzenie; komunikaty są podpisane kryptograficznie (ECDSA P-256), bez plików i kodu źródłowego.',
      `Wynik samotestu: ruch jest blokowany lub zakłócany na poziomie: ${where}.`,
      f.has('tls_untrusted') ? 'Uwaga: certyfikat serwera nie jest zaufany na tej maszynie. Jeśli sieć stosuje inspekcję TLS, prosimy o wyłączenie jej dla tego hosta albo o dostarczenie certyfikatu firmowego CA (NODE_EXTRA_CA_CERTS).' : null,
      f.has('proxy_auth_required') ? 'Uwaga: serwer proxy wymaga uwierzytelniania, którego to narzędzie nie obsługuje. Prosimy o wyjątek dla tego hosta.' : null,
      f.has('clock_skew') ? 'Uwaga: zegar tej maszyny różni się o ponad 5 minut od czasu serwera. Prosimy o synchronizację czasu (NTP).' : null,
      'Raport samotestu w załączniku (doctor-report.json).',
    ]
    : [
      'Subject: Request to allow outbound HTTPS traffic for an AI work supervision tool',
      `Host: ${host}, HTTPS (TCP ${host.includes(':') ? host.split(':')[1] : 443})${f.has('ws_blocked') ? ', with WebSocket upgrades or connections held open for at least 25 s' : ''}`,
      'Direction: outbound from this machine only; no inbound ports are needed.',
      'Volume: a few kilobytes per event; messages are cryptographically signed (ECDSA P-256) and carry no files or source code.',
      `Self-test result: traffic is blocked or disturbed at: ${where}.`,
      f.has('tls_untrusted') ? 'Note: the server certificate is not trusted on this machine. If the network inspects TLS, please exempt this host or provide the corporate CA certificate (NODE_EXTRA_CA_CERTS).' : null,
      f.has('proxy_auth_required') ? 'Note: the proxy requires authentication that this tool does not support. Please add an exception for this host.' : null,
      f.has('clock_skew') ? 'Note: the clock of this machine differs from the server time by more than 5 minutes. Please enable time synchronization (NTP).' : null,
      'The self-test report is attached (doctor-report.json).',
    ];
  return lines.filter(Boolean).join('\n');
}

export function reportMarkdown(r, lang = 'en') {
  const pl = lang === 'pl';
  const rows = r.tests.map((t) => `| ${t.id} | ${t.name} | ${t.ok === null ? 'skipped' : t.ok ? 'ok' : 'FAIL'} | ${t.ms} ms | ${t.layer} |`).join('\n');
  return [
    `# ${pl ? 'Raport samotestu supervisor-bridge' : 'supervisor-bridge self-test report'}`,
    '',
    `- Relay: ${r.relay}`,
    `- ${pl ? 'Wynik' : 'Result'}: ${r.status} (${pl ? 'transport' : 'transport'} ${r.chosen ?? 'none'}, ${pl ? 'kod wyjścia' : 'exit code'} ${r.exit_code})`,
    `- ${pl ? 'Ustalenia' : 'Findings'}: ${r.findings.join(', ') || (pl ? 'brak' : 'none')}`,
    `- ${pl ? 'Parametry' : 'Parameters'}: ${JSON.stringify(r.params)}`,
    '',
    '| id | test | result | time | layer |',
    '|---|---|---|---|---|',
    rows,
    '',
    ...(r.it_request ? [`## ${pl ? 'Prośba do IT' : 'Request to IT'}`, '', '```text', pl ? r.it_request_pl : r.it_request, '```'] : []),
  ].join('\n');
}

export function writeReport(sharedStateDir, report) {
  ensureDir(sharedStateDir, 0o755);
  const { it_request: _a, it_request_pl: _b, tests: _c, ...summary } = report;
  writeJsonAtomic(join(sharedStateDir, 'transport.json'), { ...summary, status: report.status }, 0o644);
  writeJsonAtomic(join(sharedStateDir, 'doctor-report.json'), report, 0o644);
  writeAtomic(join(sharedStateDir, 'doctor-report.md'), reportMarkdown(report, 'en') + '\n', 0o644);
  if (report.it_request_pl) writeAtomic(join(sharedStateDir, 'doctor-report.pl.md'), reportMarkdown(report, 'pl') + '\n', 0o644);
}

// Combines a run through the configured proxy with a run without it (child process),
// so that both the direct (T1, T3) and the proxied (T2, T4) variants are known.
export function mergeDirect(viaProxy, direct) {
  const pick = (id) => (id === 'T1' || id === 'T3' ? direct : viaProxy).transports.find((t) => t.id === id);
  return finalize({
    cfg: { relay: `https://${viaProxy.relay}` }, o: { wsPingS: viaProxy.params.ws_ping_s, longPollS: viaProxy.params.longpoll_wait_s },
    tests: [...viaProxy.tests, ...direct.tests.map((t) => ({ ...t, id: `${t.id}-direct` }))],
    findings: new Set([...viaProxy.findings, ...direct.findings]), transports: LADDER.map(pick), proxy: { active: true },
    ws: { ping_s: viaProxy.params.ws_ping_s }, lp: { wait_s: viaProxy.params.longpoll_wait_s }, now: () => viaProxy.tested_at,
  });
}
