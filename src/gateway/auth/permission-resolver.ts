import { buildGatewayData } from '@lib-infrastructure/gateway-rpc';
import { retryAfterSeconds, type CircuitRegistry } from '../circuit-breaker';
import type { Instance, ServiceDiscovery } from '../discovery/types';
import type { LoadBalancer } from '../load-balancer';
import { asRemoteError, GatewayError } from '../problem';
import { RpcRemoteError, type RpcTransport } from '../transport/types';

/**
 * Nguồn permission của một user. Gateway KHÔNG tin permission do client gửi:
 * chỉ tin kết quả của port này (w-authorization), lấy theo `sub` đã được xác minh từ JWT.
 */
export interface PermissionResolver {
  permissionsOf(userId: string, requestId: string): Promise<ReadonlySet<string>>;
}

/** Pattern nội bộ của w-authorization; KHÔNG có route HTTP tương ứng trong OpenAPI. */
export const AUTHZ_PATTERN = 'authorization.access.resolve';

export interface RpcPermissionResolverOptions {
  discovery: ServiceDiscovery;
  transport: RpcTransport;
  balancer: LoadBalancer;
  circuits?: CircuitRegistry;
  timeoutMs: number;
  /** Số instance tối đa được thử. Đọc quyền là thao tác chỉ đọc nên thử lại sang instance khác là an toàn. */
  maxAttempts: number;
  pattern?: string;
  onRpc?: () => void;
}

/** Hỏi service phân quyền (w-authorization) qua cùng discovery + transport với request thường. */
export class RpcPermissionResolver implements PermissionResolver {
  constructor(private readonly options: RpcPermissionResolverOptions) {}

  async permissionsOf(userId: string, requestId: string): Promise<ReadonlySet<string>> {
    return parsePermissions(await this.resolveAccess(userId, requestId));
  }

  async resolveAccess(userId: string, requestId: string): Promise<unknown> {
    const { discovery, transport, balancer, circuits, timeoutMs, maxAttempts } = this.options;
    const pattern = this.options.pattern ?? AUTHZ_PATTERN;
    const instances = await discovery.resolve(pattern);
    if (instances.length === 0) throw new Error(`No instance handles "${pattern}"`);

    const data = buildGatewayData({
      params: { id: userId },
      requestId,
    });
    let lastError: unknown;
    let retryMs = Infinity;
    let attempts = 0;
    const candidates: Instance[] = balancer.order(pattern, instances);
    for (const instance of candidates) {
      const breaker = circuits?.get(instance);
      const finish = breaker?.acquire();
      if (breaker && !finish) {
        retryMs = Math.min(retryMs, breaker.retryMs);
        continue;
      }
      let healthy = false;
      try {
        this.options.onRpc?.();
        const result = await transport.send(instance, pattern, data, timeoutMs);
        parsePermissions(result);
        healthy = true;
        return result;
      } catch (error) {
        const remote = error instanceof RpcRemoteError ? asRemoteError(error.payload) : undefined;
        healthy = remote !== undefined && remote.statusCode < 500;
        lastError = error;
        if (++attempts >= maxAttempts) break;
      } finally {
        finish?.(healthy);
      }
    }
    if (lastError !== undefined) throw lastError;
    circuits?.recordRejected(instances[0].service);
    throw new GatewayError(503, 'SERVICE_UNAVAILABLE', 'All service instances are temporarily unavailable', {
      'retry-after': retryAfterSeconds(retryMs),
    });
  }
}

/** Kiểm tra hình dạng phản hồi: sai hợp đồng thì coi là lỗi (từ chối), không đoán. */
export function parsePermissions(result: unknown): ReadonlySet<string> {
  const permissions = (result as { permissions?: unknown } | null)?.permissions;
  if (!Array.isArray(permissions) || permissions.some((key) => typeof key !== 'string')) {
    throw new Error('Invalid permissions response');
  }
  return new Set(permissions as string[]);
}

export interface CachingPermissionResolverOptions {
  ttlMs: number;
  maxEntries: number;
  /** Chỉ để test. */
  now?: () => number;
}

/**
 * Cache theo userId có TTL ngắn:
 *  - single-flight: nhiều request cùng user đang chờ chỉ gây MỘT lần tra;
 *  - chỉ cache kết quả thành công (lỗi không bị "nhớ", lần sau thử lại);
 *  - giới hạn số entry, đầy thì bỏ entry cũ nhất.
 * Đổi quyền hoặc khóa tài khoản có hiệu lực sau tối đa một TTL.
 */
export class CachingPermissionResolver implements PermissionResolver {
  private readonly entries = new Map<string, { value: ReadonlySet<string>; expiresAt: number }>();
  private readonly inflight = new Map<string, Promise<ReadonlySet<string>>>();
  private readonly now: () => number;

  constructor(
    private readonly inner: PermissionResolver,
    private readonly options: CachingPermissionResolverOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  async permissionsOf(userId: string, requestId: string): Promise<ReadonlySet<string>> {
    const hit = this.entries.get(userId);
    if (hit) {
      if (hit.expiresAt > this.now()) return hit.value;
      this.entries.delete(userId);
    }
    const pending = this.inflight.get(userId);
    if (pending) return pending;

    const lookup = this.inner
      .permissionsOf(userId, requestId)
      .then((value) => {
        this.store(userId, value);
        return value;
      })
      .finally(() => this.inflight.delete(userId));
    this.inflight.set(userId, lookup);
    return lookup;
  }

  private store(userId: string, value: ReadonlySet<string>) {
    if (this.entries.size >= this.options.maxEntries && !this.entries.has(userId)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(userId, { value, expiresAt: this.now() + this.options.ttlMs });
  }
}
