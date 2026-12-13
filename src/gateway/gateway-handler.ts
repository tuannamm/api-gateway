import { CircuitRegistry, defaults, retryAfterSeconds } from './circuit-breaker';
import { RequestContext } from '@lib-infrastructure/core';
import {
  buildGatewayData,
  GatewayInputError,
  type GatewayData,
  type GatewayUser,
} from '@lib-infrastructure/gateway-rpc';
import type { Authenticator } from './auth/jwt-authenticator';
import type { PermissionResolver } from './auth/permission-resolver';
import type { Instance, ServiceDiscovery } from './discovery/types';
import type { LoadBalancer } from './load-balancer';
import { asRemoteError, GatewayError, PROBLEM_CONTENT_TYPE, toProblem } from './problem';
import { REQUEST_ID_HEADER, resolveRequestId } from './request-id';
import type { RouteTable } from './route-table';
import type { RouteDefinition } from './types';
import {
  RpcConnectionError,
  RpcPatternNotHandledError,
  RpcRemoteError,
  RpcTimeoutError,
  type RpcTransport,
} from './transport/types';

/**
 * DATA PLANE: xử lý một HTTP request từ đầu đến cuối.
 * Không biết gì về NestJS/Fastify: nhận một object thuần, trả một object thuần.
 * Nhờ vậy unit test chỉ cần fake discovery + fake transport, không cần mạng.
 */

export type HeaderMap = Record<string, string | string[] | undefined>;

export interface IncomingRequest {
  method: string;
  /** Path + query, VD "/users/42?active=true". */
  url: string;
  /** Tên header viết thường (Node/Fastify đã chuẩn hoá). */
  headers: HeaderMap;
  body?: unknown;
}

export interface OutgoingResponse {
  status: number;
  headers: Record<string, string>;
  /** undefined → không có body (VD 204). */
  body?: unknown;
}

export interface GatewayLogger {
  /** Thông tin bình thường (VD snapshot discovery đổi). Không bắt buộc. */
  log?(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface GatewayHandlerOptions {
  authenticator?: Authenticator;
  /**
   * Các origin được phép gọi từ trình duyệt (CORS). Rỗng/không có = tắt CORS.
   * Chỉ nhận origin chính xác (không có ký tự đại diện): gateway dùng header Authorization.
   */
  corsOrigins?: readonly string[];
  /** Nguồn permission của user. Bắt buộc nếu có route khai báo x-required-permissions khác rỗng hoặc x-forward-permissions: true. */
  permissionResolver?: PermissionResolver;
  routeTable: RouteTable;
  discovery: ServiceDiscovery;
  transport: RpcTransport;
  balancer: LoadBalancer;
  circuits?: CircuitRegistry;
  circuitBreaker?: typeof defaults;
  now?: () => number;
  rpcTimeoutMs: number;
  /** Số instance tối đa được thử cho một request (1 = tắt failover). */
  maxAttempts: number;
  logger?: GatewayLogger;
}

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
const CORS_ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE';
const CORS_ALLOWED_HEADERS = 'authorization, content-type, x-request-id, idempotency-key';
const CORS_EXPOSED_HEADERS = 'x-request-id';
const CORS_MAX_AGE_SECONDS = '600';
const silentLogger: GatewayLogger = { warn: () => undefined, error: () => undefined };

export class GatewayHandler {
  private readonly circuits: CircuitRegistry;
  private readonly logger: GatewayLogger;
  private readonly corsOrigins: ReadonlySet<string>;

  constructor(private readonly options: GatewayHandlerOptions) {
    this.logger = options.logger ?? silentLogger;
    this.corsOrigins = new Set(options.corsOrigins ?? []);
    this.circuits = options.circuits ?? new CircuitRegistry({
      config: options.circuitBreaker,
      now: options.now,
      log: (message) => this.logger.log?.(message),
    });
  }

  retainInstances(ids: Set<string>): void {
    this.circuits.retainInstances(ids);
  }

  private async authenticate(header: string | string[] | undefined) {
    if (!this.options.authenticator) throw new GatewayError(503, 'AUTH_UNAVAILABLE', 'Authentication is not configured');
    return this.options.authenticator.authenticate(header);
  }

  /**
   * Từ chối mặc định: thiếu bất kỳ permission nào → 403; không tra được → 503 (fail closed).
   * Thông báo 403 không liệt kê permission cần thiết để không lộ cấu trúc phân quyền.
   * Khi route bật `forwardPermissions`, luôn tra permission (kể cả khi required rỗng) và trả danh sách đã sắp xếp.
   */
  private async authorize(
    route: RouteDefinition,
    user: GatewayUser | undefined,
    requestId: string,
  ): Promise<string[] | undefined> {
    const required = route.permissions ?? [];
    const shouldForward = route.requiresAuth !== false && route.forwardPermissions === true;
    if (required.length === 0 && !shouldForward) return undefined;
    const resolver = this.options.permissionResolver;
    if (!user || !resolver) {
      this.logger.error(`[${requestId}] "${route.operationId}" requires permissions but no resolver/user is available`);
      throw new GatewayError(503, 'AUTHZ_UNAVAILABLE', 'Authorization is temporarily unavailable');
    }
    let granted: ReadonlySet<string>;
    try {
      granted = await resolver.permissionsOf(user.sub, requestId);
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      this.logger.error(`[${requestId}] permission lookup failed: ${(error as Error)?.message ?? String(error)}`);
      throw new GatewayError(503, 'AUTHZ_UNAVAILABLE', 'Authorization is temporarily unavailable');
    }
    if (!required.every((key) => granted.has(key))) {
      throw new GatewayError(403, 'FORBIDDEN', 'You do not have permission to perform this operation');
    }
    // Sắp xếp ổn định để service không phụ thuộc thứ tự lặp của Set.
    return shouldForward ? [...granted].sort() : undefined;
  }

  /**
   * CORS nằm NGOÀI xác thực: preflight (OPTIONS) do trình duyệt tự gửi và KHÔNG mang token,
   * nên phải trả lời trước bước authenticate. Origin lạ không nhận header CORS nào.
   */
  async handle(request: IncomingRequest): Promise<OutgoingResponse> {
    const requestId = RequestContext.current()?.requestId ?? resolveRequestId(request.headers[REQUEST_ID_HEADER]);
    return RequestContext.run({ requestId }, () => this.handleRequest({ ...request, headers: { ...request.headers, [REQUEST_ID_HEADER]: requestId } }));
  }

  private async handleRequest(request: IncomingRequest): Promise<OutgoingResponse> {
    if (this.corsOrigins.size === 0) return this.dispatch(request);

    const origin = firstHeader(request.headers.origin);
    const allowed = origin !== undefined && this.corsOrigins.has(origin);
    const isPreflight =
      request.method.toUpperCase() === 'OPTIONS' &&
      origin !== undefined &&
      firstHeader(request.headers['access-control-request-method']) !== undefined;

    if (isPreflight) {
      const requestId = resolveRequestId(request.headers[REQUEST_ID_HEADER]);
      if (!allowed) {
        const error = new GatewayError(403, 'CORS_ORIGIN_NOT_ALLOWED', 'Origin is not allowed');
        return {
          status: 403,
          headers: { 'content-type': PROBLEM_CONTENT_TYPE, [REQUEST_ID_HEADER]: requestId, vary: 'Origin' },
          body: toProblem(error, requestId, new URL(request.url, 'http://gateway').pathname),
        };
      }
      return {
        status: 204,
        headers: {
          'access-control-allow-origin': origin,
          'access-control-allow-methods': CORS_ALLOWED_METHODS,
          'access-control-allow-headers': CORS_ALLOWED_HEADERS,
          'access-control-max-age': CORS_MAX_AGE_SECONDS,
          vary: 'Origin',
        },
      };
    }

    const response = await this.dispatch(request);
    return {
      ...response,
      headers: {
        ...response.headers,
        vary: 'Origin',
        ...(allowed && {
          'access-control-allow-origin': origin,
          'access-control-expose-headers': CORS_EXPOSED_HEADERS,
        }),
      },
    };
  }

  private async dispatch(request: IncomingRequest): Promise<OutgoingResponse> {
    const requestId = resolveRequestId(request.headers[REQUEST_ID_HEADER]);
    const { pathname, query } = parseUrl(request.url);

    try {
      // 1. Route
      const match = this.options.routeTable.match(request.method, pathname);
      switch (match.kind) {
        case 'not_found':
          throw new GatewayError(404, 'ROUTE_NOT_FOUND', `No route for ${request.method} ${pathname}`);
        case 'method_not_allowed':
          throw new GatewayError(
            405,
            'METHOD_NOT_ALLOWED',
            `${request.method} is not allowed on ${pathname}`,
            { allow: match.allowed.map((m) => m.toUpperCase()).join(', ') },
          );
        case 'invalid_path':
          throw new GatewayError(400, 'INVALID_PATH', 'Path contains malformed percent-encoding');
      }
      const { route, params } = match;

      const authenticatedUser = route.requiresAuth !== false
        ? await this.authenticate(request.headers.authorization)
        : undefined;

      // Phân quyền: permission lấy từ nguồn tin cậy theo user.sub, KHÔNG bao giờ từ request.
      const forwardedPermissions = await this.authorize(route, authenticatedUser, requestId);

      // Dựng lại object user từ đầu: chỉ giữ sub/iss và gắn permissions khi route bật cờ.
      const user: GatewayUser | undefined = authenticatedUser
        ? {
            sub: authenticatedUser.sub,
            iss: authenticatedUser.iss,
            ...(forwardedPermissions !== undefined && { permissions: forwardedPermissions }),
          }
        : undefined;

      // 2. Payload phẳng: gộp path + query + body và metadata do gateway kiểm soát (allowlist).
      const data = buildGatewayData({
        params,
        query,
        body: request.body,
        user,
        requestId,
        idempotencyKey: idempotencyKey(request.headers),
      });

      // 3. Ai xử lý pattern này?
      const instances = await this.options.discovery.resolve(route.operationId);
      if (instances.length === 0) {
        this.logger.warn(`[${requestId}] no instance handles pattern "${route.operationId}"`);
        throw new GatewayError(
          503,
          'NO_INSTANCE',
          `No service instance is available for "${route.operationId}"`,
        );
      }
      // 4. Chọn instance (round-robin) và gửi, failover khi chắc chắn chưa gửi được.
      const result = await this.sendWithFailover(instances, route.operationId, data, requestId);

      // 5. Thành công: status lấy từ spec, vì message RPC không có khái niệm HTTP status.
      const headers: Record<string, string> = { [REQUEST_ID_HEADER]: requestId };
      if (['identity.users.create', 'identity.users.resetPassword'].includes(route.operationId)) {
        headers['cache-control'] = 'no-store';
      }
      if (route.successStatus === 204) return { status: 204, headers };
      headers['content-type'] = JSON_CONTENT_TYPE;
      return { status: route.successStatus, headers, body: result ?? null };
    } catch (error) {
      const gatewayError = this.toGatewayError(error, requestId);
      return {
        status: gatewayError.status,
        headers: {
          ...gatewayError.headers,
          [REQUEST_ID_HEADER]: requestId,
          'content-type': PROBLEM_CONTENT_TYPE,
        },
        body: toProblem(gatewayError, requestId, pathname),
      };
    }
  }

  /**
   * Thử lần lượt theo thứ tự load balancer trả về.
   * CHỈ chuyển sang instance kế khi lỗi là RpcConnectionError với delivered === false:
   * request chắc chắn chưa tới service nên gửi lại không thể tạo trùng (kể cả POST).
   * Mọi lỗi khác (timeout, mất kết nối giữa chừng, lỗi từ service) ném ngay: service có thể đã xử lý.
   */
  private async sendWithFailover(
    instances: readonly Instance[],
    pattern: string,
    payload: GatewayData,
    requestId: string,
  ): Promise<unknown> {
    // Một gateway chỉ phục vụ một project nên khoá cân bằng tải chỉ cần là pattern.
    const candidates = this.options.balancer.order(pattern, instances);
    let retryMs = Infinity;
    let lastError: RpcConnectionError | undefined;
    const failed: string[] = [];
    for (const instance of candidates) {
      const breaker = this.circuits.get(instance);
      const finish = breaker.acquire();
      if (!finish) {
        retryMs = Math.min(retryMs, breaker.retryMs);
        continue;
      }

      let healthy = false;
      try {
        if (lastError) this.logger.warn(`[${requestId}] ${lastError.message}; failing over to the next instance`);
        const result = await this.options.transport.send(instance, pattern, payload, this.options.rpcTimeoutMs);
        healthy = true;
        return result;
      } catch (error) {
        const remote = error instanceof RpcRemoteError ? asRemoteError(error.payload) : undefined;
        healthy = remote !== undefined && remote.statusCode < 500;
        if (!(error instanceof RpcConnectionError) || error.delivered) throw error;
        failed.push(instance.id);
        lastError = error;
        if (failed.length >= this.options.maxAttempts) break;
      } finally {
        finish(healthy);
      }
    }
    if (lastError) {
      this.logger.warn(`[${requestId}] all ${failed.length} instance(s) unreachable: ${failed.join(', ')}`);
      throw lastError;
    }
    this.circuits.recordRejected(instances[0].service);
    throw new GatewayError(503, 'SERVICE_UNAVAILABLE', 'All service instances are temporarily unavailable', {
      'retry-after': retryAfterSeconds(retryMs),
    });
  }

  /** Dịch MỌI lỗi về GatewayError. Đây là chỗ duy nhất quyết định mã HTTP của lỗi. */
  private toGatewayError(error: unknown, requestId: string): GatewayError {
    if (error instanceof GatewayError) return error;
    if (error instanceof GatewayInputError) {
      return new GatewayError(error.statusCode, error.code, error.message, {}, error.details);
    }

    if (error instanceof RpcTimeoutError) {
      this.logger.warn(`[${requestId}] ${error.message}`);
      return new GatewayError(504, 'UPSTREAM_TIMEOUT', 'The service did not respond in time');
    }
    if (error instanceof RpcConnectionError) {
      this.logger.error(`[${requestId}] ${error.message}`);
      return new GatewayError(502, 'UPSTREAM_UNAVAILABLE', 'The service is unreachable');
    }
    if (error instanceof RpcPatternNotHandledError) {
      // Spec có route nhưng service không có @MessagePattern tương ứng: lỗi cấu hình, cần log rõ.
      this.logger.error(`[${requestId}] ${error.message}`);
      return new GatewayError(502, 'PATTERN_NOT_HANDLED', 'The service cannot handle this operation');
    }
    if (error instanceof RpcRemoteError) {
      const remote = asRemoteError(error.payload);
      if (remote) {
        return new GatewayError(remote.statusCode, remote.code, remote.message, {}, remote.details);
      }
      // Service ném lỗi không theo hợp đồng (VD Error thường → NestJS gửi "Internal server error").
      this.logger.error(`[${requestId}] ${error.message}: ${safeStringify(error.payload)}`);
      return new GatewayError(502, 'UPSTREAM_ERROR', 'The service failed to process the request');
    }

    // Lỗi của chính gateway: không lộ chi tiết cho client, chỉ log.
    this.logger.error(`[${requestId}] unexpected error: ${(error as Error)?.stack ?? String(error)}`);
    return new GatewayError(500, 'INTERNAL_ERROR', 'Unexpected gateway error');
  }
}

function parseUrl(url: string): { pathname: string; query: Record<string, string | string[]> } {
  const queryStart = url.indexOf('?');
  const pathname = queryStart === -1 ? url : url.slice(0, queryStart);
  const query: Record<string, string | string[]> = Object.create(null);
  if (queryStart !== -1) {
    for (const [key, value] of new URLSearchParams(url.slice(queryStart + 1))) {
      const existing = query[key];
      query[key] = existing === undefined ? value : [...([] as string[]).concat(existing), value];
    }
  }
  return { pathname, query };
}

function idempotencyKey(headers: HeaderMap): string | undefined {
  const value = headers['idempotency-key'];
  return typeof value === 'string' && value !== '' && value.length <= MAX_IDEMPOTENCY_KEY_LENGTH
    ? value
    : undefined;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : value?.[0];
}
