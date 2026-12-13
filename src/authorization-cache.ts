import { instruments } from '@lib-infrastructure/observability';
import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { parsePermissions, type PermissionResolver, type RpcPermissionResolver } from './gateway/auth/permission-resolver';

// Read the epoch, generation, user token, value and server time atomically in one round trip.
// shortcut: old AOF/RDB rollback is undetectable; use a durable external epoch if rollback detection becomes required.
export const AUTHZ_READ = `
local time = redis.call('TIME')
local snapshotTime = time[1] .. string.format('%03d', math.floor(tonumber(time[2]) / 1000))
local epoch = redis.call('GET', KEYS[1])
local gen = redis.call('GET', KEYS[2])
if not epoch or not gen then
  if not epoch then redis.call('SET', KEYS[1], ARGV[2], 'NX')
  else redis.call('SET', KEYS[1], ARGV[2]) end
  redis.call('SET', KEYS[2], '1')
  return {false, false, false, false, snapshotTime}
end
local token = redis.call('GET', KEYS[3])
if not token then
  token = ARGV[3]
  redis.call('SET', KEYS[3], token, 'PX', ARGV[4], 'NX')
end
return {epoch, gen, token, redis.call('GET', 'authz:' .. gen .. ':user:' .. ARGV[1]) or false, snapshotTime}
`;
export const AUTHZ_WRITE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] or
   redis.call('GET', KEYS[2]) ~= ARGV[2] or
   redis.call('GET', KEYS[3]) ~= ARGV[3] then return 0 end
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local expiresAt = tonumber(ARGV[7]) + tonumber(ARGV[6]) * 1000
if now >= expiresAt then return 0 end
local key = 'authz:' .. ARGV[2] .. ':user:' .. ARGV[4]
redis.call('SET', key, ARGV[5])
redis.call('PEXPIREAT', key, expiresAt)
return 1
`;
export const AUTHZ_INVALIDATE_USER = `
local gen = redis.call('GET', KEYS[2])
redis.call('SET', KEYS[3], ARGV[2], 'PX', ARGV[3])
if gen then return redis.call('DEL', 'authz:' .. gen .. ':user:' .. ARGV[1]) end
return 0
`;
export const AUTHZ_INVALIDATE_ALL = `
local epoch = redis.call('GET', KEYS[1])
local gen = redis.call('GET', KEYS[2])
if not epoch or not gen then
  if not epoch then redis.call('SET', KEYS[1], ARGV[1], 'NX')
  else redis.call('SET', KEYS[1], ARGV[1]) end
  redis.call('SET', KEYS[2], '1')
  return 1
end
return redis.call('INCR', KEYS[2])
`;

type Snapshot = [epoch: string | null, generation: string | null, userToken: string | null, value: string | null, snapshotTime: string];

interface AuthorizationRedis {
  withCommandOptions(options: { timeout: number; rejectInFlight: boolean }): {
    eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  };
}

async function rpcWithDeadline(work: Promise<unknown>, timeoutMs: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Authorization RPC deadline exceeded')), timeoutMs);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

export class RedisPermissionResolver implements PermissionResolver {
  private readonly logger = new Logger(RedisPermissionResolver.name);

  constructor(
    private readonly inner: Pick<RpcPermissionResolver, 'resolveAccess'>,
    readonly client: AuthorizationRedis,
    private readonly ttlSeconds = 300,
    private readonly rpcTimeoutMs = 10_000,
    private readonly redisTimeoutMs = 100,
  ) {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) throw new Error('Invalid authorization cache TTL');
    if (!Number.isSafeInteger(rpcTimeoutMs) || rpcTimeoutMs < 1) throw new Error('Invalid authorization RPC timeout');
    if (!Number.isSafeInteger(redisTimeoutMs) || redisTimeoutMs < 1) throw new Error('Invalid authorization Redis timeout');
  }

  // Keep tokens for cache TTL + twice RPC timeout; an older RPC cannot write because its whole lookup has timed out.
  private get userTokenTtlMs(): number { return this.ttlSeconds * 1000 + 2 * this.rpcTimeoutMs; }

  private redis() {
    // Reject sent commands too; late writes still have to pass epoch/generation/token checks in Lua.
    return this.client.withCommandOptions({ timeout: this.redisTimeoutMs, rejectInFlight: true });
  }

  async permissionsOf(userId: string, requestId: string): Promise<ReadonlySet<string>> {
    let snapshot: Snapshot | undefined;
    try {
      snapshot = await this.redis().eval(AUTHZ_READ, {
        keys: ['authz:epoch', 'authz:gen', `authz:uv:${userId}`],
        arguments: [userId, randomUUID(), randomUUID(), String(this.userTokenTtlMs)],
      }) as Snapshot;
      if (snapshot[0] && snapshot[1] && snapshot[2] && snapshot[3]) {
        const entry = JSON.parse(snapshot[3]);
        if (entry?.epoch === snapshot[0] && entry.generation === snapshot[1] && entry.userToken === snapshot[2]) {
          const permissions = parsePermissions(entry.result);
          instruments().authzCacheRequests.add(1, { result: 'hit' });
          return permissions;
        }
      }
    } catch {
      snapshot = undefined;
      instruments().authzCacheRequests.add(1, { result: 'error' });
      this.logger.warn('Authorization cache read failed; using RPC');
    }

    if (snapshot) instruments().authzCacheRequests.add(1, { result: 'miss' });
    const result = await rpcWithDeadline(this.inner.resolveAccess(userId, requestId), this.rpcTimeoutMs);
    const permissions = parsePermissions(result);
    if (snapshot?.[0] && snapshot[1] && snapshot[2]) {
      try {
        const [epoch, generation, userToken] = snapshot;
        await this.redis().eval(AUTHZ_WRITE, {
          keys: ['authz:epoch', 'authz:gen', `authz:uv:${userId}`],
          arguments: [epoch, generation, userToken, userId, JSON.stringify({ epoch, generation, userToken, result }), String(this.ttlSeconds), snapshot[4]],
        });
      } catch {
        this.logger.warn('Authorization cache write failed; returning RPC result');
      }
    }
    return permissions;
  }

  async invalidateUser(userId: string): Promise<void> {
    await this.redis().eval(AUTHZ_INVALIDATE_USER, {
      keys: ['authz:epoch', 'authz:gen', `authz:uv:${userId}`],
      arguments: [userId, randomUUID(), String(this.userTokenTtlMs)],
    });
  }

  async invalidateAll(): Promise<void> {
    await this.redis().eval(AUTHZ_INVALIDATE_ALL, {
      keys: ['authz:epoch', 'authz:gen'], arguments: [randomUUID()],
    });
  }
}

/** Connect in the background so a Redis outage also permits RPC fallback at startup. */
export function createAuthorizationRedis(uri: string) {
  const logger = new Logger('AuthorizationRedis');
  const client = createClient({ url: uri, disableOfflineQueue: true, socket: { connectTimeout: 1000 } });
  client.on('error', () => logger.warn('Authorization Redis unavailable; using RPC'));
  void client.connect().catch(() => logger.warn('Authorization Redis connection failed; using RPC'));
  return client;
}
