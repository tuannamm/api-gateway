import { randomUUID } from 'node:crypto';
import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { RabbitMQModule, RabbitMQService, startRabbitMQ } from '@lib-infrastructure/rabbitmq';
import { createClient } from 'redis';
import { createAuthorizationRedis, RedisPermissionResolver } from './authorization-cache';
import { AuthorizationEventsController, AUTHZ_EVENTS } from './authorization-events.controller';

const { acquireTestInfra } = require('@lib-infrastructure/jest-preset/test-infra');

describe('authorization cache with real Redis and RabbitMQ', () => {
  let infra: any;
  let redis: ReturnType<typeof createClient>;
  let app: Awaited<ReturnType<typeof NestFactory.create>> | undefined;
  let rabbit: RabbitMQService;
  let cache: RedisPermissionResolver;
  let scopedClient: any;
  let permissions: string[];
  let pending: (() => Promise<unknown>) | undefined;
  const rpc = jest.fn(async () => pending ? pending() : { userId: 'u', permissions });
  const key = (suffix: string) => infra.redis.key(suffix);

  async function until(check: () => Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Invalidation deadline exceeded');
  }

  async function publish(routingKey: string, data: unknown = {}) {
    const [type, action] = routingKey.split('.');
    await rabbit.publishEvent({
      id: randomUUID(), type, action, version: 1, source: 'api-gateway-test',
      occurredAt: new Date().toISOString(), correlationId: randomUUID(),
      actor: { type: 'system', id: 'api-gateway-test' }, data,
    });
  }

  beforeAll(async () => {
    infra = await acquireTestInfra({ project: 'api-gateway', suite: 'integration', services: ['redis', 'rabbitmq'] });
    redis = createClient({ url: infra.redis.uri, disableOfflineQueue: true });
    redis.on('error', () => undefined);
    await redis.connect();
    // The default harness shares Redis; namespace the exact production scripts and keys for this suite.
    scopedClient = {
      withCommandOptions: (deadline: { timeout: number; rejectInFlight: boolean }) => ({
        eval: (script: string, options: { keys: string[]; arguments: string[] }) => redis.withCommandOptions(deadline).eval(
          script.replaceAll("'authz:", `'${key('authz:')}`),
          { ...options, keys: options.keys.map(key) },
        ),
      }),
    };
    cache = new RedisPermissionResolver({ resolveAccess: rpc }, scopedClient as never, 1);
    @Module({
      imports: [RabbitMQModule.forRoot({
        uri: infra.rabbitmq.uri, queue: `gateway-authz-${randomUUID()}`,
        exchange: 'pm.events', retryDelaysMs: [50, 100],
      })],
      controllers: [AuthorizationEventsController],
      providers: [{ provide: RedisPermissionResolver, useValue: cache }],
    })
    class TestModule {}
    app = await NestFactory.create(TestModule, new FastifyAdapter(), { logger: false, abortOnError: false });
    await startRabbitMQ(app);
    rabbit = app.get(RabbitMQService);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    if (redis?.isOpen) await redis.close();
    await infra?.cleanup();
  });

  beforeEach(async () => {
    permissions = ['users:read'];
    pending = undefined;
    rpc.mockClear();
    await cache.invalidateAll();
  });

  it('hits without RPC, keeps the full response, and expires using Redis TTL', async () => {
    await cache.permissionsOf('u', 'r');
    await cache.permissionsOf('u', 'r');
    expect(rpc).toHaveBeenCalledTimes(1);
    const gen = await redis.get(key('authz:gen'));
    expect(JSON.parse((await redis.get(key(`authz:${gen}:user:u`)))!)).toEqual({
      epoch: await redis.get(key('authz:epoch')), generation: gen,
      userToken: await redis.get(key('authz:uv:u')), result: { userId: 'u', permissions },
    });
    expect(await redis.ttl(key(`authz:${gen}:user:u`))).toBe(1);
    await until(async () => !(await redis.exists(key(`authz:${gen}:user:u`))));
    await cache.permissionsOf('u', 'r');
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it.each([AUTHZ_EVENTS.userRoles, AUTHZ_EVENTS.userStatus, AUTHZ_EVENTS.userCreated])(
    '%s invalidates a user through the real consumer', async (event) => {
      await cache.permissionsOf('u', 'r');
      const version = await redis.get(key('authz:uv:u'));
      permissions = [];
      await publish(event, { userId: 'u' });
      await until(async () => (await redis.get(key('authz:uv:u'))) !== version);
      expect(await cache.permissionsOf('u', 'r')).toEqual(new Set());
      await cache.permissionsOf('u', 'r');
      expect(rpc).toHaveBeenCalledTimes(2);
    },
  );

  it.each([AUTHZ_EVENTS.roles, AUTHZ_EVENTS.catalog])('%s invalidates all users', async (event) => {
    await cache.permissionsOf('u', 'r');
    await cache.permissionsOf('v', 'r');
    const generation = Number(await redis.get(key('authz:gen')));
    permissions = [];
    await publish(event, event === AUTHZ_EVENTS.roles ? { roleKey: 'reader', change: 'updated' } : {});
    await until(async () => Number(await redis.get(key('authz:gen'))) > generation);
    expect(await cache.permissionsOf('u', 'r')).toEqual(new Set());
    expect(await cache.permissionsOf('v', 'r')).toEqual(new Set());
    expect(rpc).toHaveBeenCalledTimes(4);
  });

  it.each([AUTHZ_EVENTS.userRoles, AUTHZ_EVENTS.roles])(
    'does not write stale data when %s lands during RPC', async (event) => {
      let finish!: (value: unknown) => void;
      let started!: () => void;
      const entered = new Promise<void>((resolve) => { started = resolve; });
      pending = () => { started(); return new Promise((resolve) => { finish = resolve; }); };
      const request = cache.permissionsOf('u', 'r');
      await entered;
      const counter = event === AUTHZ_EVENTS.userRoles ? 'authz:uv:u' : 'authz:gen';
      const before = await redis.get(key(counter));
      await publish(event, { userId: 'u', roleKey: 'reader', change: 'updated' });
      await until(async () => (await redis.get(key(counter))) !== before);
      pending = undefined;
      permissions = [];
      finish({ permissions: ['stale:permission'] });
      await request;
      const gen = await redis.get(key('authz:gen'));
      expect(await redis.get(key(`authz:${gen}:user:u`))).toBeNull();
      expect(await cache.permissionsOf('u', 'r')).toEqual(new Set());
      expect(rpc).toHaveBeenCalledTimes(2);
    },
  );

  it('uses plain RPC when the real Redis connection is closed', async () => {
    const client = createClient({ url: infra.redis.uri, disableOfflineQueue: true });
    await client.connect();
    await client.close();
    const resolver = new RedisPermissionResolver({ resolveAccess: rpc }, client);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      await resolver.permissionsOf('u', 'r');
      await resolver.permissionsOf('u', 'r');
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally { warn.mockRestore(); }
  });

  it('expires user tokens after cache TTL plus twice RPC timeout and creates fresh tokens on reuse', async () => {
    const resolver = new RedisPermissionResolver({ resolveAccess: rpc }, scopedClient, 1, 100);
    await resolver.invalidateUser('expiring');
    const token = await redis.get(key('authz:uv:expiring'));
    expect(token).toBeTruthy();
    expect(await redis.pTTL(key('authz:uv:expiring'))).toBeGreaterThan(1000);
    expect(await redis.pTTL(key('authz:uv:expiring'))).toBeLessThanOrEqual(1200);
    await until(async () => !(await redis.exists(key('authz:uv:expiring'))));
    expect(await resolver.permissionsOf('expiring', 'r')).toEqual(new Set(permissions));
    expect(await redis.get(key('authz:uv:expiring'))).not.toBe(token);
    await resolver.permissionsOf('expiring', 'r');
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('permits requests during a Redis startup outage', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const client = createAuthorizationRedis('redis://127.0.0.1:1');
    try {
      const resolver = new RedisPermissionResolver({ resolveAccess: rpc }, client);
      await expect(resolver.permissionsOf('u', 'r')).resolves.toEqual(new Set(permissions));
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('Authorization cache read failed; using RPC');
    } finally {
      if (client.isOpen) client.destroy();
      await new Promise((resolve) => setImmediate(resolve));
      warn.mockRestore();
    }
  });
});
