import { Logger } from '@nestjs/common';
import { AUTHZ_READ, AUTHZ_WRITE, RedisPermissionResolver } from './authorization-cache';
import { AuthorizationEventsController } from './authorization-events.controller';
import type { RmqEvent } from '@lib-infrastructure/rabbitmq';

describe('RedisPermissionResolver', () => {
  const result = { userId: 'u', roles: ['reader'], permissions: ['users:read'] };
  function setup(ttl = 300) {
    const inner = { resolveAccess: jest.fn().mockResolvedValue(result) };
    const client = { eval: jest.fn().mockResolvedValue(['epoch', '4', 'token', null, '1700000000123']), withCommandOptions: jest.fn() };
    client.withCommandOptions.mockReturnValue(client);
    const cache = new RedisPermissionResolver(inner, client as never, ttl);
    return { inner, client, cache };
  }

  it('reads a hit in one round trip without RPC', async () => {
    const { cache, inner, client } = setup();
    client.eval.mockResolvedValueOnce(['epoch', '4', 'token', JSON.stringify({ epoch: 'epoch', generation: '4', userToken: 'token', result }), '1700000000123']);
    expect([...(await cache.permissionsOf('u', 'r'))]).toEqual(result.permissions);
    expect(inner.resolveAccess).not.toHaveBeenCalled();
    expect(client.eval).toHaveBeenCalledTimes(1);
    expect(client.eval).toHaveBeenCalledWith(AUTHZ_READ, {
      keys: ['authz:epoch', 'authz:gen', 'authz:uv:u'], arguments: ['u', expect.any(String), expect.any(String), '320000'],
    });
  });

  it.each([300, 17])('stores the entire successful response with TTL %i and the pre-RPC snapshot', async (ttl) => {
    const { cache, inner, client } = setup(ttl);
    client.eval.mockResolvedValueOnce(['epoch', '4', 'token', null, '1700000000123']);
    await cache.permissionsOf('u', 'request');
    expect(inner.resolveAccess).toHaveBeenCalledWith('u', 'request');
    expect(client.eval).toHaveBeenLastCalledWith(AUTHZ_WRITE, {
      keys: ['authz:epoch', 'authz:gen', 'authz:uv:u'],
      arguments: ['epoch', '4', 'token', 'u', JSON.stringify({ epoch: 'epoch', generation: '4', userToken: 'token', result }), String(ttl), '1700000000123'],
    });
  });

  it('does not cache RPC errors or malformed results', async () => {
    const { cache, inner, client } = setup();
    inner.resolveAccess.mockRejectedValueOnce(new Error('RPC down')).mockResolvedValueOnce({ permissions: [1] });
    await expect(cache.permissionsOf('u', 'r')).rejects.toThrow('RPC down');
    await expect(cache.permissionsOf('u', 'r')).rejects.toThrow('Invalid permissions response');
    expect(client.eval).toHaveBeenCalledTimes(2);
  });

  it('keeps the original server snapshot deadline when RPC outlasts the cache TTL', async () => {
    jest.useFakeTimers();
    try {
      const { cache, inner, client } = setup(1);
      let finish!: (value: unknown) => void;
      inner.resolveAccess.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      client.eval.mockResolvedValueOnce(['epoch', '4', 'token', null, '1700000000123']).mockResolvedValueOnce(0);
      const request = cache.permissionsOf('u', 'r');
      await jest.advanceTimersByTimeAsync(1500);
      finish(result);
      await expect(request).resolves.toEqual(new Set(result.permissions));
      expect(client.eval).toHaveBeenLastCalledWith(AUTHZ_WRITE, {
        keys: ['authz:epoch', 'authz:gen', 'authz:uv:u'],
        arguments: ['epoch', '4', 'token', 'u', JSON.stringify({ epoch: 'epoch', generation: '4', userToken: 'token', result }), '1', '1700000000123'],
      });
      expect(client.eval).toHaveBeenCalledTimes(2);
    } finally { jest.useRealTimers(); }
  });

  it('does not write a result if the read had no epoch or generation', async () => {
    const { cache, client } = setup();
    client.eval.mockResolvedValueOnce([null, null, null, null, '1700000000123']);
    await cache.permissionsOf('u', 'r');
    expect(client.eval).toHaveBeenCalledTimes(1);
  });

  it.each(['epoch', 'generation', 'userToken'])('rejects cached data with a mismatched %s', async (part) => {
    const { cache, inner, client } = setup();
    const entry = { epoch: 'epoch', generation: '4', userToken: 'token', result, [part]: 'old' };
    client.eval.mockResolvedValueOnce(['epoch', '4', 'token', JSON.stringify(entry), '1700000000123']);
    await cache.permissionsOf('u', 'r');
    expect(inner.resolveAccess).toHaveBeenCalledTimes(1);
    expect(client.eval).toHaveBeenCalledTimes(2);
  });

  it('sets a deadline for every read, write and invalidation command', async () => {
    const { cache, client } = setup();
    await cache.permissionsOf('u', 'r');
    await cache.invalidateUser('u');
    await cache.invalidateAll();
    expect(client.withCommandOptions).toHaveBeenCalledTimes(4);
    for (const [options] of client.withCommandOptions.mock.calls) {
      expect(options).toEqual({ timeout: 100, rejectInFlight: true });
    }
    expect(client.eval.mock.calls[2][1].arguments).toEqual(['u', expect.any(String), '320000']);
  });

  it('bounds the whole RPC lookup and never writes a late RPC result', async () => {
    jest.useFakeTimers();
    try {
      const { inner, client } = setup();
      let finish!: (value: unknown) => void;
      inner.resolveAccess.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      const cache = new RedisPermissionResolver(inner, client as never, 1, 50);
      const request = expect(cache.permissionsOf('u', 'r')).rejects.toThrow('Authorization RPC deadline exceeded');
      await jest.advanceTimersByTimeAsync(51);
      await request;
      finish(result);
      await Promise.resolve();
      expect(client.eval).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
  });

  it('falls back on Redis read failure and warns without caching', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { cache, inner, client } = setup();
      client.eval.mockRejectedValue(new Error('Redis down'));
      await expect(cache.permissionsOf('u', 'r')).resolves.toEqual(new Set(result.permissions));
      expect(inner.resolveAccess).toHaveBeenCalledTimes(1);
      expect(client.eval).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('Authorization cache read failed; using RPC');
    } finally { warn.mockRestore(); }
  });

  it('returns successful RPC data when the conditional write fails', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { cache, client } = setup();
      client.eval.mockResolvedValueOnce(['epoch', '4', 'token', null, '1700000000123']).mockRejectedValueOnce(new Error('Redis down'));
      await expect(cache.permissionsOf('u', 'r')).resolves.toEqual(new Set(result.permissions));
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it('caches valid empty permissions and rejects invalid TTLs', async () => {
    const { cache, inner, client } = setup();
    inner.resolveAccess.mockResolvedValue({ userId: 'missing', permissions: [] });
    await expect(cache.permissionsOf('missing', 'r')).resolves.toEqual(new Set());
    expect(client.eval).toHaveBeenCalledTimes(2);
    expect(() => setup(0)).toThrow('Invalid authorization cache TTL');
  });
});

describe('AuthorizationEventsController', () => {
  it('invalidates users and generations and rejects malformed or unsupported events', async () => {
    const cache = { invalidateUser: jest.fn(), invalidateAll: jest.fn() };
    const controller = new AuthorizationEventsController(cache as never);
    const event = { version: 1, data: { userId: 'u' } } as RmqEvent<{ userId: string }>;
    await controller.userChanged(event);
    await controller.globalChanged(event);
    expect(cache.invalidateUser).toHaveBeenCalledWith('u');
    expect(cache.invalidateAll).toHaveBeenCalledTimes(1);
    await expect(controller.userChanged({ ...event, data: { userId: '' } })).rejects.toThrow('Invalid authorization');
    await expect(controller.globalChanged({ ...event, version: 2 })).rejects.toThrow('Unsupported');
  });
});
