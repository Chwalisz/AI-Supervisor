// Network simulator for the doctor tests: a server placed in front of the relay that behaves like
// hostile or unusual corporate middleboxes. These are simulations, not real corporate networks.
import http from 'node:http';
import net from 'node:net';

export function startFront(upstreamUrl, behavior = {}) {
  const up = new URL(upstreamUrl);
  const server = http.createServer((req, res) => {
    if (behavior.status407) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="corp"' });
      return res.end('proxy authentication required');
    }
    if (behavior.portal && req.url === '/v1/health') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html><body>Please accept the terms to use this network</body></html>');
    }
    if (behavior.blockUpgrade && /websocket/i.test(req.headers.upgrade ?? '')) {
      res.writeHead(403);
      return res.end('websocket is not allowed');
    }
    const out = http.request({ host: up.hostname, port: up.port, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    if (behavior.cutAfterMs) {
      const t = setTimeout(() => {
        out.destroy();
        req.socket.destroy();
      }, behavior.cutAfterMs);
      res.on('close', () => clearTimeout(t));
    }
    out.on('error', () => req.socket.destroy());
    req.pipe(out);
  });
  server.on('upgrade', (req, socket, head) => {
    if (behavior.blockUpgrade) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = net.connect(Number(up.port), up.hostname, () => {
      const raw = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`), '', ''].join('\r\n');
      upstream.write(raw);
      if (head?.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    let idle;
    const touch = () => {
      if (!behavior.idleCutMs) return;
      clearTimeout(idle);
      idle = setTimeout(() => {
        socket.destroy();
        upstream.destroy();
      }, behavior.idleCutMs);
    };
    socket.on('data', touch);
    upstream.on('data', touch);
    touch();
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}

// A minimal forward proxy (absolute-URI requests and CONNECT tunnels) that counts what passes through.
export function startProxy() {
  const stats = { requests: 0, connects: 0 };
  const server = http.createServer((req, res) => {
    stats.requests += 1;
    const u = new URL(req.url);
    const out = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    out.on('error', () => res.destroy());
    req.pipe(out);
  });
  server.on('connect', (req, clientSocket, head) => {
    stats.connects += 1;
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, stats, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
