import type { GatewayData } from '@lib-infrastructure/gateway-rpc';
import { metrics } from '@opentelemetry/api';
import { RedisPermissionResolver } from '../../authorization-cache';
import { CircuitRegistry } from '../circuit-breaker';
import type { Instance, ServiceDiscovery } from '../discovery/types';
import { GatewayHandler } from '../gateway-handler';
import { RoundRobinBalancer } from '../load-balancer';
import { GatewayError } from '../problem';
import { RouteTable } from '../route-table';
import { RpcRemoteError, RpcTimeoutError, type RpcTransport } from '../transport/types';
import {
  AUTHZ_PATTERN,
  CachingPermissionResolver,
  RpcPermissionResolver,
  parsePermissions,
  type PermissionResolver,
} from './permission-resolver';

const a: Instance = { id: 'a', service: 'identity', host: '127.0.0.1', port: 1 };
const b: Instance = { id: 'b', service: 'identity', host: '127.0.0.1', port: 2 };

function rpc(send: RpcTransport['send'], instances: Instance[] = [a, b], maxAttempts = 2) {
  const discovery: ServiceDiscovery = { resolve: async () => instances };
  return new RpcPermissionResolver({
    discovery,
    transport: { send, close: async () => undefined },
    balancer: new RoundRobinBalancer(),
    timeoutMs: 500,
    maxAttempts,
  });
}

describe('RpcPermissionResolver', () => {
  it('asks the internal pattern with a flat payload containing only the verified user id and requestId', async () => {
    const send = jest.fn(async (..._args: unknown[]) => ({ userId: 'u1', role: 'user', permissions: ['users:read'] }));
    const granted = await rpc(send as never).permissionsOf('u1', 'req-1');

    expect([...granted]).toEqual(['users:read']);
    const [, pattern, payload, timeout] = send.mock.calls[0] as [Instance, string, GatewayData, number];
    expect(pattern).toBe(AUTHZ_PATTERN);
    expect(AUTHZ_PATTERN).toBe('authorization.access.resolve');
    expect(timeout).toBe(500);
    expect(payload).toEqual({
      id: 'u1',
      requestId: 'req-1',
    });
    expect('meta' in payload).toBe(false);
    expect('params' in payload).toBe(false);
    expect('query' in payload).toBe(false);
  });

  it('tries the next instance on failure (read-only, safe to retry)', async () => {
    const send = jest
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce({ permissions: ['x:y'] });
    expect([...(await rpc(send).permissionsOf('u', 'r'))]).toEqual(['x:y']);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('throws when every attempt fails or nobody handles the pattern', async () => {
    await expect(rpc(jest.fn().mockRejectedValue(new Error('down'))).permissionsOf('u', 'r')).rejects.toThrow('down');
    await expect(rpc(jest.fn(), []).permissionsOf('u', 'r')).rejects.toThrow(/No instance/);
  });

  it.each([null, {}, { permissions: 'users:read' }, { permissions: ['ok', 1] }])(
    'rejects a malformed response %p',
    (response) => {
      expect(() => parsePermissions(response)).toThrow('Invalid permissions response');
    },
  );
});

describe('CachingPermissionResolver', () => {
  function setup(ttlMs = 1000, maxEntries = 2) {
    let now = 0;
    const calls: string[] = [];
    let fail = false;
    const inner: PermissionResolver = {
      permissionsOf: async (id) => {
        calls.push(id);
        await Promise.resolve();
        if (fail) throw new Error('down');
        return new Set([`${id}:read`]);
      },
    };
    const cache = new CachingPermissionResolver(inner, { ttlMs, maxEntries, now: () => now });
    return {
      cache,
      calls,
      advance: (ms: number) => (now += ms),
      setFail: (value: boolean) => (fail = value),
    };
  }

  it('serves repeated lookups from the cache until the TTL expires', async () => {
    const { cache, calls, advance } = setup();
    await cache.permissionsOf('u1', 'r');
    await cache.permissionsOf('u1', 'r');
    expect(calls).toEqual(['u1']);
    advance(1001);
    await cache.permissionsOf('u1', 'r');
    expect(calls).toEqual(['u1', 'u1']);
  });

  it('shares one lookup between concurrent requests (single-flight)', async () => {
    const { cache, calls } = setup();
    await Promise.all([cache.permissionsOf('u1', 'a'), cache.permissionsOf('u1', 'b'), cache.permissionsOf('u1', 'c')]);
    expect(calls).toEqual(['u1']);
  });

  it('does not cache failures', async () => {
    const { cache, calls, setFail } = setup();
    setFail(true);
    await expect(cache.permissionsOf('u1', 'r')).rejects.toThrow('down');
    setFail(false);
    expect([...(await cache.permissionsOf('u1', 'r'))]).toEqual(['u1:read']);
    expect(calls).toEqual(['u1', 'u1']);
  });

  it('keeps users separate and evicts the oldest entry when full', async () => {
    const { cache, calls } = setup(1000, 2);
    await cache.permissionsOf('u1', 'r');
    await cache.permissionsOf('u2', 'r');
    await cache.permissionsOf('u3', 'r'); // evicts u1
    await cache.permissionsOf('u2', 'r'); // still cached
    await cache.permissionsOf('u1', 'r'); // looked up again
    expect(calls).toEqual(['u1', 'u2', 'u3', 'u1']);
  });
});

describe('RpcPermissionResolver circuit breaker integration', () => {
  afterEach(() => jest.restoreAllMocks());

  it('skips open w-authorization instances, fails fast with 503 SERVICE_UNAVAILABLE, and recovers after openMs', async () => {
    const rejectedAdd = jest.fn();
    jest.spyOn(metrics, 'getMeter').mockReturnValue({
      createCounter: jest.fn(() => ({ add: rejectedAdd })),
      createObservableGauge: jest.fn(() => ({ addCallback: jest.fn() })),
    } as never);
    let clock = 0;
    let aFail = true;
    let bFail = false;
    const circuits = new CircuitRegistry({ config: { failureThreshold: 2, openMs: 30_000 }, now: () => clock });
    const calls: string[] = [];
    const resolver = new RpcPermissionResolver({
      discovery: { resolve: async () => [a, b] },
      transport: {
        send: async (inst) => {
          calls.push(inst.id);
          if (inst.id === 'a' && aFail) throw new RpcTimeoutError(AUTHZ_PATTERN, inst, 500);
          if (inst.id === 'b' && bFail) throw new RpcRemoteError(AUTHZ_PATTERN, inst, { statusCode: 500, code: 'ERR', message: 'boom' });
          return { permissions: ['users:read'] };
        },
        close: async () => undefined,
      },
      balancer: new RoundRobinBalancer(),
      circuits,
      timeoutMs: 500,
      maxAttempts: 1,
    });

    // 4xx remote errors do not count as breaker failures.
    const clientErrResolver = new RpcPermissionResolver({
      discovery: { resolve: async () => [a] },
      transport: {
        send: async () => {
          throw new RpcRemoteError(AUTHZ_PATTERN, a, { statusCode: 404, code: 'MISS', message: 'missing' });
        },
        close: async () => undefined,
      },
      balancer: new RoundRobinBalancer(),
      circuits: new CircuitRegistry({ config: { failureThreshold: 1, openMs: 30_000 }, now: () => clock }),
      timeoutMs: 500,
      maxAttempts: 1,
    });
    await expect(clientErrResolver.permissionsOf('u', 'r')).rejects.toBeInstanceOf(RpcRemoteError);
    await expect(clientErrResolver.permissionsOf('u', 'r')).rejects.toBeInstanceOf(RpcRemoteError);

    // Trip instance a (round-robin alternates a, b, a -> a opens after 2 failures).
    await expect(resolver.permissionsOf('u', 'r1')).rejects.toBeInstanceOf(RpcTimeoutError);
    expect([...(await resolver.permissionsOf('u', 'r2'))]).toEqual(['users:read']);
    await expect(resolver.permissionsOf('u', 'r3')).rejects.toBeInstanceOf(RpcTimeoutError);

    // Even with maxAttempts=1, open a is skipped regardless of round-robin turn and healthy b serves the request.
    expect([...(await resolver.permissionsOf('u', 'r4a'))]).toEqual(['users:read']);
    expect([...(await resolver.permissionsOf('u', 'r4b'))]).toEqual(['users:read']);
    expect(calls).toEqual(['a', 'b', 'a', 'b', 'b']);

    // Trip b as well -> fail fast with 503 SERVICE_UNAVAILABLE + Retry-After and 0 transport calls.
    bFail = true;
    await expect(resolver.permissionsOf('u', 'r5')).rejects.toBeInstanceOf(RpcRemoteError);
    await expect(resolver.permissionsOf('u', 'r6')).rejects.toBeInstanceOf(RpcRemoteError);
    const beforeOpenCount = calls.length;
    const err = await resolver.permissionsOf('u', 'r7').catch((e) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect(err).toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE', headers: { 'retry-after': '30' } });
    expect(calls).toHaveLength(beforeOpenCount);
    expect(rejectedAdd).toHaveBeenCalledWith(1, { service: 'identity' });

    // Recover after openMs.
    clock = 30_000;
    aFail = false;
    bFail = false;
    expect([...(await resolver.permissionsOf('u', 'r8'))]).toEqual(['users:read']);
  });

  it('shares breakers between GatewayHandler and RpcPermissionResolver while preserving Redis cache hits and RPC fallback', async () => {
    let clock = 0;
    let authzUp = false;
    const circuits = new CircuitRegistry({ config: { failureThreshold: 1, openMs: 30_000 }, now: () => clock });
    const send = jest.fn(async (_inst: Instance, pattern: string) => {
      if (pattern === AUTHZ_PATTERN && !authzUp) throw new RpcTimeoutError(pattern, a, 500);
      return pattern === AUTHZ_PATTERN ? { permissions: ['users:read'] } : { ok: true };
    });
    const discovery: ServiceDiscovery = {
      resolve: async (pattern) => (pattern === 'users.list' ? [b] : [a]),
    };
    const rpcResolver = new RpcPermissionResolver({
      discovery,
      transport: { send, close: async () => undefined },
      balancer: new RoundRobinBalancer(),
      circuits,
      timeoutMs: 500,
      maxAttempts: 1,
    });
    const redisClient = {
      eval: jest.fn(),
      withCommandOptions: jest.fn(),
    };
    redisClient.withCommandOptions.mockReturnValue(redisClient);
    const cachedResolver = new RedisPermissionResolver(rpcResolver, redisClient as never, 300, 500, 100);
    const handler = new GatewayHandler({
      authenticator: { authenticate: async () => ({ sub: 'alice', iss: 'issuer' }) },
      permissionResolver: cachedResolver,
      circuits,
      routeTable: RouteTable.from([
        { method: 'get', path: '/users', operationId: 'users.list', successStatus: 200, requiresAuth: true, permissions: ['users:read'] },
        { method: 'get', path: '/public', operationId: 'public.ping', successStatus: 200, requiresAuth: false },
      ]),
      discovery,
      transport: { send, close: async () => undefined },
      balancer: new RoundRobinBalancer(),
      rpcTimeoutMs: 500,
      maxAttempts: 1,
    });

    // Redis miss + failing authz RPC -> trips breaker (503 AUTHZ_UNAVAILABLE on the first failure).
    redisClient.eval.mockResolvedValueOnce(['e', '1', 'tok', null, '1000']);
    const first = await handler.handle({ method: 'GET', url: '/users', headers: { authorization: 'Bearer t' } });
    expect(first.status).toBe(503);
    expect(first.body).toMatchObject({ code: 'AUTHZ_UNAVAILABLE' });

    // Next Redis read fails (fallback to RPC) -> breaker is open, so fail fast with 503 SERVICE_UNAVAILABLE and no extra RPC.
    const callsBeforeOpen = send.mock.calls.length;
    redisClient.eval.mockRejectedValueOnce(new Error('Redis offline'));
    const fastFail = await handler.handle({ method: 'GET', url: '/users', headers: { authorization: 'Bearer t' } });
    expect(fastFail.status).toBe(503);
    expect(fastFail.headers['retry-after']).toBe('30');
    expect(fastFail.body).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(send).toHaveBeenCalledTimes(callsBeforeOpen);

    // Same shared breaker blocks HTTP traffic to instance `a` as well.
    const httpBlocked = await handler.handle({ method: 'GET', url: '/public', headers: {} });
    expect(httpBlocked.status).toBe(503);
    expect(httpBlocked.body).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    // Redis cache HIT still serves protected route 200 even while the authz breaker is open.
    redisClient.eval.mockResolvedValueOnce([
      'e',
      '1',
      'tok',
      JSON.stringify({ epoch: 'e', generation: '1', userToken: 'tok', result: { permissions: ['users:read'] } }),
      '1000',
    ]);
    const cacheHit = await handler.handle({ method: 'GET', url: '/users', headers: { authorization: 'Bearer t' } });
    expect(cacheHit.status).toBe(200);

    clock = 30_000;
    authzUp = true;
    redisClient.eval.mockResolvedValueOnce(['e', '1', 'tok', null, '31000']).mockResolvedValueOnce(1);
    expect((await handler.handle({ method: 'GET', url: '/users', headers: { authorization: 'Bearer t' } })).status).toBe(200);
  });
});
