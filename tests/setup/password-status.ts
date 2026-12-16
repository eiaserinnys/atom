import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

export function passwordStatusServer() {
  const status = { enabled: true as unknown, code: 200, hang: false, calls: 0 };
  const server = createServer((req, res) => {
    status.calls++;
    if (status.hang) return;
    if (req.url !== '/api/internal/auth/password-status' || req.method !== 'GET' ||
        req.headers.authorization !== 'Bearer installer') return res.writeHead(401).end();
    res.writeHead(status.code).end(JSON.stringify({ password_login_enabled: status.enabled }));
  });
  const env = { AUTH_BEARER_TOKEN: 'installer', SOULSTREAM_ORCH_URL: '' };
  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    env.SOULSTREAM_ORCH_URL = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  });
  beforeEach(() => { Object.assign(status, { enabled: true, code: 200, hang: false, calls: 0 }); });
  afterAll(() => { server.close(); server.closeAllConnections(); });
  return { status, env };
}
