import { JwtAuthenticator } from './auth/jwt-authenticator';
import { RpcPermissionResolver } from './auth/permission-resolver';
import { createAuthorizationRedis, RedisPermissionResolver } from '../authorization-cache';
import { CircuitRegistry } from './circuit-breaker';
import { ConfigError } from './errors';
import type { GatewayConfig } from './config';
import { RegistryDiscovery } from './discovery/registry-discovery';
import type { ServiceDiscovery } from './discovery/types';
import { GatewayHandler, type GatewayLogger } from './gateway-handler';
import { RoundRobinBalancer } from './load-balancer';
import { RouteTable } from './route-table';
import { loadSpec, type LoadedSpec } from './spec-loader';
import { TcpTransport } from './transport/tcp-transport';
import type { RpcTransport } from './transport/types';

/**
 * CONTROL PLANE gom lại: từ config dựng mọi thứ data plane cần.
 * Chạy MỘT LẦN trước khi server nhận request. Lỗi config/spec ném ra ngay (fail-fast).
 * Riêng registry chết thì KHÔNG fail: gateway vẫn chạy và tự đồng bộ khi registry sống lại (AP).
 */
export interface Gateway {
  config: GatewayConfig;
  spec: LoadedSpec;
  handler: GatewayHandler;
  transport: RpcTransport;
  discovery: ServiceDiscovery;
  /** Pattern có trong spec nhưng lúc khởi động chưa có instance nào xử lý (sẽ trả 503). */
  unservedPatterns: string[];
  authorizationCache?: RedisPermissionResolver;
  closeAuthorizationCache?: () => void;
}

export async function buildGateway(config: GatewayConfig, logger?: GatewayLogger): Promise<Gateway> {
  const spec = await loadSpec(config.specPath);
  if (spec.routes.some(r => r.requiresAuth !== false) && !config.auth) throw new ConfigError('Protected routes require KEYCLOAK_ISSUER and KEYCLOAK_AUDIENCE');
  const routeTable = RouteTable.from(spec.routes);
  const transport = new TcpTransport();
  const specPatterns = spec.routes.map((r) => r.operationId);
  const unserved = (served: string[]) => {
    const set = new Set(served);
    return specPatterns.filter((id) => !set.has(id));
  };

  const discovery = new RegistryDiscovery({
    registryUrl: config.discovery.url,
    pollIntervalMs: config.discovery.pollIntervalMs,
    logger,
  });
  await discovery.start();
  const served = discovery.patterns();
  // Registry thay đổi liên tục: mỗi lần bảng đổi, nhắc lại pattern nào đang không có ai xử lý.
  discovery.onChange((patterns) => {
    const missing = unserved(patterns);
    if (missing.length) logger?.warn(`No instance registered for: ${missing.join(', ')} (requests will get 503)`);
  });

  const balancer = new RoundRobinBalancer();
  const circuits = new CircuitRegistry({
    config: config.circuitBreaker,
    log: (message) => logger?.log?.(message),
  });
  discovery.onChange(() => circuits.retainInstances(discovery.instanceIds()));
  circuits.retainInstances(discovery.instanceIds());
  // Bật resolver nếu có ít nhất một route kiểm tra permission hoặc cần forward permission xuống service.
  const needsPermissions = spec.routes.some(
    (r) => (r.permissions?.length ?? 0) > 0 || r.forwardPermissions === true,
  );
  const rpcResolver = needsPermissions
    ? new RpcPermissionResolver({
        discovery,
        transport,
        balancer,
        circuits,
        timeoutMs: config.rpcTimeoutMs,
        maxAttempts: config.failoverMaxAttempts,
        onRpc: () => logger?.log?.('Authorization RPC: authorization.access.resolve'),
      })
    : undefined;
  const redis = rpcResolver && process.env.REDIS_URI ? createAuthorizationRedis(process.env.REDIS_URI) : undefined;
  const authorizationCache = redis && rpcResolver
    ? new RedisPermissionResolver(rpcResolver, redis, config.authz.cacheTtlMs / 1000, config.rpcTimeoutMs, config.authz.redisTimeoutMs)
    : undefined;
  if (rpcResolver && !redis) logger?.warn('REDIS_URI is unset; authorization requests use RPC without caching');
  const permissionResolver = authorizationCache ?? rpcResolver;

  const handler = new GatewayHandler({
    authenticator: config.auth ? new JwtAuthenticator(config.auth.issuer, config.auth.audience, config.auth.jwksUrl) : undefined,
    permissionResolver,
    circuits,
    corsOrigins: config.corsOrigins,
    routeTable,
    discovery,
    transport,
    balancer,
    rpcTimeoutMs: config.rpcTimeoutMs,
    maxAttempts: config.failoverMaxAttempts,
    logger,
  });

  return {
    config, spec, handler, transport, discovery, unservedPatterns: unserved(served), authorizationCache,
    closeAuthorizationCache: redis ? () => { if (redis.isOpen) redis.destroy(); } : undefined,
  };
}
