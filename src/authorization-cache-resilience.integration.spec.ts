import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { createClient } from 'redis';
import { AUTHZ_READ, AUTHZ_WRITE, RedisPermissionResolver } from './authorization-cache';

describe('authorization cache state loss and command deadlines', () => {
  let container: string | undefined;
  let redis: ReturnType<typeof createClient>;
  let admin: ReturnType<typeof createClient>;
  let cache: RedisPermissionResolver;
  const rpc = jest.fn();
  let warn: jest.SpyInstance;
  const denied = { permissions: [] };

  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  beforeAll(async () => {
    // FLUSHALL and CLIENT PAUSE must never run on the harness's default shared Redis.
    container = execFileSync('docker', [
      'run', '--detach', '--rm', '--name', `authz-loss-${randomUUID()}`,
      '--publish', '127.0.0.1::6379', 'redis:7.4-alpine',
      'redis-server', '--save', '', '--appendonly', 'no', '--maxmemory-policy', 'noeviction',
    ], { encoding: 'utf8', timeout: 30_000 }).trim();
    const address = execFileSync('docker', ['port', container, '6379/tcp'], { encoding: 'utf8', timeout: 5000 }).trim();
    const uri = `redis://${address}`;
    redis = createClient({ url: uri, disableOfflineQueue: true });
    admin = createClient({ url: uri, disableOfflineQueue: true });
    redis.on('error', () => undefined);
    admin.on('error', () => undefined);
    await Promise.all([redis.connect(), admin.connect()]);
    cache = new RedisPermissionResolver({ resolveAccess: rpc }, redis, 1, 1000);
  }, 40_000);

  afterAll(async () => {
    warn?.mockRestore();
    for (const client of [redis, admin]) if (client?.isOpen) client.destroy();
    if (container) execFileSync('docker', ['rm', '--force', container], { timeout: 10_000, stdio: 'pipe' });
  });

  beforeEach(async () => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await admin.flushAll();
    await cache.invalidateAll();
    rpc.mockReset().mockResolvedValue(denied);
  });

  afterEach(() => warn.mockRestore());

  it.each([false, true])('rejects an old RPC after FLUSHALL (epoch recreated: %s)', async (recreate) => {
    let finish!: (value: unknown) => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    rpc.mockImplementationOnce(() => { started(); return new Promise((resolve) => { finish = resolve; }); });
    const epoch = await admin.get('authz:epoch');
    const request = cache.permissionsOf('u', 'r');
    await entered;
    await admin.flushAll();
    if (recreate) {
      await cache.permissionsOf('other', 'r');
      expect(await admin.get('authz:epoch')).not.toBe(epoch);
    }
    finish({ permissions: ['stale:allow'] });
    await request;
    expect(await admin.get('authz:1:user:u')).toBeNull();
    expect(await cache.permissionsOf('u', 'next')).toEqual(new Set());
  });

  it.each(['authz:epoch', 'authz:gen'])('cannot reactivate a surviving cache entry after losing %s', async (lost) => {
    rpc.mockResolvedValueOnce({ permissions: ['old:allow'] });
    await cache.permissionsOf('u', 'r');
    const epoch = await admin.get('authz:epoch');
    expect(await admin.exists('authz:1:user:u')).toBe(1);
    await admin.del(lost);
    expect(await cache.permissionsOf('u', 'r')).toEqual(new Set());
    expect(await admin.get('authz:epoch')).not.toBe(epoch);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('does not cache the first RPC when epoch state was missing at read time', async () => {
    await admin.flushAll();
    await cache.permissionsOf('u', 'r');
    expect(await admin.get('authz:epoch')).toBeTruthy();
    expect(await admin.get('authz:1:user:u')).toBeNull();
    await cache.permissionsOf('u', 'r');
    await cache.permissionsOf('u', 'r');
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('rejects surviving cached data when a user token expires or is evicted', async () => {
    rpc.mockResolvedValueOnce({ permissions: ['old:allow'] });
    await cache.permissionsOf('u', 'r');
    const oldToken = await admin.get('authz:uv:u');
    await admin.pExpire('authz:uv:u', 1);
    await delay(10);
    expect(await admin.get('authz:uv:u')).toBeNull();
    expect(await admin.exists('authz:1:user:u')).toBe(1);
    expect(await cache.permissionsOf('u', 'r')).toEqual(new Set());
    expect(await admin.get('authz:uv:u')).not.toBe(oldToken);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('rejects an in-flight snapshot after its user token is lost and recreated', async () => {
    let finish!: (value: unknown) => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    rpc.mockImplementationOnce(() => { started(); return new Promise((resolve) => { finish = resolve; }); });
    const request = cache.permissionsOf('u', 'r');
    await entered;
    const token = await admin.get('authz:uv:u');
    await cache.invalidateUser('u');
    await admin.del('authz:uv:u');
    await cache.permissionsOf('u', 'fresh');
    expect(await admin.get('authz:uv:u')).not.toBe(token);
    finish({ permissions: ['stale:allow'] });
    await request;
    expect(await cache.permissionsOf('u', 'next')).toEqual(new Set());
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('falls back within the command deadline when a connected Redis is paused, then recovers', async () => {
    expect(redis.isReady).toBe(true);
    await admin.sendCommand(['CLIENT', 'PAUSE', '1000', 'ALL']);
    const start = performance.now();
    expect(await cache.permissionsOf('u', 'r')).toEqual(new Set());
    expect(performance.now() - start).toBeLessThan(500);
    expect(warn).toHaveBeenCalledWith('Authorization cache read failed; using RPC');
    await admin.ping();
    await cache.permissionsOf('u', 'r');
    await cache.permissionsOf('u', 'r');
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('returns the RPC result when a write stalls and bounds invalidation commands too', async () => {
    rpc.mockImplementationOnce(async () => {
      await admin.sendCommand(['CLIENT', 'PAUSE', '1000', 'ALL']);
      return denied;
    });
    const start = performance.now();
    expect(await cache.permissionsOf('u', 'r')).toEqual(new Set());
    expect(performance.now() - start).toBeLessThan(500);
    expect(warn).toHaveBeenCalledWith('Authorization cache write failed; returning RPC result');
    await expect(cache.invalidateUser('u')).rejects.toThrow();
    await expect(cache.invalidateAll()).rejects.toThrow();
    await admin.ping();
    expect(await admin.get('authz:1:user:u')).toBeNull();
  });

  it('sets normal write expiry exactly to Redis snapshot time plus TTL', async () => {
    const snapshot = await redis.eval(AUTHZ_READ, {
      keys: ['authz:epoch', 'authz:gen', 'authz:uv:u'], arguments: ['u', randomUUID(), randomUUID(), '3000'],
    }) as [string, string, string, null, string];
    await delay(150);
    expect(await redis.eval(AUTHZ_WRITE, {
      keys: ['authz:epoch', 'authz:gen', 'authz:uv:u'],
      arguments: [snapshot[0], snapshot[1], snapshot[2], 'u', JSON.stringify(denied), '1', snapshot[4]],
    })).toBe(1);
    expect(await admin.sendCommand(['PEXPIRETIME', 'authz:1:user:u'])).toBe(Number(snapshot[4]) + 1000);
  });

  it('never creates an entry when a sent write executes after snapshot expiry', async () => {
    const epoch = await admin.get('authz:epoch');
    rpc.mockImplementationOnce(async () => {
      await admin.sendCommand(['CLIENT', 'PAUSE', '1300', 'WRITE']);
      return { permissions: ['stale:allow'] };
    });
    expect(await cache.permissionsOf('u', 'r')).toEqual(new Set(['stale:allow']));
    expect(warn).toHaveBeenCalledWith('Authorization cache write failed; returning RPC result');
    await delay(1350);
    await redis.ping();
    // Metadata still matches: only the absolute snapshot expiry can reject this late write.
    expect(await admin.get('authz:epoch')).toBe(epoch);
    expect(await admin.get('authz:gen')).toBe('1');
    expect(await admin.get('authz:uv:u')).toBeTruthy();
    expect(await admin.exists('authz:1:user:u')).toBe(0);
  });
});
