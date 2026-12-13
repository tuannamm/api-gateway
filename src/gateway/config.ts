import { defaults } from './circuit-breaker';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { ConfigError } from './errors';

/**
 * Cấu hình theo project: một instance gateway chỉ phục vụ MỘT project,
 * chọn bằng GATEWAY_PROJECT. Spec nằm ở <GATEWAY_SPECS_DIR>/<project>/<GATEWAY_SPEC_FILE>.
 */
export interface GatewayConfig {
  /** jwksUrl bỏ trống = suy ra từ issuer. */
  auth?: { issuer: string; audience: string; jwksUrl?: string };
  project: string;
  specsDir: string;
  /** Đường dẫn tuyệt đối tới file spec đã được kiểm tra là tồn tại. */
  specPath: string;
  /** Service Registry: nguồn danh sách instance. */
  discovery: DiscoveryConfig;
  /** Cấu hình circuit breaker cho từng instance. */
  circuitBreaker?: typeof defaults;
  /** Thời gian tối đa chờ service trả lời (ms). Quá thì 504. */
  rpcTimeoutMs: number;
  /** Kích thước body tối đa (byte). Quá thì 413. */
  bodyLimit: number;
  /** Số instance tối đa được thử cho một request khi failover (1 = tắt failover). */
  failoverMaxAttempts: number;
  /** Origin được phép gọi từ trình duyệt (CORS). Rỗng = tắt. */
  corsOrigins: string[];
  /** Cache permission của user (xem CachingPermissionResolver). */
  authz: { cacheTtlMs: number; cacheMaxEntries: number; redisTimeoutMs?: number };
  /** Rate limit fixed window theo IP. Không đặt = tắt. */
  rateLimit?: { max: number; windowMs: number };
  port: number;
}

/** RegistryDiscovery đồng bộ snapshot từ Service Registry ở nền, mỗi `pollIntervalMs`. */
export interface DiscoveryConfig {
  /** URL gốc của registry, đã bỏ "/" cuối. */
  url: string;
  pollIntervalMs: number;
}

const DEFAULT_REGISTRY_POLL_MS = 3_000;
const DEFAULT_SPECS_DIR = './specs';
const DEFAULT_SPEC_FILE = 'openapi.yml';
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_BODY_LIMIT = 1024 * 1024; // 1 MB
const DEFAULT_FAILOVER_MAX_ATTEMPTS = 3;
const DEFAULT_PORT = 3000;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_AUTHZ_CACHE_TTL_MS = 300_000;
const DEFAULT_AUTHZ_CACHE_MAX_ENTRIES = 10_000;

/** Chỉ chữ thường, số, `_`, `-`. Không có `/`, `.` nên không thể viết `../`. */
const PROJECT_NAME = /^[a-z0-9_-]+$/;

/**
 * Đọc và kiểm tra cấu hình. Nhận `env` và `cwd` làm tham số (thay vì đọc thẳng
 * process.env) để test truyền giá trị giả vào được.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): GatewayConfig {
  const specsDir = path.resolve(cwd, env.GATEWAY_SPECS_DIR || DEFAULT_SPECS_DIR);
  const specFile = env.GATEWAY_SPEC_FILE || DEFAULT_SPEC_FILE;
  const project = env.GATEWAY_PROJECT?.trim();

  if (!project) {
    throw new ConfigError(
      `GATEWAY_PROJECT is required. ${describeAvailableProjects(specsDir)}`,
    );
  }

  // Lớp chặn 1: kiểm tra định dạng tên. Chặn ngay `../../etc`.
  if (!PROJECT_NAME.test(project)) {
    throw new ConfigError(
      `GATEWAY_PROJECT "${project}" is invalid: only lowercase letters, digits, "_" and "-" are allowed.`,
    );
  }

  // Tên file cũng lấy từ env nên phải chặn tương tự: chỉ là tên file, không chứa thư mục.
  if (path.basename(specFile) !== specFile || specFile === '..' || specFile === '.') {
    throw new ConfigError(
      `GATEWAY_SPEC_FILE "${specFile}" must be a plain file name, not a path.`,
    );
  }

  const specPath = path.resolve(specsDir, project, specFile);

  // Lớp chặn 2 (defense in depth): sau khi resolve, đường dẫn PHẢI nằm trong specsDir.
  // Nếu sau này ai đó nới lỏng regex ở trên, lớp này vẫn bảo vệ.
  if (!isInside(specsDir, specPath)) {
    throw new ConfigError(`Resolved spec path escapes ${specsDir}: ${specPath}`);
  }

  if (!existsSync(specPath) || !statSync(specPath).isFile()) {
    throw new ConfigError(
      `Spec file not found for project "${project}": ${specPath}. ${describeAvailableProjects(specsDir)}`,
    );
  }

  const discovery = loadDiscoveryConfig(env);

  return {
    project,
    auth: loadAuthConfig(env),
    specsDir,
    specPath,
    discovery,
    circuitBreaker: {
      failureThreshold: positiveInt(env, 'GATEWAY_CB_FAILURE_THRESHOLD', defaults.failureThreshold, 100),
      openMs: positiveInt(env, 'GATEWAY_CB_OPEN_MS', defaults.openMs, 600_000, 1_000),
    },
    rpcTimeoutMs: positiveInt(env, 'GATEWAY_RPC_TIMEOUT_MS', DEFAULT_RPC_TIMEOUT_MS),
    bodyLimit: positiveInt(env, 'GATEWAY_BODY_LIMIT', DEFAULT_BODY_LIMIT),
    failoverMaxAttempts: positiveInt(env, 'GATEWAY_FAILOVER_MAX_ATTEMPTS', DEFAULT_FAILOVER_MAX_ATTEMPTS, 10),
    corsOrigins: loadCorsOrigins(env),
    authz: {
      cacheTtlMs: positiveInt(env, 'AUTHZ_CACHE_TTL_SECONDS', DEFAULT_AUTHZ_CACHE_TTL_MS / 1000, 300) * 1000,
      redisTimeoutMs: positiveInt(env, 'AUTHZ_CACHE_REDIS_TIMEOUT_MS', 100),
      cacheMaxEntries: positiveInt(env, 'AUTHZ_CACHE_MAX_ENTRIES', DEFAULT_AUTHZ_CACHE_MAX_ENTRIES, 1_000_000),
    },
    rateLimit: loadRateLimitConfig(env),
    port: positiveInt(env, 'PORT', DEFAULT_PORT, 65_535),
  };
}

/** Bật bằng GATEWAY_RATE_LIMIT_MAX (số request/cửa sổ); GATEWAY_RATE_LIMIT_WINDOW_MS tuỳ chọn (mặc định 60s). */
function loadRateLimitConfig(env: NodeJS.ProcessEnv): GatewayConfig['rateLimit'] {
  if (!env.GATEWAY_RATE_LIMIT_MAX?.trim()) return undefined;
  return {
    max: positiveInt(env, 'GATEWAY_RATE_LIMIT_MAX', 0, 1_000_000),
    windowMs: positiveInt(env, 'GATEWAY_RATE_LIMIT_WINDOW_MS', DEFAULT_RATE_LIMIT_WINDOW_MS, 86_400_000),
  };
}

/** GATEWAY_REGISTRY_URL bắt buộc: gateway chỉ lấy instance từ Service Registry. */
function loadDiscoveryConfig(env: NodeJS.ProcessEnv): DiscoveryConfig {
  const urlEnv = env.GATEWAY_REGISTRY_URL?.trim();
  if (!urlEnv) {
    throw new ConfigError('GATEWAY_REGISTRY_URL is required (Service Registry, e.g. http://localhost:8500).');
  }

  let url: URL;
  try {
    url = new URL(urlEnv);
  } catch {
    throw new ConfigError(`GATEWAY_REGISTRY_URL "${urlEnv}" is not a valid URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`GATEWAY_REGISTRY_URL must use http or https, got "${url.protocol}".`);
  }
  if (url.search || url.hash) {
    throw new ConfigError('GATEWAY_REGISTRY_URL must not contain a query string or fragment.');
  }
  return {
    url: url.toString().replace(/\/+$/, ''),
    pollIntervalMs: positiveInt(env, 'GATEWAY_REGISTRY_POLL_MS', DEFAULT_REGISTRY_POLL_MS, 60_000),
  };
}

/** Đọc số nguyên dương từ env; sai định dạng thì báo lỗi thay vì âm thầm dùng NaN. */
function positiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
  min = 1,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}, got "${raw}".`);
  }
  return value;
}

/** Liệt kê các project hiện có: mọi thư mục con có tên hợp lệ trong specsDir. */
export function listProjects(specsDir: string): string[] {
  if (!existsSync(specsDir)) return [];
  return readdirSync(specsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && PROJECT_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function describeAvailableProjects(specsDir: string): string {
  const projects = listProjects(specsDir);
  return projects.length
    ? `Available projects in ${specsDir}: ${projects.join(', ')}.`
    : `No projects found in ${specsDir}.`;
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function loadAuthConfig(env: NodeJS.ProcessEnv): GatewayConfig['auth'] {
  if (!env.KEYCLOAK_ISSUER && !env.KEYCLOAK_AUDIENCE) return undefined;
  if (!env.KEYCLOAK_ISSUER || !env.KEYCLOAK_AUDIENCE) throw new ConfigError('KEYCLOAK_ISSUER and KEYCLOAK_AUDIENCE must be configured together');
  assertPlainHttpUrl('KEYCLOAK_ISSUER', env.KEYCLOAK_ISSUER);
  // Khi gateway không gọi được issuer qua đúng địa chỉ trong token (vd. Docker): lấy khoá ở địa chỉ nội bộ.
  const jwksUrl = env.KEYCLOAK_JWKS_URL?.trim();
  if (jwksUrl) assertPlainHttpUrl('KEYCLOAK_JWKS_URL', jwksUrl);
  return { issuer: env.KEYCLOAK_ISSUER.replace(/\/+$/, ''), audience: env.KEYCLOAK_AUDIENCE, ...(jwksUrl && { jwksUrl }) };
}

function assertPlainHttpUrl(name: string, value: string): void {
  let url: URL;
  try { url = new URL(value); } catch { throw new ConfigError(`${name} must be a URL`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new ConfigError(`Invalid ${name}`);
}

/**
 * GATEWAY_CORS_ORIGINS: danh sách origin cách nhau bằng dấu phẩy, ví dụ `http://localhost:3000`.
 * Chỉ nhận origin chính xác (scheme://host[:port], không path); cấm `*` vì gateway dùng Authorization.
 */
function loadCorsOrigins(env: NodeJS.ProcessEnv): string[] {
  const raw = env.GATEWAY_CORS_ORIGINS?.trim();
  if (!raw) return [];
  return raw.split(',').map((item) => {
    const value = item.trim();
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new ConfigError(`GATEWAY_CORS_ORIGINS contains an invalid origin: "${value}".`);
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value) {
      throw new ConfigError(
        `GATEWAY_CORS_ORIGINS entries must be exact origins like "http://localhost:3000" (got "${value}").`,
      );
    }
    return url.origin;
  });
}
