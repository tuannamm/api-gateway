import { metrics } from '@opentelemetry/api';
import { RequestContext } from '@lib-infrastructure/core';
import { JsonLogger } from '@lib-infrastructure/observability';
import type { GatewayData, GatewayUser } from '@lib-infrastructure/gateway-rpc';
import { CachingPermissionResolver } from './auth/permission-resolver';
import type { Instance, ServiceDiscovery } from './discovery/types';
import { GatewayHandler, type GatewayLogger, type IncomingRequest } from './gateway-handler';
import { RoundRobinBalancer } from './load-balancer';
import { RouteTable } from './route-table';
import {
  RpcConnectionError,
  RpcPatternNotHandledError,
  RpcRemoteError,
  RpcTimeoutError,
  type RpcTransport,
} from './transport/types';
import type { RouteDefinition } from './types';

const instance: Instance = { id: 'user-1', service: 'user', host: '127.0.0.1', port: 4001 };

const routes: RouteDefinition[] = [
  { method: 'get', path: '/users/{id}', operationId: 'user.getById', successStatus: 200, requiresAuth: false },
  { method: 'post', path: '/users/{id}', operationId: 'user.updateById', successStatus: 200, requiresAuth: false },
  { method: 'post', path: '/users', operationId: 'user.create', successStatus: 201, requiresAuth: false },
  { method: 'delete', path: '/users/{id}', operationId: 'user.remove', successStatus: 204, requiresAuth: false },
  { method: 'get', path: '/orphans', operationId: 'orphan.list', successStatus: 200, requiresAuth: false },
  { method: 'delete', path: '/projects/{projectId}/review/entries/{entryId}', operationId: 'resource.projects.review.entries.delete', successStatus: 200, requiresAuth: false },
];

type Behaviour = (pattern: string, payload: GatewayData, instance: Instance) => unknown;

/** Discovery giả: mọi pattern đều có các instance cho trước, trừ "orphan.list". */
function fakeDiscovery(instances: Instance[]): ServiceDiscovery {
  return { resolve: async (pattern) => (pattern === 'orphan.list' ? [] : [...instances]) };
}

/** Transport giả: ghi lại lần gọi, trả kết quả hoặc ném lỗi tuỳ test. */
function fakeTransport(behaviour: Behaviour) {
  const calls: { instance: Instance; pattern: string; payload: GatewayData; timeoutMs: number }[] = [];
  const transport: RpcTransport = {
    send: async (inst, pattern, payload, timeoutMs) => {
      calls.push({ instance: inst, pattern, payload: payload as GatewayData, timeoutMs });
      return behaviour(pattern, payload as GatewayData, inst);
    },
    close: async () => undefined,
  };
  return { transport, calls };
}

function setup(
  behaviour: Behaviour = () => ({ ok: true }),
  { instances = [instance], maxAttempts = 3 }: { instances?: Instance[]; maxAttempts?: number } = {},
) {
  const { transport, calls } = fakeTransport(behaviour);
  const logs: string[] = [];
  const logger: GatewayLogger = { warn: (m) => logs.push(`warn ${m}`), error: (m) => logs.push(`error ${m}`) };
  const handler = new GatewayHandler({
    routeTable: RouteTable.from(routes),
    discovery: fakeDiscovery(instances),
    transport,
    balancer: new RoundRobinBalancer(),
    rpcTimeoutMs: 1234,
    maxAttempts,
    logger,
  });
  const handle = (req: Partial<IncomingRequest>) =>
    handler.handle({ method: 'GET', url: '/', headers: {}, ...req });
  return { handle, calls, logs };
}

describe('GatewayHandler: success path', () => {
  it.each(['identity.users.create', 'identity.users.resetPassword'])('does not cache or log %s responses', async (operationId) => {
    const logs: string[] = [];
    const handler = new GatewayHandler({
      routeTable: RouteTable.from([{ method: 'post', path: '/test', operationId, successStatus: 200, requiresAuth: false }]),
      discovery: fakeDiscovery([instance]),
      transport: fakeTransport(() => ({ temporaryPassword: 'secret-password' })).transport,
      balancer: new RoundRobinBalancer(), rpcTimeoutMs: 1234, maxAttempts: 1,
      logger: { warn: (message) => logs.push(message), error: (message) => logs.push(message) },
    });
    const response = await handler.handle({ method: 'POST', url: '/test', headers: {} });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ temporaryPassword: 'secret-password' });
    expect(logs.join(' ')).not.toContain('secret-password');
  });
  it.each(['request-from-client', undefined])('keeps request context and JSON logs consistent with RPC metadata: %s', async requestId => {
    const output = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { handle, calls } = setup(async () => {
      await new Promise(resolve => setImmediate(resolve));
      new JsonLogger('Request').log('during request');
      return { requestId: RequestContext.current()?.requestId };
    });
    const response = await handle({ url: '/users/42', headers: requestId ? { 'x-request-id': requestId } : {} });
    const resolved = response.headers['x-request-id'];
    expect(resolved).toBeTruthy();
    if (requestId) expect(resolved).toBe(requestId);
    expect(calls[0].payload.requestId).toBe(resolved);
    expect(response.body).toEqual({ requestId: resolved });
    expect(JSON.parse(output.mock.calls[0][0] as string).requestId).toBe(resolved);
    expect(RequestContext.current()).toBeUndefined();
  });

  it('forwards query values as strings for every route, leaving coercion to the service', async () => {
    const { handle, calls } = setup();
    await handle({ method: 'DELETE', url: '/projects/p/review/entries/e?version=2&reviewRound=1' });
    expect(calls[0].payload).toMatchObject({ projectId: 'p', entryId: 'e', version: '2', reviewRound: '1' });
  });
  it('sends the operationId as the pattern with a flat allowlisted payload and no double envelope', async () => {
    const { handle, calls } = setup();

    await handle({
      method: 'POST',
      url: '/users?tag=a&tag=b&page=2',
      headers: { 'x-request-id': 'req-1', 'idempotency-key': 'idem-9', authorization: 'Bearer secret', 'x-user-id': 'admin' },
      body: { name: 'Nam' },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].instance).toBe(instance);
    expect(calls[0].pattern).toBe('user.create');
    expect(calls[0].timeoutMs).toBe(1234);
    expect(calls[0].payload).toEqual({
      tag: ['a', 'b'],
      page: '2',
      name: 'Nam',
      requestId: 'req-1',
      idempotencyKey: 'idem-9',
    });
    expect('params' in calls[0].payload).toBe(false);
    expect('query' in calls[0].payload).toBe(false);
    expect('body' in calls[0].payload).toBe(false);
    expect('meta' in calls[0].payload).toBe(false);
    expect('data' in calls[0].payload).toBe(false);
    expect('operationId' in calls[0].payload).toBe(false);
    expect('project' in calls[0].payload).toBe(false);
    // Header của client (kể cả danh tính giả) KHÔNG lọt xuống service.
    expect(JSON.stringify(calls[0].payload)).not.toMatch(/secret|admin/);
  });

  it('returns the success status declared in the spec, with the request id', async () => {
    const { handle } = setup(() => ({ id: 1 }));
    const res = await handle({ method: 'POST', url: '/users', headers: { 'x-request-id': 'req-2' } });

    expect(res).toEqual({
      status: 201,
      headers: { 'x-request-id': 'req-2', 'content-type': 'application/json; charset=utf-8' },
      body: { id: 1 },
    });
  });

  it('passes decoded path params flat on data', async () => {
    const { handle, calls } = setup();
    await handle({ url: '/users/Nguy%E1%BB%85n' });
    expect(calls[0].payload.id).toBe('Nguyễn');
  });

  it('returns 204 without a body', async () => {
    const { handle } = setup(() => 'ignored');
    const res = await handle({ method: 'DELETE', url: '/users/1' });
    expect(res.status).toBe(204);
    expect(res.body).toBeUndefined();
    expect(res.headers['content-type']).toBeUndefined();
  });

  it('turns an undefined result into a JSON null body', async () => {
    const { handle } = setup(() => undefined);
    expect((await handle({ url: '/users/1' })).body).toBeNull();
  });

  it('generates a request id when the client sends none', async () => {
    const { handle, calls } = setup();
    const res = await handle({ url: '/users/1' });
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[0].payload.requestId).toBe(res.headers['x-request-id']);
  });

  it('ignores an over-long Idempotency-Key', async () => {
    const { handle, calls } = setup();
    await handle({ url: '/users/1', headers: { 'idempotency-key': 'k'.repeat(256) } });
    expect(calls[0].payload.idempotencyKey).toBeUndefined();
  });
});

describe('GatewayHandler: error mapping (RFC 9457)', () => {
  async function expectProblem(
    res: Awaited<ReturnType<ReturnType<typeof setup>['handle']>>,
    status: number,
    code: string,
  ) {
    expect(res.status).toBe(status);
    expect(res.headers['content-type']).toBe('application/problem+json');
    expect(res.body).toMatchObject({ type: 'about:blank', status, code, requestId: res.headers['x-request-id'] });
  }

  it('404 when no route matches, without calling any service', async () => {
    const { handle, calls } = setup();
    const res = await handle({ url: '/nope?x=1' });
    await expectProblem(res, 404, 'ROUTE_NOT_FOUND');
    expect(res.body).toMatchObject({ instance: '/nope' });
    expect(calls).toHaveLength(0);
  });

  it('405 with an Allow header', async () => {
    const { handle } = setup();
    const res = await handle({ method: 'PATCH', url: '/users/1' });
    await expectProblem(res, 405, 'METHOD_NOT_ALLOWED');
    expect(res.headers.allow).toBe('DELETE, GET, POST');
  });

  it('400 for malformed percent-encoding', async () => {
    const { handle } = setup();
    await expectProblem(await handle({ url: '/users/%E0%A4%A' }), 400, 'INVALID_PATH');
  });

  it('503 when no instance handles the pattern (and logs it)', async () => {
    const { handle, calls, logs } = setup();
    await expectProblem(await handle({ url: '/orphans' }), 503, 'NO_INSTANCE');
    expect(calls).toHaveLength(0);
    expect(logs.join()).toContain('orphan.list');
  });

  it('504 on timeout', async () => {
    const { handle } = setup((pattern) => {
      throw new RpcTimeoutError(pattern, instance, 1234);
    });
    await expectProblem(await handle({ url: '/users/1' }), 504, 'UPSTREAM_TIMEOUT');
  });

  it('502 when the service is unreachable', async () => {
    const { handle } = setup(() => {
      throw new RpcConnectionError(instance, new Error('connect ECONNREFUSED'), false);
    });
    await expectProblem(await handle({ url: '/users/1' }), 502, 'UPSTREAM_UNAVAILABLE');
  });

  it('502 when the service has no handler for the pattern (and logs it)', async () => {
    const { handle, logs } = setup((pattern) => {
      throw new RpcPatternNotHandledError(pattern, instance);
    });
    await expectProblem(await handle({ url: '/users/1' }), 502, 'PATTERN_NOT_HANDLED');
    expect(logs.join()).toContain('no handler for pattern "user.getById"');
  });

  it('uses status, code, message and details from a contract-compliant service error', async () => {
    const { handle } = setup((pattern) => {
      throw new RpcRemoteError(pattern, instance, {
        statusCode: 409,
        message: 'Email taken',
        code: 'EMAIL_TAKEN',
        details: { field: 'email' },
      });
    });
    const res = await handle({ url: '/users/1' });
    await expectProblem(res, 409, 'EMAIL_TAKEN');
    expect(res.body).toMatchObject({ detail: 'Email taken', details: { field: 'email' } });
  });

  it.each([
    ['NestJS default for a plain Error', { status: 'error', message: 'Internal server error' }],
    ['statusCode out of range', { statusCode: 200, code: 'OK', message: 'ok?' }],
    ['a string', 'boom'],
    ['missing code', { statusCode: 409, message: 'secret conflict detail', details: { secret: 'x' } }],
    ['numeric code', { statusCode: 409, code: 409, message: 'secret conflict detail', details: { secret: 'x' } }],
    ['empty code', { statusCode: 403, code: '', message: 'secret forbidden detail', details: { secret: 'x' } }],
    ['whitespace code', { statusCode: 403, code: '   ', message: 'secret forbidden detail', details: { secret: 'x' } }],
    ['missing message', { statusCode: 409, code: 'CONFLICT', details: { secret: 'x' } }],
    ['non-string message', { statusCode: 409, code: 'CONFLICT', message: { secret: 'obj' }, details: { secret: 'x' } }],
  ])('502 UPSTREAM_ERROR for a non-contract service error (%s)', async (_label, payload) => {
    const { handle } = setup((pattern) => {
      throw new RpcRemoteError(pattern, instance, payload);
    });
    const res = await handle({ url: '/users/1' });
    await expectProblem(res, 502, 'UPSTREAM_ERROR');
    expect(res.body).toMatchObject({ detail: 'The service failed to process the request' });
    expect(res.body).not.toHaveProperty('details');
    expect(JSON.stringify(res.body)).not.toContain('secret');
    expect(JSON.stringify(res.body)).not.toContain('Internal server error');
    expect(JSON.stringify(res.body)).not.toContain('boom');
  });

  it('500 for unexpected gateway errors, without leaking details', async () => {
    const { handle, logs } = setup(() => {
      throw new TypeError('secret internal detail');
    });
    const res = await handle({ url: '/users/1' });
    await expectProblem(res, 500, 'INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('secret internal detail');
    expect(logs.join()).toContain('secret internal detail');
  });
});

describe('GatewayHandler: load balancing and failover', () => {
  const i1: Instance = { id: 'user-1', service: 'user', host: '127.0.0.1', port: 4001 };
  const i2: Instance = { id: 'user-2', service: 'user', host: '127.0.0.1', port: 4002 };
  const i3: Instance = { id: 'user-3', service: 'user', host: '127.0.0.1', port: 4003 };

  /** Lỗi "chưa kết nối được" (an toàn để thử instance khác) hoặc "đứt giữa chừng" (không an toàn). */
  const refused = (inst: Instance) => new RpcConnectionError(inst, new Error('connect ECONNREFUSED'), false);
  const reset = (inst: Instance) => new RpcConnectionError(inst, new Error('read ECONNRESET'), true);

  it('spreads requests across instances in turn', async () => {
    const { handle, calls } = setup(undefined, { instances: [i1, i2] });
    for (let n = 0; n < 4; n++) await handle({ url: '/users/1' });
    expect(calls.map((c) => c.instance.id)).toEqual(['user-1', 'user-2', 'user-1', 'user-2']);
  });

  it('fails over to the next instance when the request was never delivered', async () => {
    const { handle, calls, logs } = setup(
      (_pattern, _payload, inst) => {
        if (inst.id === 'user-1') throw refused(inst);
        return { servedBy: inst.id };
      },
      { instances: [i1, i2] },
    );

    const res = await handle({ method: 'POST', url: '/users', body: { name: 'Nam' } });

    expect(res.status).toBe(201); // POST vẫn failover được: service chưa hề nhận request
    expect(res.body).toEqual({ servedBy: 'user-2' });
    expect(calls.map((c) => c.instance.id)).toEqual(['user-1', 'user-2']);
    expect(calls[1].payload).toBe(calls[0].payload); // cùng một payload, cùng requestId
    expect(logs.join()).toContain('failing over to the next instance');
  });

  it('does NOT fail over when the connection broke after sending (may have been processed)', async () => {
    const { handle, calls } = setup(
      (_pattern, _payload, inst) => {
        throw reset(inst);
      },
      { instances: [i1, i2] },
    );
    const res = await handle({ method: 'POST', url: '/users', body: {} });
    expect(res.status).toBe(502);
    expect(calls).toHaveLength(1);
  });

  it('does NOT fail over on timeout', async () => {
    const { handle, calls } = setup(
      (pattern, _payload, inst) => {
        throw new RpcTimeoutError(pattern, inst, 1234);
      },
      { instances: [i1, i2] },
    );
    expect((await handle({ url: '/users/1' })).status).toBe(504);
    expect(calls).toHaveLength(1);
  });

  it('does NOT fail over on a business error from the service', async () => {
    const { handle, calls } = setup(
      (pattern, _payload, inst) => {
        throw new RpcRemoteError(pattern, inst, { statusCode: 404, message: 'nope', code: 'USER_NOT_FOUND' });
      },
      { instances: [i1, i2] },
    );
    expect((await handle({ url: '/users/1' })).status).toBe(404);
    expect(calls).toHaveLength(1);
  });

  it('returns 502 and lists every instance tried when none is reachable', async () => {
    const { handle, calls, logs } = setup(
      (_pattern, _payload, inst) => {
        throw refused(inst);
      },
      { instances: [i1, i2] },
    );
    const res = await handle({ url: '/users/1' });
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(calls).toHaveLength(2);
    expect(logs.join()).toContain('all 2 instance(s) unreachable: user-1, user-2');
  });

  it('respects maxAttempts', async () => {
    const { handle, calls } = setup(
      (_pattern, _payload, inst) => {
        throw refused(inst);
      },
      { instances: [i1, i2, i3], maxAttempts: 2 },
    );
    expect((await handle({ url: '/users/1' })).status).toBe(502);
    expect(calls).toHaveLength(2);
  });

  it('maxAttempts = 1 disables failover', async () => {
    const { handle, calls } = setup(
      (_pattern, _payload, inst) => {
        if (inst.id === 'user-1') throw refused(inst);
        return { ok: true };
      },
      { instances: [i1, i2], maxAttempts: 1 },
    );
    expect((await handle({ url: '/users/1' })).status).toBe(502);
    expect(calls).toHaveLength(1);
  });
});


describe('GatewayHandler: permission check', () => {
  const protectedRoutes: RouteDefinition[] = [
    { method: 'get', path: '/users', operationId: 'users.list', successStatus: 200, requiresAuth: true, permissions: ['users:read'] },
    { method: 'post', path: '/users', operationId: 'users.create', successStatus: 201, requiresAuth: true, permissions: ['users:read', 'users:write'] },
    { method: 'get', path: '/me', operationId: 'me.get', successStatus: 200, requiresAuth: true, permissions: [] },
    { method: 'get', path: '/open', operationId: 'open.get', successStatus: 200, requiresAuth: false },
  ];

  function build(permissionsOf?: (id: string) => Promise<ReadonlySet<string>>) {
    const { transport, calls } = fakeTransport(() => ({ ok: true }));
    const lookups: string[] = [];
    const logs: string[] = [];
    const handler = new GatewayHandler({
      authenticator: { authenticate: async () => ({ sub: 'alice', iss: 'issuer' }) },
      ...(permissionsOf && {
        permissionResolver: {
          permissionsOf: async (id) => {
            lookups.push(id);
            return permissionsOf(id);
          },
        },
      }),
      routeTable: RouteTable.from(protectedRoutes),
      discovery: fakeDiscovery([instance]),
      transport,
      balancer: new RoundRobinBalancer(),
      rpcTimeoutMs: 1000,
      maxAttempts: 1,
      logger: { warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    });
    const handle = (method: string, url: string, body?: unknown) =>
      handler.handle({ method, url, headers: { authorization: 'Bearer t' }, body });
    return { handle, calls, lookups, logs };
  }

  it('forwards the request when every required permission is granted', async () => {
    const { handle, calls, lookups } = build(async () => new Set(['users:read', 'users:write']));
    expect((await handle('POST', '/users', {})).status).toBe(201);
    expect(calls).toHaveLength(1);
    expect(lookups).toEqual(['alice']);
  });

  it('returns 403 and never dispatches when a permission is missing (AND semantics)', async () => {
    const { handle, calls } = build(async () => new Set(['users:read']));
    const res = await handle('POST', '/users', {});
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(JSON.stringify(res.body)).not.toContain('users:write');
    expect(calls).toHaveLength(0);
  });

  it('skips the lookup when the route only needs authentication', async () => {
    const { handle, lookups } = build(async () => new Set());
    expect((await handle('GET', '/me')).status).toBe(200);
    expect(lookups).toEqual([]);
  });

  it('fails closed with 503 when the lookup fails, without leaking the cause', async () => {
    const { handle, calls, logs } = build(async () => {
      throw new Error('mongodb://secret@host');
    });
    const res = await handle('GET', '/users');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'AUTHZ_UNAVAILABLE' });
    expect(JSON.stringify(res.body)).not.toContain('secret');
    expect(logs.join(' ')).toContain('permission lookup failed');
    expect(calls).toHaveLength(0);
  });

  it('fails closed with 503 when a route needs permissions but no resolver exists', async () => {
    const { handle, calls } = build();
    expect((await handle('GET', '/users')).status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  it('does not consult the resolver for public routes', async () => {
    const { handle, lookups } = build(async () => new Set());
    expect((await handle('GET', '/open')).status).toBe(200);
    expect(lookups).toEqual([]);
  });
});

describe('GatewayHandler: x-forward-permissions', () => {
  const forwardRoutes: RouteDefinition[] = [
    {
      method: 'get',
      path: '/projects',
      operationId: 'resource.projects.list',
      successStatus: 200,
      requiresAuth: true,
      permissions: [],
      forwardPermissions: true,
    },
    {
      method: 'post',
      path: '/projects',
      operationId: 'resource.projects.create',
      successStatus: 201,
      requiresAuth: true,
      permissions: ['projects:create'],
      forwardPermissions: true,
    },
    {
      method: 'get',
      path: '/directory/users',
      operationId: 'identity.directory.list',
      successStatus: 200,
      requiresAuth: true,
      permissions: [],
    },
    {
      method: 'get',
      path: '/users',
      operationId: 'identity.users.list',
      successStatus: 200,
      requiresAuth: true,
      permissions: ['users:read'],
    },
    {
      method: 'get',
      path: '/public',
      operationId: 'public.ping',
      successStatus: 200,
      requiresAuth: false,
      forwardPermissions: true,
    },
  ];

  function build({
    permissionsOf,
    authenticatedUser = { sub: 'alice', iss: 'issuer' },
    useCache = false,
  }: {
    permissionsOf?: (id: string) => Promise<ReadonlySet<string>>;
    authenticatedUser?: GatewayUser;
    useCache?: boolean;
  } = {}) {
    const { transport, calls } = fakeTransport(() => ({ ok: true }));
    const lookups: string[] = [];
    const logs: string[] = [];
    const rawResolver = permissionsOf
      ? {
          permissionsOf: async (id: string) => {
            lookups.push(id);
            return permissionsOf(id);
          },
        }
      : undefined;
    const permissionResolver =
      rawResolver && useCache
        ? new CachingPermissionResolver(rawResolver, { ttlMs: 30_000, maxEntries: 100 })
        : rawResolver;
    const handler = new GatewayHandler({
      authenticator: { authenticate: async () => authenticatedUser },
      ...(permissionResolver && { permissionResolver }),
      routeTable: RouteTable.from(forwardRoutes),
      discovery: fakeDiscovery([instance]),
      transport,
      balancer: new RoundRobinBalancer(),
      rpcTimeoutMs: 1000,
      maxAttempts: 1,
      logger: { warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    });
    const handle = (
      method: string,
      url: string,
      opts: { headers?: Record<string, string>; body?: unknown } = {},
    ) =>
      handler.handle({
        method,
        url,
        headers: { authorization: 'Bearer t', ...opts.headers },
        body: opts.body,
      });
    return { handle, calls, lookups, logs };
  }

  it('resolves and forwards sorted user.permissions even when required permissions are empty', async () => {
    const { handle, calls, lookups } = build({
      permissionsOf: async () => new Set(['timesheets:read-all', 'projects:create', 'projects:read-all']),
    });
    const res = await handle('GET', '/projects');
    expect(res.status).toBe(200);
    expect(lookups).toEqual(['alice']);
    expect(calls[0].payload.user).toEqual({
      sub: 'alice',
      iss: 'issuer',
      permissions: ['projects:create', 'projects:read-all', 'timesheets:read-all'],
    });
  });

  it('forwards an empty array when the user has no permissions on a flagged route', async () => {
    const { handle, calls } = build({ permissionsOf: async () => new Set() });
    const res = await handle('GET', '/projects');
    expect(res.status).toBe(200);
    expect(calls[0].payload.user?.permissions).toEqual([]);
  });

  it('resolves once when a route both requires and forwards permissions, and enforces 403', async () => {
    const allowed = build({
      permissionsOf: async () => new Set(['projects:read-all', 'projects:create']),
    });
    expect((await allowed.handle('POST', '/projects', { body: { key: 'PM' } })).status).toBe(201);
    expect(allowed.lookups).toEqual(['alice']);
    expect(allowed.calls[0].payload.user?.permissions).toEqual(['projects:create', 'projects:read-all']);

    const denied = build({ permissionsOf: async () => new Set(['projects:read-all']) });
    expect((await denied.handle('POST', '/projects', { body: { key: 'PM' } })).status).toBe(403);
    expect(denied.calls).toHaveLength(0);
  });

  it('omits user.permissions on routes without x-forward-permissions', async () => {
    const { handle, calls, lookups } = build({
      permissionsOf: async () => new Set(['users:read', 'projects:manage-all']),
    });
    expect((await handle('GET', '/directory/users')).status).toBe(200);
    expect(lookups).toEqual([]);
    expect('permissions' in (calls[0].payload.user ?? {})).toBe(false);

    expect((await handle('GET', '/users')).status).toBe(200);
    expect(lookups).toEqual(['alice']);
    expect('permissions' in (calls[1].payload.user ?? {})).toBe(false);
  });

  it('prevents untrusted claims or headers from injecting user.permissions or extra claims', async () => {
    const untrustedUser = {
      sub: 'alice',
      iss: 'issuer',
      permissions: ['projects:manage-all'],
      role: 'admin',
    } as GatewayUser;

    const unflagged = build({
      authenticatedUser: untrustedUser,
      permissionsOf: async () => new Set(['projects:read-all']),
    });
    const unflaggedRes = await unflagged.handle('GET', '/directory/users', {
      headers: { 'x-permissions': 'projects:manage-all', 'x-user-permissions': 'projects:delete' },
    });
    expect(unflaggedRes.status).toBe(200);
    expect(unflagged.calls[0].payload.user).toEqual({ sub: 'alice', iss: 'issuer' });
    expect('permissions' in (unflagged.calls[0].payload.user ?? {})).toBe(false);

    const flagged = build({
      authenticatedUser: untrustedUser,
      permissionsOf: async () => new Set(['projects:read-all']),
    });
    const flaggedRes = await flagged.handle('GET', '/projects', {
      headers: { 'x-permissions': 'projects:manage-all' },
    });
    expect(flaggedRes.status).toBe(200);
    expect(flagged.calls[0].payload.user).toEqual({
      sub: 'alice',
      iss: 'issuer',
      permissions: ['projects:read-all'],
    });
  });

  it('rejects client attempts to spoof user via body or query with 400 VALIDATION_ERROR', async () => {
    const { handle, calls } = build({
      permissionsOf: async () => new Set(['projects:create', 'projects:read-all']),
    });

    const bodySpoof = await handle('POST', '/projects', {
      body: { user: { permissions: ['projects:manage-all'] } },
    });
    expect(bodySpoof.status).toBe(400);
    expect(bodySpoof.body).toMatchObject({
      code: 'VALIDATION_ERROR',
      detail: 'Invalid input fields',
      details: { fields: ['user'] },
    });

    const querySpoof = await handle('GET', '/projects?user=admin');
    expect(querySpoof.status).toBe(400);
    expect(querySpoof.body).toMatchObject({
      code: 'VALIDATION_ERROR',
      detail: 'Invalid input fields',
      details: { fields: ['user'] },
    });
    expect(calls).toHaveLength(0);
  });

  it('fails closed with 503 when resolver fails or is missing on a flagged route with empty required permissions', async () => {
    const failing = build({
      permissionsOf: async () => {
        throw new Error('authz down');
      },
    });
    const failedRes = await failing.handle('GET', '/projects');
    expect(failedRes.status).toBe(503);
    expect(failedRes.body).toMatchObject({ code: 'AUTHZ_UNAVAILABLE' });
    expect(failing.calls).toHaveLength(0);

    const missing = build();
    const missingRes = await missing.handle('GET', '/projects');
    expect(missingRes.status).toBe(503);
    expect(missingRes.body).toMatchObject({ code: 'AUTHZ_UNAVAILABLE' });
    expect(missing.calls).toHaveLength(0);
  });

  it('reuses the cached permission resolver across flagged requests', async () => {
    const { handle, calls, lookups } = build({
      permissionsOf: async () => new Set(['projects:read-all', 'projects:create']),
      useCache: true,
    });
    expect((await handle('GET', '/projects')).status).toBe(200);
    expect((await handle('POST', '/projects', { body: {} })).status).toBe(201);
    expect(lookups).toEqual(['alice']);
    expect(calls[0].payload.user?.permissions).toEqual(['projects:create', 'projects:read-all']);
    expect(calls[1].payload.user?.permissions).toEqual(['projects:create', 'projects:read-all']);
  });

  it('never resolves or attaches permissions for public routes', async () => {
    const { handle, calls, lookups } = build({
      permissionsOf: async () => new Set(['projects:manage-all']),
    });
    expect((await handle('GET', '/public')).status).toBe(200);
    expect(lookups).toEqual([]);
    expect(calls[0].payload.user).toBeUndefined();
  });
});


describe('GatewayHandler: CORS', () => {
  const ORIGIN = 'http://localhost:3001';
  function build(corsOrigins?: string[]) {
    const { transport, calls } = fakeTransport(() => ({ ok: true }));
    const authenticate = jest.fn(async () => ({ sub: 'alice', iss: 'issuer' }));
    const handler = new GatewayHandler({
      authenticator: { authenticate },
      ...(corsOrigins && { corsOrigins }),
      routeTable: RouteTable.from([
        { method: 'get', path: '/me', operationId: 'me.get', successStatus: 200, requiresAuth: true, permissions: [] },
      ]),
      discovery: fakeDiscovery([instance]),
      transport,
      balancer: new RoundRobinBalancer(),
      rpcTimeoutMs: 1000,
      maxAttempts: 1,
    });
    return { handler, calls, authenticate };
  }
  const preflight = (origin?: string) => ({
    method: 'OPTIONS',
    url: '/me',
    headers: {
      ...(origin && { origin }),
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'authorization',
    },
  });

  it('answers an allowed preflight with 204 before authentication, without dispatching', async () => {
    const { handler, calls, authenticate } = build([ORIGIN]);
    const res = await handler.handle(preflight(ORIGIN));
    expect(res.status).toBe(204);
    expect(res.headers).toMatchObject({
      'access-control-allow-origin': ORIGIN,
      'access-control-allow-headers': expect.stringContaining('authorization'),
      vary: 'Origin',
    });
    expect(res.headers['access-control-allow-origin']).not.toBe('*');
    expect(authenticate).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('rejects a preflight from an unknown origin with 403 and no CORS headers', async () => {
    const { handler } = build([ORIGIN]);
    const res = await handler.handle(preflight('http://evil.example'));
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'CORS_ORIGIN_NOT_ALLOWED' });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('adds CORS headers to a real response only for an allowed origin', async () => {
    const { handler } = build([ORIGIN]);
    const ok = await handler.handle({ method: 'GET', url: '/me', headers: { origin: ORIGIN, authorization: 'Bearer t' } });
    expect(ok.status).toBe(200);
    expect(ok.headers).toMatchObject({
      'access-control-allow-origin': ORIGIN,
      'access-control-expose-headers': 'x-request-id',
      vary: 'Origin',
    });
    const other = await handler.handle({ method: 'GET', url: '/me', headers: { origin: 'http://evil.example', authorization: 'Bearer t' } });
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
    expect(other.headers.vary).toBe('Origin');
  });

  it('keeps CORS headers on error responses so the browser can read the problem', async () => {
    const { handler } = build([ORIGIN]);
    const res = await handler.handle({ method: 'GET', url: '/missing', headers: { origin: ORIGIN } });
    expect(res.status).toBe(404);
    expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
  });

  it('is disabled when no origin is configured', async () => {
    const { handler } = build();
    const res = await handler.handle({ method: 'GET', url: '/me', headers: { origin: ORIGIN, authorization: 'Bearer t' } });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers.vary).toBeUndefined();
    expect((await handler.handle(preflight(ORIGIN))).status).toBe(405);
  });
});

describe('GatewayHandler: flat input validation and security', () => {
  it.each(['user', 'requestId', 'idempotencyKey'])(
    'rejects reserved key %p in body with 400 VALIDATION_ERROR without dispatching',
    async (key) => {
      const { handle, calls } = setup();
      const res = await handle({ method: 'POST', url: '/users', body: { name: 'Nam', [key]: 'spoofed' } });
      expect(res.status).toBe(400);
      expect(res.headers['content-type']).toBe('application/problem+json');
      expect(res.body).toMatchObject({
        status: 400,
        code: 'VALIDATION_ERROR',
        detail: 'Invalid input fields',
        details: { fields: [key] },
      });
      expect(calls).toHaveLength(0);
    },
  );

  it.each(['user', 'requestId', 'idempotencyKey'])(
    'rejects reserved key %p in query with 400 VALIDATION_ERROR without dispatching',
    async (key) => {
      const { handle, calls } = setup();
      const res = await handle({ method: 'GET', url: `/users/42?${key}=spoofed` });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        status: 400,
        code: 'VALIDATION_ERROR',
        detail: 'Invalid input fields',
        details: { fields: [key] },
      });
      expect(calls).toHaveLength(0);
    },
  );

  it('allows nested keys named like reserved gateway metadata inside body', async () => {
    const { handle, calls } = setup();
    const res = await handle({
      method: 'POST',
      url: '/users',
      body: { filter: { user: 'alice', requestId: 'nested-ok' } },
    });
    expect(res.status).toBe(201);
    expect(calls[0].payload).toMatchObject({ filter: { user: 'alice', requestId: 'nested-ok' } });
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'rejects top-level unsafe key %p in query without dispatching',
    async (key) => {
      const { handle, calls } = setup();
      const res = await handle({ method: 'GET', url: `/users/42?${key}=evil` });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        status: 400,
        code: 'VALIDATION_ERROR',
        detail: 'Invalid input fields',
        details: { fields: [key] },
      });
      expect(calls).toHaveLength(0);
    },
  );

  it('rejects nested unsafe keys (__proto__, constructor, prototype) in JSON body', async () => {
    const { handle, calls } = setup();
    const body = JSON.parse(
      '{"nested":{"__proto__":{"admin":true},"constructor":{"x":1}},"list":[{"prototype":{"y":2}}]}',
    );
    const res = await handle({ method: 'POST', url: '/users', body });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      status: 400,
      code: 'VALIDATION_ERROR',
      detail: 'Invalid input fields',
      details: {
        fields: ['list.0.prototype', 'nested.__proto__', 'nested.constructor'],
      },
    });
    expect(calls).toHaveLength(0);
  });

  it('handles Object.prototype property names in query safely without prototype pollution', async () => {
    const { handle, calls } = setup();
    const res = await handle({ method: 'GET', url: '/users/42?toString=abc' });
    expect(res.status).toBe(200);
    expect(calls[0].payload.toString).toBe('abc');
  });

  it.each([
    ['null', null],
    ['array', [1, 2]],
    ['string', 'plain-text'],
    ['number', 42],
    ['boolean', true],
  ])('rejects non-object body (%s) with 400 VALIDATION_ERROR', async (_label, body) => {
    const { handle, calls } = setup();
    const res = await handle({ method: 'POST', url: '/users', body });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      status: 400,
      code: 'VALIDATION_ERROR',
      detail: 'Invalid input fields',
      details: { fields: ['body'] },
    });
    expect(calls).toHaveLength(0);
  });

  it('rejects runtime name collisions across path, query, and body with sorted unique fields', async () => {
    const { handle, calls } = setup();

    const pathQuery = await handle({ method: 'GET', url: '/users/42?id=99' });
    expect(pathQuery.status).toBe(400);
    expect(pathQuery.body).toMatchObject({
      code: 'VALIDATION_ERROR',
      detail: 'Invalid input fields',
      details: { fields: ['id'] },
    });

    const pathBody = await handle({ method: 'POST', url: '/users/42', body: { id: '99' } });
    expect(pathBody.status).toBe(400);
    expect(pathBody.body).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { fields: ['id'] },
    });

    const queryBody = await handle({
      method: 'POST',
      url: '/users?name=a&tag=1',
      body: { name: 'b', requestId: 'spoof' },
    });
    expect(queryBody.status).toBe(400);
    expect(queryBody.body).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { fields: ['name', 'requestId'] },
    });
    expect(calls).toHaveLength(0);
  });
});

describe('per-instance circuit breaker', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function spyCircuitMetrics() {
    const transitionsAdd = jest.fn();
    const rejectedAdd = jest.fn();
    let gaugeCallback!: (result: { observe(value: number, attrs: Record<string, string>): void }) => void;
    const fakeMeter = {
      createCounter: jest.fn((name: string) => (name === 'pm_circuit_transitions_total' ? { add: transitionsAdd } : { add: rejectedAdd })),
      createObservableGauge: jest.fn(() => ({
        addCallback: (cb: typeof gaugeCallback) => { gaugeCallback = cb; },
      })),
    };
    jest.spyOn(metrics, 'getMeter').mockReturnValue(fakeMeter as never);
    const observeState = () => {
      const observations: Array<{ value: number; attrs: Record<string, string> }> = [];
      gaugeCallback({ observe: (value, attrs) => observations.push({ value, attrs }) });
      return observations;
    };
    return { transitionsAdd, rejectedAdd, observeState };
  }

  it.each([
    new RpcTimeoutError('get', instance, 100),
    new RpcConnectionError(instance, 'lost', true),
    new RpcRemoteError('get', instance, 'internal'),
    new RpcRemoteError('get', instance, { statusCode: 500, code: 'ERROR', message: 'failed' }),
  ])('counts consecutive %s failures and allows one recovery probe', async failure => {
    jest.useFakeTimers();
    let outcome: Error | undefined = failure;
    const { handle, calls } = setup(() => { if (outcome) throw outcome; });
    const request = () => handle({ url: '/users/1' });
    for (const reset of [undefined, new RpcRemoteError('get', instance, { statusCode: 404, code: 'MISS', message: 'missing' })]) {
      for (let i = 0; i < 4; i++) await request();
      outcome = reset;
      expect((await request()).status).toBe(reset ? 404 : 200);
      outcome = failure;
    }
    for (let i = 0; i < 5; i++) await request();
    jest.advanceTimersByTime(1001);
    expect(await request()).toMatchObject({
      status: 503, body: { code: 'SERVICE_UNAVAILABLE' },
      headers: { 'retry-after': '29', 'content-type': 'application/problem+json' },
    });
    expect(calls).toHaveLength(15);
    jest.advanceTimersByTime(28999);
    const [, blocked] = await Promise.all([request(), request()]);
    expect(blocked.status).toBe(503);
    expect(calls).toHaveLength(16);
    expect((await request()).headers['retry-after']).toBe('30');
    jest.advanceTimersByTime(30000);
    outcome = undefined;
    expect((await request()).status).toBe(200);
    expect((await request()).status).toBe(200);
  });

  it('keeps closed breakers open to traffic even after a backward clock jump', async () => {
    let clock = 100_000;
    let shouldFail = true;
    const handler = new GatewayHandler({
      routeTable: RouteTable.from(routes),
      discovery: fakeDiscovery([instance]),
      transport: fakeTransport(() => {
        if (shouldFail) throw new RpcTimeoutError('user.getById', instance, 100);
        return { ok: true };
      }).transport,
      balancer: new RoundRobinBalancer(),
      circuitBreaker: { failureThreshold: 1, openMs: 30_000 },
      now: () => clock,
      rpcTimeoutMs: 100,
      maxAttempts: 1,
    });

    expect((await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(504);
    expect((await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(503);
    clock = 130_000;
    shouldFail = false;
    expect((await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(200);

    clock = 110_000;
    expect((await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(200);
  });

  it('records state, transition, rejection metrics and JSON transition logs without high-cardinality labels or 503 log spam', async () => {
    const { transitionsAdd, rejectedAdd, observeState } = spyCircuitMetrics();
    let clock = 0;
    let fail = true;
    const infoLogs: string[] = [];
    const warnErrorLogs: string[] = [];
    const handler = new GatewayHandler({
      routeTable: RouteTable.from(routes),
      discovery: fakeDiscovery([instance]),
      transport: fakeTransport(() => {
        if (fail) throw new RpcTimeoutError('user.getById', instance, 100);
        return { ok: true };
      }).transport,
      balancer: new RoundRobinBalancer(),
      circuitBreaker: { failureThreshold: 1, openMs: 30_000 },
      now: () => clock,
      rpcTimeoutMs: 100,
      maxAttempts: 1,
      logger: {
        log: (m) => infoLogs.push(m),
        warn: (m) => warnErrorLogs.push(m),
        error: (m) => warnErrorLogs.push(m),
      },
    });

    await handler.handle({ method: 'GET', url: '/users/1', headers: { 'x-request-id': 'req-metric-1' } });
    expect(observeState()).toEqual([{ value: 2, attrs: { service: 'user', instance: 'user-1' } }]);

    const warnCountBefore503 = warnErrorLogs.length;
    expect((await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(503);
    expect(warnErrorLogs).toHaveLength(warnCountBefore503);
    expect(rejectedAdd).toHaveBeenCalledWith(1, { service: 'user' });

    clock = 30_000;
    fail = false;
    expect((await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(200);
    expect(observeState()).toEqual([{ value: 0, attrs: { service: 'user', instance: 'user-1' } }]);
    expect(transitionsAdd.mock.calls).toEqual([
      [1, { service: 'user', to: 'open' }],
      [1, { service: 'user', to: 'half-open' }],
      [1, { service: 'user', to: 'closed' }],
    ]);
    expect(infoLogs.map((line) => JSON.parse(line))).toEqual([
      { event: 'circuit_transition', service: 'user', instance: 'user-1', from: 'closed', to: 'open' },
      { event: 'circuit_transition', service: 'user', instance: 'user-1', from: 'open', to: 'half-open' },
      { event: 'circuit_transition', service: 'user', instance: 'user-1', from: 'half-open', to: 'closed' },
    ]);
  });

  it('accounts per-instance failover outcomes separately, preserves failover rules, and releases half-open probes if logger throws', async () => {
    const i1: Instance = { id: 'user-1', service: 'user', host: '127.0.0.1', port: 4001 };
    const i2: Instance = { id: 'user-2', service: 'user', host: '127.0.0.1', port: 4002 };
    let clock = 0;
    let i1Mode: 'refused' | 'reset' | 'timeout' | '500' | 'ok' = 'refused';
    let i2Fail = false;
    let throwOnWarn = false;
    const { transport, calls } = fakeTransport((pattern, _payload, inst) => {
      if (inst.id === 'user-1') {
        if (i1Mode === 'refused') throw new RpcConnectionError(inst, new Error('ECONNREFUSED'), false);
        if (i1Mode === 'reset') throw new RpcConnectionError(inst, new Error('ECONNRESET'), true);
        if (i1Mode === 'timeout') throw new RpcTimeoutError(pattern, inst, 100);
        if (i1Mode === '500') throw new RpcRemoteError(pattern, inst, { statusCode: 500, code: 'ERR', message: 'boom' });
      }
      if (inst.id === 'user-2' && i2Fail) throw new RpcTimeoutError(pattern, inst, 100);
      return { by: inst.id };
    });
    const handler = new GatewayHandler({
      routeTable: RouteTable.from(routes),
      discovery: fakeDiscovery([i1, i2]),
      transport,
      balancer: new RoundRobinBalancer(),
      circuitBreaker: { failureThreshold: 2, openMs: 30_000 },
      now: () => clock,
      rpcTimeoutMs: 100,
      maxAttempts: 3,
      logger: {
        warn: () => { if (throwOnWarn) throw new Error('logger failed'); },
        error: () => undefined,
      },
    });

    // Failover attempts: i1 refused (2x opens i1), i2 serves; subsequent requests skip open i1.
    expect(await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).toMatchObject({ status: 200, body: { by: 'user-2' } });
    expect(await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).toMatchObject({ status: 200, body: { by: 'user-2' } });
    expect(await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).toMatchObject({ status: 200, body: { by: 'user-2' } });
    expect(await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).toMatchObject({ status: 200, body: { by: 'user-2' } });
    expect(await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).toMatchObject({ status: 200, body: { by: 'user-2' } });
    expect(calls.map((c) => c.instance.id)).toEqual(['user-1', 'user-2', 'user-2', 'user-1', 'user-2', 'user-2', 'user-2']);

    // Preserved failover rule: align round-robin to user-1, then verify delivered reset, timeout, and 500 never fail over to i2.
    expect((await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(200);
    for (const mode of ['reset', 'timeout', '500'] as const) {
      clock += 30_000;
      i1Mode = mode;
      const before = calls.length;
      const res = await handler.handle({ method: 'GET', url: '/users/1', headers: {} });
      expect(res.status).toBe(mode === 'timeout' ? 504 : mode === '500' ? 500 : 502);
      expect(calls.slice(before).map((c) => c.instance.id)).toEqual(['user-1']);
      expect((await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(200);
    }

    // Logger throw on failover onto a half-open i2 still releases i2 back to open via finally.
    i2Fail = true;
    await handler.handle({ method: 'GET', url: '/users/1', headers: {} }); // i2 failure 1
    await handler.handle({ method: 'GET', url: '/users/1', headers: {} }); // i2 failure 2 -> i2 open (retryAt = clock + 30_000)
    clock += 30_000;
    i1Mode = 'refused';
    throwOnWarn = true;
    // Round-robin tries i1 first, fails over to half-open i2, and logger.warn throws before send.
    expect((await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(500);
    throwOnWarn = false;
    i2Fail = false;
    // If i2 had been stranded in half-open, retry-after would stay 1s forever; instead i2 is open (30s) and recovers after openMs.
    const whileOpen = await handler.handle({ method: 'GET', url: '/users/1', headers: {} });
    expect(whileOpen.status).toBe(503);
    expect(whileOpen.headers['retry-after']).toBe('30');
    clock += 30_000;
    const recovered = await handler.handle({ method: 'GET', url: '/users/1', headers: {} });
    expect(recovered.status).toBe(200);
  });

  it('uses earliest peer Retry-After when all open, 1s when any probe is half-open, and reopens timed-out async probes', async () => {
    const i1: Instance = { id: 'user-1', service: 'user', host: '127.0.0.1', port: 4001 };
    const i2: Instance = { id: 'user-2', service: 'user', host: '127.0.0.1', port: 4002 };
    let clock = 0;
    let pendingProbe!: { reject: (err: Error) => void };
    let mode: 'fail' | 'hang' = 'fail';
    const handler = new GatewayHandler({
      routeTable: RouteTable.from(routes),
      discovery: fakeDiscovery([i1, i2]),
      transport: fakeTransport((pattern, _payload, inst) => {
        if (mode === 'hang') {
          return new Promise((_, reject) => { pendingProbe = { reject }; });
        }
        throw new RpcTimeoutError(pattern, inst, 100);
      }).transport,
      balancer: new RoundRobinBalancer(),
      circuitBreaker: { failureThreshold: 1, openMs: 30_000 },
      now: () => clock,
      rpcTimeoutMs: 100,
      maxAttempts: 1,
    });

    expect((await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(504); // i1 open until 30_000
    clock = 10_000;
    expect((await handler.handle({ method: 'GET', url: '/users/1', headers: {} })).status).toBe(504); // i2 open until 40_000

    clock = 15_000;
    const early = await handler.handle({ method: 'GET', url: '/users/1', headers: {} });
    expect(early.status).toBe(503);
    expect(early.headers['retry-after']).toBe('15');

    clock = 30_000;
    mode = 'hang';
    const probePromise = handler.handle({ method: 'GET', url: '/users/1', headers: {} });
    const concurrent = await handler.handle({ method: 'GET', url: '/users/1', headers: {} });
    expect(concurrent.status).toBe(503);
    expect(concurrent.headers['retry-after']).toBe('1');

    pendingProbe.reject(new RpcTimeoutError('user.getById', i1, 100));
    expect((await probePromise).status).toBe(504);
    const afterTimeout = await handler.handle({ method: 'GET', url: '/users/1', headers: {} });
    expect(afterTimeout.status).toBe(503);
    expect(afterTimeout.headers['retry-after']).toBe('10');
  });

  it('does not re-insert an instance removed during an in-flight request', async () => {
    const i1: Instance = { id: 'user-1', service: 'user', host: '127.0.0.1', port: 4001 };
    const i2: Instance = { id: 'user-2', service: 'user', host: '127.0.0.1', port: 4002 };
    const { observeState } = spyCircuitMetrics();
    let releaseI1!: () => void;
    let onI1Enter!: () => void;
    const entered = new Promise<void>((resolve) => { onI1Enter = resolve; });
    const handler = new GatewayHandler({
      routeTable: RouteTable.from(routes),
      discovery: fakeDiscovery([i1, i2]),
      transport: fakeTransport(async (_pattern, _payload, inst) => {
        if (inst.id === 'user-1') {
          onI1Enter();
          await new Promise<void>((resolve) => { releaseI1 = resolve; });
          throw new RpcConnectionError(inst, new Error('ECONNREFUSED'), false);
        }
        return { ok: true };
      }).transport,
      balancer: new RoundRobinBalancer(),
      rpcTimeoutMs: 100,
      maxAttempts: 2,
    });

    handler.retainInstances(new Set(['user-1', 'user-2']));
    const pending = handler.handle({ method: 'GET', url: '/users/1', headers: {} });
    await entered;
    handler.retainInstances(new Set(['user-1']));
    releaseI1();
    expect((await pending).status).toBe(200);
    expect(observeState().map((o) => o.attrs.instance)).toEqual(['user-1']);
  });
});
