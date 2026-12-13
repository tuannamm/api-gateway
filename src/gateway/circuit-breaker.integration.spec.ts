import { createServer } from 'node:http';
import path from 'node:path';
import { getFreePort, startEchoFixture } from '../../test/support/echo-fixture';
import { buildGateway, GatewayHandler, RegistryDiscovery, RoundRobinBalancer, RouteTable, TcpTransport } from './index';

jest.setTimeout(15000);

test('two TCP instances isolate internal errors across patterns, recover and reject locally', async () => {
  const transport = new TcpTransport();
  const send = jest.spyOn(transport, 'send');
  const servers = [];
  const instances: import('./index').Instance[] = [];
  try {
    for (const id of ['a', 'b']) {
      const port = await getFreePort();
      servers.push(await startEchoFixture(port));
      instances.push({ id, port, service: 'user', host: '127.0.0.1' });
    }
    let now = 0;
    const handler = new GatewayHandler({
      routeTable: RouteTable.from([
        { method: 'get', path: '/fail', operationId: 'user.list', successStatus: 200, requiresAuth: false },
        { method: 'get', path: '/ok/{id}', operationId: 'user.getById', successStatus: 200, requiresAuth: false },
      ]),
      discovery: { resolve: async () => instances },
      transport, balancer: new RoundRobinBalancer(), maxAttempts: 1, rpcTimeoutMs: 2000,
      circuitBreaker: { failureThreshold: 1, openMs: 30000 }, now: () => now,
    });
    const request = async (url: string) => (await handler.handle({ method: 'GET', url, headers: {} })).status;
    expect(await request('/fail')).toBe(502);
    for (let i = 0; i < 4; i++) expect(await request('/ok/1')).toBe(200);
    now += 30000;
    expect(await request('/ok/1')).toBe(200);
    expect(send.mock.calls.map(([target]) => target.id)).toEqual(['a', 'b', 'b', 'b', 'b', 'a']);
    expect(await request('/fail')).toBe(502);
    expect(await request('/fail')).toBe(502);
    expect(await request('/ok/1')).toBe(503);
    expect(send).toHaveBeenCalledTimes(8);
    handler.retainInstances(new Set(['b']));
    expect(await request('/ok/1')).toBe(200);
  } finally {
    await transport.close();
    await Promise.all(servers.map(server => server.close()));
  }
});

test('real TCP timeouts trip the breaker, business 404s do not, and timed-out half-open probes reopen', async () => {
  const transport = new TcpTransport();
  const send = jest.spyOn(transport, 'send');
  const servers = [];
  const instances: import('./index').Instance[] = [];
  try {
    for (const id of ['a', 'b']) {
      const port = await getFreePort();
      servers.push(await startEchoFixture(port));
      instances.push({ id, port, service: 'user', host: '127.0.0.1' });
    }
    let now = 0;
    const handler = new GatewayHandler({
      routeTable: RouteTable.from([
        { method: 'get', path: '/ok/{id}', operationId: 'user.getById', successStatus: 200, requiresAuth: false },
      ]),
      discovery: { resolve: async () => instances },
      transport, balancer: new RoundRobinBalancer(), maxAttempts: 1, rpcTimeoutMs: 100,
      circuitBreaker: { failureThreshold: 1, openMs: 30000 }, now: () => now,
    });
    const handle = (url: string) => handler.handle({ method: 'GET', url, headers: {} });

    // Business 404 from real TCP echo fixture never opens the breaker.
    expect((await handle('/ok/missing')).status).toBe(404);
    expect((await handle('/ok/missing')).status).toBe(404);
    expect((await handle('/ok/1')).status).toBe(200);

    // Real TCP timeouts open b at t=0 and a at t=5000.
    expect((await handle('/ok/slow')).status).toBe(504);
    now = 5000;
    expect((await handle('/ok/slow')).status).toBe(504);
    const sendsAtOpen = send.mock.calls.length;
    const allOpen = await handle('/ok/1');
    expect(allOpen.status).toBe(503);
    expect(allOpen.headers['retry-after']).toBe('25');
    expect(send).toHaveBeenCalledTimes(sendsAtOpen);

    // At t=30000, b is eligible for half-open probe while a still has 5s left.
    // Concurrent request sees b in half-open and returns 503 Retry-After: 1,
    // and the timed-out probe transitions b half-open -> open again rather than staying stuck.
    now = 30000;
    const [probe, rejected] = await Promise.all([handle('/ok/slow'), handle('/ok/1')]);
    expect(probe.status).toBe(504);
    expect(rejected).toMatchObject({ status: 503, headers: { 'retry-after': '1' } });
    const afterTimeout = await handle('/ok/1');
    expect(afterTimeout.status).toBe(503);
    expect(afterTimeout.headers['retry-after']).toBe('5');

    now = 35000;
    expect((await handle('/ok/1')).status).toBe(200);
  } finally {
    await transport.close();
    await Promise.all(servers.map(server => server.close()));
  }
});

test('buildGateway wires RegistryDiscovery removal and re-registration to reset instance breakers', async () => {
  const tcpPort = await getFreePort();
  const echo = await startEchoFixture(tcpPort);
  let snapshotInstances: Array<{ id: string; service: string; host: string; port: number; patterns: string[] }> = [
    { id: 'echo-1', service: 'echo', host: '127.0.0.1', port: tcpPort, patterns: ['user.getById', 'user.list'] },
  ];
  let version = 1;
  const registry = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', etag: `"v-${version}"` });
    res.end(JSON.stringify({ version, instances: snapshotInstances }));
  });
  await new Promise<void>((resolve) => registry.listen(0, '127.0.0.1', resolve));
  const registryPort = (registry.address() as { port: number }).port;
  const specsDir = path.resolve(__dirname, '../../test/fixtures/specs');
  const gateway = await buildGateway({
    project: 'demo',
    specsDir,
    specPath: path.join(specsDir, 'demo/openapi.yml'),
    discovery: { url: `http://127.0.0.1:${registryPort}`, pollIntervalMs: 60_000 },
    circuitBreaker: { failureThreshold: 1, openMs: 30_000 },
    rpcTimeoutMs: 2_000,
    bodyLimit: 1024,
    failoverMaxAttempts: 1,
    corsOrigins: [],
    authz: { cacheTtlMs: 30_000, cacheMaxEntries: 100 },
    port: 0,
  });

  try {
    expect((await gateway.handler.handle({ method: 'GET', url: '/users', headers: {} })).status).toBe(502);
    expect((await gateway.handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(503);

    // Instance leaves discovery -> breaker removed; re-registration creates a fresh closed breaker.
    snapshotInstances = [];
    version++;
    await (gateway.discovery as RegistryDiscovery).refresh();
    snapshotInstances = [
      { id: 'echo-1', service: 'echo', host: '127.0.0.1', port: tcpPort, patterns: ['user.getById', 'user.list'] },
    ];
    version++;
    await (gateway.discovery as RegistryDiscovery).refresh();

    expect((await gateway.handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(200);
  } finally {
    gateway.discovery.close?.();
    await gateway.transport.close();
    await echo.close();
    await new Promise<void>((resolve) => registry.close(() => resolve()));
  }
});
