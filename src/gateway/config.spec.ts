import path from 'node:path';
import { loadConfig, listProjects } from './config';
import { ConfigError } from './errors';

const APP_ROOT = path.resolve(__dirname, '../..');
const FIXTURES = path.join(APP_ROOT, 'test/fixtures/specs');
const REGISTRY_URL = 'http://localhost:8500';

/** env tối thiểu trỏ vào thư mục fixture. */
function env(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return { GATEWAY_SPECS_DIR: FIXTURES, GATEWAY_REGISTRY_URL: REGISTRY_URL, ...overrides };
}

describe('loadConfig', () => {
  it('parses and validates GATEWAY_CB_FAILURE_THRESHOLD (1..100) and GATEWAY_CB_OPEN_MS (1000..600000)', () => {
    expect(
      loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_CB_FAILURE_THRESHOLD: '1', GATEWAY_CB_OPEN_MS: '1000' })).circuitBreaker,
    ).toEqual({ failureThreshold: 1, openMs: 1_000 });
    expect(
      loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_CB_FAILURE_THRESHOLD: '100', GATEWAY_CB_OPEN_MS: '600000' })).circuitBreaker,
    ).toEqual({ failureThreshold: 100, openMs: 600_000 });

    for (const value of ['0', '-1', '1.5', 'wrong', '101']) {
      expect(() => loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_CB_FAILURE_THRESHOLD: value }))).toThrow('GATEWAY_CB_FAILURE_THRESHOLD');
    }
    for (const value of ['0', '-1', '1.5', 'wrong', '999', '600001']) {
      expect(() => loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_CB_OPEN_MS: value }))).toThrow('GATEWAY_CB_OPEN_MS');
    }
  });

  it('defaults authorization TTL to 300 seconds and validates AUTHZ_CACHE_TTL_SECONDS', () => {
    expect(loadConfig(env({ GATEWAY_PROJECT: 'demo' })).authz.cacheTtlMs).toBe(300_000);
    expect(loadConfig(env({ GATEWAY_PROJECT: 'demo', AUTHZ_CACHE_TTL_SECONDS: '17' })).authz.cacheTtlMs).toBe(17_000);
    for (const value of ['0', '-1', '1.5', 'wrong', '301', '3600']) {
      expect(() => loadConfig(env({ GATEWAY_PROJECT: 'demo', AUTHZ_CACHE_TTL_SECONDS: value }))).toThrow('AUTHZ_CACHE_TTL_SECONDS');
    }
  });

  it('defaults Redis command deadlines to 100 ms and validates AUTHZ_CACHE_REDIS_TIMEOUT_MS', () => {
    expect(loadConfig(env({ GATEWAY_PROJECT: 'demo' })).authz.redisTimeoutMs).toBe(100);
    expect(loadConfig(env({ GATEWAY_PROJECT: 'demo', AUTHZ_CACHE_REDIS_TIMEOUT_MS: '25' })).authz.redisTimeoutMs).toBe(25);
    for (const value of ['0', '-1', '1.5', 'wrong']) {
      expect(() => loadConfig(env({ GATEWAY_PROJECT: 'demo', AUTHZ_CACHE_REDIS_TIMEOUT_MS: value }))).toThrow('AUTHZ_CACHE_REDIS_TIMEOUT_MS');
    }
  });
  it('resolves the spec path of the selected project', () => {
    const config = loadConfig(env({ GATEWAY_PROJECT: 'demo' }));

    expect(config.project).toBe('demo');
    expect(config.specsDir).toBe(FIXTURES);
    expect(config.specPath).toBe(path.join(FIXTURES, 'demo', 'openapi.yml'));
  });

  it('defaults GATEWAY_SPECS_DIR to ./specs and resolves files relative to cwd', () => {
    const config = loadConfig(
      { GATEWAY_PROJECT: 'example', GATEWAY_REGISTRY_URL: REGISTRY_URL },
      APP_ROOT,
    );
    expect(config.specPath).toBe(path.join(APP_ROOT, 'specs', 'example', 'openapi.yml'));
  });

  it('applies defaults for timeout, body limit and port', () => {
    expect(loadConfig(env({ GATEWAY_PROJECT: 'demo' }))).toMatchObject({
      circuitBreaker: { failureThreshold: 5, openMs: 30_000 },
      rpcTimeoutMs: 10_000,
      bodyLimit: 1024 * 1024,
      failoverMaxAttempts: 3,
      port: 3000,
    });
  });

  it('disables CORS by default and parses GATEWAY_CORS_ORIGINS as exact origins', () => {
    expect(loadConfig(env({ GATEWAY_PROJECT: 'demo' })).corsOrigins).toEqual([]);
    expect(
      loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_CORS_ORIGINS: 'http://localhost:3001, https://app.example.com' }))
        .corsOrigins,
    ).toEqual(['http://localhost:3001', 'https://app.example.com']);
  });

  it.each(['*', 'localhost:3001', 'http://localhost:3001/app', 'http://localhost:3001/', 'ftp://host', 'not a url'])(
    'rejects GATEWAY_CORS_ORIGINS entry %p',
    (value) => {
      expect(() => loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_CORS_ORIGINS: value }))).toThrow(/GATEWAY_CORS_ORIGINS/);
    },
  );

  it('reads GATEWAY_FAILOVER_MAX_ATTEMPTS (1 disables failover, max 10)', () => {
    expect(loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_FAILOVER_MAX_ATTEMPTS: '1' })).failoverMaxAttempts).toBe(1);
    expect(() => loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_FAILOVER_MAX_ATTEMPTS: '0' }))).toThrow(
      /GATEWAY_FAILOVER_MAX_ATTEMPTS must be an integer between 1 and 10/,
    );
    expect(() => loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_FAILOVER_MAX_ATTEMPTS: '11' }))).toThrow(
      /GATEWAY_FAILOVER_MAX_ATTEMPTS/,
    );
  });

  it('reads numeric settings from env', () => {
    const config = loadConfig(
      env({ GATEWAY_PROJECT: 'demo', GATEWAY_RPC_TIMEOUT_MS: '2500', GATEWAY_BODY_LIMIT: '2048', PORT: '8080' }),
    );
    expect(config).toMatchObject({ rpcTimeoutMs: 2500, bodyLimit: 2048, port: 8080 });
  });

  it.each([
    ['GATEWAY_RPC_TIMEOUT_MS', 'abc'],
    ['GATEWAY_RPC_TIMEOUT_MS', '0'],
    ['GATEWAY_BODY_LIMIT', '-1'],
    ['GATEWAY_BODY_LIMIT', '1.5'],
    ['PORT', '70000'],
  ])('rejects invalid %s=%p', (name, value) => {
    expect(() => loadConfig(env({ GATEWAY_PROJECT: 'demo', [name]: value }))).toThrow(
      new RegExp(`${name} must be an integer`),
    );
  });

  describe('registry', () => {
    it('requires GATEWAY_REGISTRY_URL', () => {
      expect(() => loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_REGISTRY_URL: undefined }))).toThrow(
        /GATEWAY_REGISTRY_URL is required/,
      );
      expect(() => loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_REGISTRY_URL: '  ' }))).toThrow(
        /GATEWAY_REGISTRY_URL is required/,
      );
    });

    it('strips the trailing slash and defaults the poll interval to 3s', () => {
      const config = loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_REGISTRY_URL: 'http://localhost:8500/' }));
      expect(config.discovery).toEqual({ url: 'http://localhost:8500', pollIntervalMs: 3_000 });
    });

    it('reads GATEWAY_REGISTRY_POLL_MS (max 60s)', () => {
      const base = { GATEWAY_PROJECT: 'demo', GATEWAY_REGISTRY_URL: 'http://registry:8500' };
      expect(loadConfig(env({ ...base, GATEWAY_REGISTRY_POLL_MS: '1000' })).discovery).toMatchObject({
        pollIntervalMs: 1_000,
      });
      expect(() => loadConfig(env({ ...base, GATEWAY_REGISTRY_POLL_MS: '60001' }))).toThrow(
        /GATEWAY_REGISTRY_POLL_MS must be an integer/,
      );
    });

    it.each([
      ['not a url', /not a valid URL/],
      ['ftp://registry:8500', /must use http or https/],
      ['http://registry:8500?x=1', /must not contain a query/],
    ])('rejects GATEWAY_REGISTRY_URL=%p', (url, message) => {
      expect(() => loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_REGISTRY_URL: url }))).toThrow(message);
    });
  });

  it('requires GATEWAY_PROJECT and lists the available projects', () => {
    expect(() => loadConfig(env({}))).toThrow(ConfigError);
    expect(() => loadConfig(env({ GATEWAY_PROJECT: '  ' }))).toThrow(
      /GATEWAY_PROJECT is required.*Available projects.*broken, demo, not-openapi/,
    );
  });

  it('fails for an unknown project and lists the available ones', () => {
    expect(() => loadConfig(env({ GATEWAY_PROJECT: 'shop' }))).toThrow(
      /Spec file not found for project "shop".*Available projects.*demo/,
    );
  });

  it.each(['../demo', '../../etc', 'demo/../demo', 'Demo', 'a.b', '/etc'])(
    'blocks invalid / traversal project name %p',
    (project) => {
      expect(() => loadConfig(env({ GATEWAY_PROJECT: project }))).toThrow(/is invalid/);
    },
  );

  it.each(['../broken/openapi.yml', 'sub/openapi.yml', '..'])(
    'blocks a GATEWAY_SPEC_FILE that is a path: %p',
    (specFile) => {
      expect(() =>
        loadConfig(env({ GATEWAY_PROJECT: 'demo', GATEWAY_SPEC_FILE: specFile })),
      ).toThrow(/must be a plain file name/);
    },
  );

  describe('Keycloak auth', () => {
    const KEYCLOAK = { GATEWAY_PROJECT: 'demo', KEYCLOAK_ISSUER: 'http://localhost:8081/realms/pm/', KEYCLOAK_AUDIENCE: 'w-identity' };

    it.each([undefined, '', '  '])('leaves jwksUrl unset (derived from the issuer) when KEYCLOAK_JWKS_URL is %p', (value) => {
      expect(loadConfig(env({ ...KEYCLOAK, KEYCLOAK_JWKS_URL: value })).auth).toStrictEqual({
        issuer: 'http://localhost:8081/realms/pm',
        audience: 'w-identity',
      });
    });

    it('takes KEYCLOAK_JWKS_URL without changing the issuer', () => {
      const jwksUrl = 'http://keycloak:8080/realms/pm/protocol/openid-connect/certs';
      expect(loadConfig(env({ ...KEYCLOAK, KEYCLOAK_JWKS_URL: ` ${jwksUrl} ` })).auth).toStrictEqual({
        issuer: 'http://localhost:8081/realms/pm',
        audience: 'w-identity',
        jwksUrl,
      });
    });

    it.each(['not a url', 'ftp://keycloak/certs', 'http://user:pw@keycloak/certs', 'http://keycloak/certs?a=1', 'http://keycloak/certs#x'])(
      'rejects KEYCLOAK_JWKS_URL %p',
      (value) => {
        expect(() => loadConfig(env({ ...KEYCLOAK, KEYCLOAK_JWKS_URL: value }))).toThrow(/KEYCLOAK_JWKS_URL/);
      },
    );
  });

  it('reports when the specs directory does not exist', () => {
    expect(() =>
      loadConfig({ GATEWAY_PROJECT: 'demo', GATEWAY_SPECS_DIR: '/nope/specs' }),
    ).toThrow(/No projects found in \/nope\/specs/);
  });
});

describe('listProjects', () => {
  it('lists project directories, sorted', () => {
    expect(listProjects(FIXTURES)).toEqual(['broken', 'demo', 'not-openapi']);
  });

  it('returns an empty list for a missing directory', () => {
    expect(listProjects('/nope')).toEqual([]);
  });
});
