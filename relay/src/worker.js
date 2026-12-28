// Worker entry: routes /v1/{workspace}/... to the workspace Durable Object. Stateless otherwise.

import { Workspace } from './workspace-do.js';
import { WS_ID } from './protocol.js';
import { constantTimeEqual, isIssuedWorkspaceId, issueWorkspaceId } from './ws-token.js';

export { Workspace };

const json = (status, obj) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const now = Math.floor(Date.now() / 1000);
    if (url.pathname === '/v1/health') {
      return json(200, { ok: true, v: 1, caps: ['ws', 'longpoll', 'shortpoll'], server_time: now });
    }
    if (url.pathname === '/v1/time') return json(200, { server_time: now });
    const secret = env.WS_SECRET ?? env.INVITE_TOKEN;
    if (!secret) return json(503, { error: 'registration_disabled' });
    if (request.method === 'POST' && url.pathname === '/v1/new') {
      if (!env.INVITE_TOKEN) return json(503, { error: 'registration_disabled' });
      if (!(await constantTimeEqual(request.headers.get('x-sl-invite') ?? '', env.INVITE_TOKEN))) return json(403, { error: 'bad_invite' });
      return json(201, { ws: await issueWorkspaceId(secret) });
    }
    const m = url.pathname.match(/^\/v1\/([^/]+)(\/.*)?$/);
    if (!m || !WS_ID.test(m[1]) || !(await isIssuedWorkspaceId(secret, m[1]))) return json(404, { error: 'not_found' });
    if (Number(request.headers.get('content-length') ?? 0) > 1_400_000) return json(413, { error: 'too_large' });
    return env.WORKSPACE.get(env.WORKSPACE.idFromName(m[1])).fetch(request);
  },
};
