import type { INestMicroservice } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import path from 'node:path';
import { startFakeJwks, type FakeJwks } from '@lib-infrastructure/keycloak/testing';
import { JwtAuthenticator } from '../src/gateway/auth/jwt-authenticator';
import { createGatewayApp } from '../src/create-app';
import {
  CachingPermissionResolver,
  GatewayHandler,
  RpcPermissionResolver,
  loadSpec,
  RoundRobinBalancer,
  RouteTable,
  TcpTransport,
  type Gateway,
  type Instance,
  type ServiceDiscovery,
} from '../src/gateway';
import { getFreePort, startEchoFixture } from './support/echo-fixture';

/**
 * E2E: HTTP thật (Fastify inject) → gateway → TCP thật → microservice fixture.
 * Yêu cầu Node ≥ 24.9 (NestJS 12 là ESM-only, Jest chỉ load được trên Node ≥ 24.9).
 */
describe('Gateway (e2e)', () => {
  let echo: INestMicroservice;
  let app: NestFastifyApplication;
  let auth: FakeJwks;
  const bearer = (sub: string) => `Bearer ${auth.signToken({ sub })}`;

  beforeAll(async () => {
    auth = await startFakeJwks();
    const echoPort = await getFreePort();
    const deadPort = await getFreePort(); // không có ai nghe ở cổng này
    echo = await startEchoFixture(echoPort);

    const spec = await loadSpec(path.join(__dirname, 'fixtures/specs/demo/openapi.yml'));
    // Discovery giả trong bộ nhớ (thay cho RegistryDiscovery): e2e kiểm tra HTTP → TCP, không kiểm tra registry.
    const echoPatterns = ['user.getById', 'user.create', 'user.remove', 'user.list', 'user.getMe'];
    const echo1: Instance = { service: 'echo', id: 'echo-1', host: '127.0.0.1', port: echoPort };
    // Instance đã chết của cùng service: round-robin sẽ chọn nó mỗi lượt thứ hai, failover phải cứu.
    const echo2Dead: Instance = { service: 'echo', id: 'echo-2-dead', host: '127.0.0.1', port: deadPort };
    const order1: Instance = { service: 'order', id: 'order-1', host: '127.0.0.1', port: deadPort };
    const table = new Map<string, Instance[]>([
      ...echoPatterns.map((p): [string, Instance[]] => [p, [echo1, echo2Dead]]),
      ['listOrdersOfUser', [order1]],
      ['authorization.access.resolve', [echo1]],
      // "auth.login" cố ý không ai đăng ký → 503
    ]);
    const discovery: ServiceDiscovery = {
      resolve: async (pattern) => [...(table.get(pattern) ?? [])],
    };
    const transport = new TcpTransport();
    const config = {
      project: 'demo', specsDir: '', specPath: '', discovery: { url: 'http://registry.invalid', pollIntervalMs: 3_000 },
      rpcTimeoutMs: 300, bodyLimit: 1024, failoverMaxAttempts: 3, corsOrigins: [], authz: { cacheTtlMs: 30_000, cacheMaxEntries: 100 }, port: 0,
    };
    const gateway: Gateway = {
      config,
      spec,
      transport,
      discovery,
      unservedPatterns: [],
      handler: new GatewayHandler({
        routeTable: RouteTable.from(spec.routes),
        discovery,
        transport,
        balancer: new RoundRobinBalancer(),
        rpcTimeoutMs: config.rpcTimeoutMs,
        maxAttempts: config.failoverMaxAttempts,
      }),
    };

    const protectedRoutes = RouteTable.from([{ method: 'get', path: '/protected/{id}', operationId: 'user.getById', successStatus: 200, requiresAuth: true, permissions: ['users:read'] }]);
    const authzHandler = new GatewayHandler({ routeTable: protectedRoutes, discovery, transport, balancer: new RoundRobinBalancer(), rpcTimeoutMs: 300, maxAttempts: 1, authenticator: new JwtAuthenticator(auth.issuer, 'w-identity'), permissionResolver: new RpcPermissionResolver({ discovery, transport, balancer: new RoundRobinBalancer(), timeoutMs: 300, maxAttempts: 1 }) });
    // Exercise HTTP through the real RPC resolver and a TCP fixture.
    const authzApp = await createGatewayApp({ ...gateway, handler: authzHandler });
    await authzApp.init();
    await authzApp.getHttpAdapter().getInstance().ready();
    try {
      const allowed = await authzApp.inject({ method: 'GET', url: '/protected/42', headers: { authorization: bearer('allowed') } });
      const denied = await authzApp.inject({ method: 'GET', url: '/protected/42', headers: { authorization: bearer('denied') } });
      expect(allowed.statusCode).toBe(200);
      expect(denied.statusCode).toBe(403);
    } finally {
      await authzApp.close();
    }
    app = await createGatewayApp(gateway);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
    await echo?.close();
    await auth?.close();
  });

  const inject = (opts: Parameters<NestFastifyApplication['inject']>[0]) => app.inject(opts);

  it('200: translates HTTP into a flat TCP message with no double envelope and returns the service result', async () => {
    const res = await inject({ method: 'GET', url: '/users/42?tag=a&tag=b', headers: { 'x-evil': '1' } });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-request-id']).toEqual(expect.any(String));
    const { echo: received } = res.json();
    expect(received).toEqual({
      id: '42',
      tag: ['a', 'b'],
      requestId: res.headers['x-request-id'],
    });
    expect(received.params).toBeUndefined();
    expect(received.query).toBeUndefined();
    expect(received.body).toBeUndefined();
    expect(received.meta).toBeUndefined();
    expect(received.data).toBeUndefined();
    expect(JSON.stringify(received)).not.toContain('x-evil'); // header lạ không lọt xuống service
  });

  it('fails over from a dead instance: every request still succeeds', async () => {
    for (let n = 0; n < 4; n++) {
      const res = await inject({ method: 'GET', url: `/users/${n}` });
      expect(res.statusCode).toBe(200);
    }
  });

  it('keeps a valid x-request-id sent by the client', async () => {
    const res = await inject({ method: 'GET', url: '/users/1', headers: { 'x-request-id': 'trace-123' } });
    expect(res.headers['x-request-id']).toBe('trace-123');
  });

  it('201: success status comes from the spec', async () => {
    const res = await inject({ method: 'POST', url: '/users', payload: { name: 'Nam' } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ created: { name: 'Nam' } });
  });

  it('204: no body', async () => {
    const res = await inject({ method: 'DELETE', url: '/users/42' });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
  });

  it('404 from the service: business error mapped to problem+json', async () => {
    const res = await inject({ method: 'GET', url: '/users/missing' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ status: 404, code: 'USER_NOT_FOUND', detail: 'User not found' });
  });

  it.each([
    ['GET', '/nope', 404, 'ROUTE_NOT_FOUND'],
    ['PUT', '/users/42', 405, 'METHOD_NOT_ALLOWED'],
    ['GET', '/users/%E0%A4%A', 400, 'INVALID_PATH'],
    ['POST', '/auth/login', 503, 'NO_INSTANCE'],
    ['GET', '/users/7/orders', 502, 'UPSTREAM_UNAVAILABLE'],
    ['GET', '/users/me', 502, 'PATTERN_NOT_HANDLED'],
    ['GET', '/users', 502, 'UPSTREAM_ERROR'],
    ['GET', '/users/slow', 504, 'UPSTREAM_TIMEOUT'],
  ])('%s %s → %i %s', async (method, url, status, code) => {
    const res = await inject({ method: method as 'GET', url });
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ status, code, requestId: res.headers['x-request-id'] });
  });

  it('405 carries the Allow header', async () => {
    const res = await inject({ method: 'PUT', url: '/users/42' });
    expect(res.headers['allow']).toBe('DELETE, GET');
  });

  it('413 when the body exceeds the limit', async () => {
    const res = await inject({ method: 'POST', url: '/users', payload: { big: 'x'.repeat(2048) } });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  });

  it('415 for non-JSON bodies, 400 for broken JSON', async () => {
    const text = await inject({ method: 'POST', url: '/users', payload: 'hi', headers: { 'content-type': 'text/plain' } });
    expect(text.statusCode).toBe(415);
    expect(text.json()).toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE', requestId: text.headers['x-request-id'] });

    const broken = await inject({ method: 'POST', url: '/users', payload: '{"a":', headers: { 'content-type': 'application/json' } });
    expect(broken.statusCode).toBe(400);
    expect(broken.headers['content-type']).toContain('application/problem+json');
    expect(broken.json()).toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('400 VALIDATION_ERROR for reserved-key spoofing, runtime collisions, nested unsafe keys, and non-object JSON bodies', async () => {
    const spoofBody = await inject({
      method: 'POST',
      url: '/users',
      payload: { name: 'Nam', user: { sub: 'admin' }, requestId: 'forged' },
    });
    expect(spoofBody.statusCode).toBe(400);
    expect(spoofBody.json()).toMatchObject({
      status: 400,
      code: 'VALIDATION_ERROR',
      detail: 'Invalid input fields',
      details: { fields: ['requestId', 'user'] },
    });

    const spoofQuery = await inject({ method: 'GET', url: '/users/42?idempotencyKey=forged' });
    expect(spoofQuery.statusCode).toBe(400);
    expect(spoofQuery.json()).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { fields: ['idempotencyKey'] },
    });

    const pathQueryCollision = await inject({ method: 'GET', url: '/users/42?id=99' });
    expect(pathQueryCollision.statusCode).toBe(400);
    expect(pathQueryCollision.json()).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { fields: ['id'] },
    });

    const queryBodyCollision = await inject({
      method: 'POST',
      url: '/users?name=from-query',
      payload: { name: 'from-body' },
    });
    expect(queryBodyCollision.statusCode).toBe(400);
    expect(queryBodyCollision.json()).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { fields: ['name'] },
    });

    const nestedUnsafe = await inject({
      method: 'POST',
      url: '/users',
      headers: { 'content-type': 'application/json' },
      payload: '{"nested":{"prototype":{"pwn":true},"constructor":{"x":1}}}',
    });
    expect(nestedUnsafe.statusCode).toBe(400);
    expect(nestedUnsafe.json()).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { fields: ['nested.constructor', 'nested.prototype'] },
    });

    const protoQuery = await inject({ method: 'GET', url: '/users/42?__proto__=evil' });
    expect(protoQuery.statusCode).toBe(400);
    expect(protoQuery.json()).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { fields: ['__proto__'] },
    });

    for (const nonObject of ['[1,2]', 'null', '"hello"', '123']) {
      const res = await inject({
        method: 'POST',
        url: '/users',
        headers: { 'content-type': 'application/json' },
        payload: nonObject,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        code: 'VALIDATION_ERROR',
        detail: 'Invalid input fields',
        details: { fields: ['body'] },
      });
    }
  });

  it('forwards sorted permissions over TCP for resource.* routes from the real identity spec', async () => {
    const resourcePort = await getFreePort();
    const resourceEcho = await startEchoFixture(resourcePort);
    const transport = new TcpTransport();
    const inst: Instance = { service: 'resource', id: 'resource-1', host: '127.0.0.1', port: resourcePort };
    const discovery: ServiceDiscovery = { resolve: async () => [inst] };

    const identitySpec = await loadSpec(path.resolve(__dirname, '../specs/identity/openapi.yml'));
    const resolver = new CachingPermissionResolver(
      new RpcPermissionResolver({
        discovery,
        transport,
        balancer: new RoundRobinBalancer(),
        timeoutMs: 300,
        maxAttempts: 1,
      }),
      { ttlMs: 30_000, maxEntries: 100 },
    );
    const resourceGateway: Gateway = {
      config: {
        project: 'identity',
        specsDir: '',
        specPath: '',
        discovery: { url: 'http://registry.invalid', pollIntervalMs: 3_000 },
        rpcTimeoutMs: 300,
        bodyLimit: 1024,
        failoverMaxAttempts: 1,
        corsOrigins: [],
        authz: { cacheTtlMs: 30_000, cacheMaxEntries: 100 },
        port: 0,
      },
      spec: identitySpec,
      transport,
      discovery,
      unservedPatterns: [],
      handler: new GatewayHandler({
        routeTable: RouteTable.from(identitySpec.routes),
        discovery,
        transport,
        balancer: new RoundRobinBalancer(),
        rpcTimeoutMs: 300,
        maxAttempts: 1,
        authenticator: new JwtAuthenticator(auth.issuer, 'w-identity'),
        permissionResolver: resolver,
      }),
    };

    const resourceApp = await createGatewayApp(resourceGateway);
    await resourceApp.init();
    await resourceApp.getHttpAdapter().getInstance().ready();
    try {
      // Route resource.* với x-required-permissions: [] vẫn tra và forward permissions đã sắp xếp.
      const listRes = await resourceApp.inject({
        method: 'GET',
        url: '/projects?status=active&sort=name&order=asc&limit=20&cursor=eyJ2IjoxfQ',
        headers: { authorization: bearer('pm-user'), 'x-permissions': 'projects:manage-all' },
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().echo).toMatchObject({
        status: 'active',
        sort: 'name',
        order: 'asc',
        limit: '20',
        cursor: 'eyJ2IjoxfQ',
        requestId: listRes.headers['x-request-id'],
        user: {
          sub: 'pm-user',
          iss: auth.issuer,
          permissions: ['projects:create', 'timesheets:read-all'],
        },
      });
      expect(listRes.json().echo.meta).toBeUndefined();

      const anchorId = '00000000-0000-4000-8000-000000000042';
      const anchorRes = await resourceApp.inject({
        method: 'GET',
        url: `/projects?status=active&sort=key&order=desc&limit=10&anchor=${anchorId}`,
        headers: { authorization: bearer('pm-user') },
      });
      expect(anchorRes.statusCode).toBe(200);
      expect(anchorRes.json().echo).toMatchObject({
        status: 'active',
        sort: 'key',
        order: 'desc',
        limit: '10',
        anchor: anchorId,
      });

      // Route resource.* có yêu cầu permission: vừa kiểm tra vừa forward cùng tập quyền và Idempotency-Key phẳng.
      const createAllowed = await resourceApp.inject({
        method: 'POST',
        url: '/projects',
        headers: { authorization: bearer('pm-user'), 'idempotency-key': 'idem-proj-1' },
        payload: { key: 'PM', name: 'Project Management', managerId: 'pm-user' },
      });
      expect(createAllowed.statusCode).toBe(201);
      expect(createAllowed.json().echo).toEqual({
        key: 'PM',
        name: 'Project Management',
        managerId: 'pm-user',
        requestId: createAllowed.headers['x-request-id'],
        idempotencyKey: 'idem-proj-1',
        user: {
          sub: 'pm-user',
          iss: auth.issuer,
          permissions: ['projects:create', 'timesheets:read-all'],
        },
      });

      const createDenied = await resourceApp.inject({
        method: 'POST',
        url: '/projects',
        headers: { authorization: bearer('denied') },
        payload: { key: 'PM', name: 'Project Management', managerId: 'pm-user' },
      });
      expect(createDenied.statusCode).toBe(403);

      // Route directory không gắn x-forward-permissions: không forward user.permissions.
      const dirRes = await resourceApp.inject({
        method: 'GET',
        url: '/directory/users?search=nam',
        headers: { authorization: bearer('pm-user') },
      });
      expect(dirRes.statusCode).toBe(200);
      expect(dirRes.json().echo).toEqual({
        search: 'nam',
        requestId: dirRes.headers['x-request-id'],
        user: { sub: 'pm-user', iss: auth.issuer },
      });
      expect('permissions' in dirRes.json().echo.user).toBe(false);
    } finally {
      await resourceApp.close();
      await resourceEcho.close();
    }
  });
});
