import path from 'node:path';
import type { OpenAPI } from 'openapi-types';
import { SpecValidationError } from './errors';
import { extractRoutes, loadSpec, pickSuccessStatus } from './spec-loader';

const FIXTURES = path.resolve(__dirname, '../../test/fixtures/specs');
const fixture = (project: string) =>
  path.join(FIXTURES, project, 'openapi.yml');

/** Chạy fn, bắt buộc nó ném SpecValidationError, trả về lỗi để kiểm tra chi tiết. */
async function expectSpecError(
  fn: () => unknown,
): Promise<SpecValidationError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SpecValidationError);
    return error as SpecValidationError;
  }
  throw new Error('expected SpecValidationError to be thrown');
}

function doc(paths: Record<string, unknown>): OpenAPI.Document {
  return {
    openapi: '3.0.3',
    info: { title: 't', version: '1' },
    paths,
  } as OpenAPI.Document;
}

const ok = {
  responses: { '200': { description: 'OK' } },
  'x-required-permissions': [],
};

describe('loadSpec', () => {
  it('accepts the identity contract with a nullable profile before its first update', async () => {
    const spec = await loadSpec(
      path.resolve(__dirname, '../../specs/identity/openapi.yml'),
    );
    expect(spec.routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operationId: 'identity.me.get',
          successStatus: 200,
        }),
        expect.objectContaining({
          operationId: 'identity.me.updateProfile',
          successStatus: 200,
        }),
      ]),
    );
  });
  it('compiles a valid spec into routes', async () => {
    const spec = await loadSpec(fixture('demo'));

    expect(spec.title).toBe('Demo');
    expect(spec.routes).toHaveLength(7);
    expect(spec.routes).toContainEqual({
      method: 'get',
      path: '/users/{id}',
      operationId: 'user.getById',
      successStatus: 200,
      requiresAuth: false,
    });
    expect(spec.routes).toContainEqual(
      expect.objectContaining({
        path: '/users/{userId}/orders',
        operationId: 'listOrdersOfUser',
      }),
    );
  });

  it('takes the success status from the spec responses', async () => {
    const { routes } = await loadSpec(fixture('demo'));
    const status = (id: string) =>
      routes.find((r) => r.operationId === id)?.successStatus;

    expect(status('user.create')).toBe(201); // khai báo '400' và '201' → lấy 201
    expect(status('user.remove')).toBe(204);
    expect(status('listOrdersOfUser')).toBe(200); // chỉ có 'default' → mặc định 200
  });

  it('reports ALL gateway rule violations at once', async () => {
    const error = await expectSpecError(() => loadSpec(fixture('broken')));

    expect(error.issues).toHaveLength(4);
    expect(error.issues[0]).toMatch(/GET \/a: missing operationId/);
    expect(error.issues[1]).toMatch(/GET \/b: operationId must not be empty/);
    expect(error.issues[2]).toMatch(/GET \/c: missing x-required-permissions/);
    expect(error.issues[3]).toMatch(
      /POST \/c: duplicate operationId "shared.op"/,
    );
    expect(error.message).toContain('4 issue(s)');
  });

  it('rejects a document that is not valid OpenAPI', async () => {
    const error = await expectSpecError(() => loadSpec(fixture('not-openapi')));
    expect(error.issues).toHaveLength(1);
  });

  it('rejects a missing file', async () => {
    await expectSpecError(() => loadSpec(fixture('does-not-exist')));
  });
});

describe('extractRoutes', () => {
  it.each([
    'getInvoice',
    'billing.getInvoice',
    'GET_INVOICE',
    'invoice:get',
    'hoá-đơn',
  ])('accepts any non-empty operationId %p as-is', (operationId) => {
    const [r] = extractRoutes(doc({ '/x': { get: { operationId, ...ok } } }));
    expect(r.operationId).toBe(operationId);
  });

  it.each(['', '   '])(
    'rejects an empty operationId %p',
    async (operationId) => {
      const error = await expectSpecError(() =>
        extractRoutes(doc({ '/x': { get: { operationId, ...ok } } })),
      );
      expect(error.issues[0]).toMatch(/must not be empty/);
    },
  );

  it.each([' getUser', 'getUser '])(
    'rejects leading/trailing whitespace in %p (would never match @MessagePattern)',
    async (operationId) => {
      const error = await expectSpecError(() =>
        extractRoutes(doc({ '/x': { get: { operationId, ...ok } } })),
      );
      expect(error.issues[0]).toMatch(/leading\/trailing whitespace/);
    },
  );

  it('rejects routes that only differ by param name', async () => {
    const error = await expectSpecError(() =>
      extractRoutes(
        doc({
          '/items/{id}': { get: { operationId: 'item.get', ...ok } },
          '/items/{itemId}': { get: { operationId: 'item.getAgain', ...ok } },
        }),
      ),
    );
    expect(error.issues[0]).toMatch(/ambiguous with GET \/items\/\{id\}/);
  });

  it('allows the same shape with different methods', () => {
    const routes = extractRoutes(
      doc({
        '/items/{id}': { get: { operationId: 'item.get', ...ok } },
        '/items/{itemId}': { delete: { operationId: 'item.remove', ...ok } },
      }),
    );
    expect(routes).toHaveLength(2);
  });

  it('rejects Swagger 2.0 documents', async () => {
    const error = await expectSpecError(() =>
      extractRoutes({
        swagger: '2.0',
        info: { title: 't', version: '1' },
        paths: {},
      } as OpenAPI.Document),
    );
    expect(error.issues[0]).toMatch(/Only OpenAPI 3.x/);
  });
});

describe('x-required-permissions', () => {
  const op = (extra: Record<string, unknown>) =>
    extractRoutes(
      doc({
        '/x': {
          get: { operationId: 'x.get', responses: ok.responses, ...extra },
        },
      }),
    );

  it('reads the permissions of a protected route', () => {
    expect(
      op({ 'x-required-permissions': ['users:read', 'roles:write'] })[0]
        .permissions,
    ).toEqual(['users:read', 'roles:write']);
  });

  it('accepts [] as "any authenticated user"', () => {
    expect(op({ 'x-required-permissions': [] })[0].permissions).toEqual([]);
  });

  it('denies by default: a protected route without the extension is rejected', async () => {
    const error = await expectSpecError(() => op({}));
    expect(error.issues[0]).toMatch(/missing x-required-permissions/);
  });

  it('rejects the extension on a public route', async () => {
    const error = await expectSpecError(() =>
      op({ security: [], 'x-required-permissions': ['users:read'] }),
    );
    expect(error.issues[0]).toMatch(/public route/);
    expect(op({ security: [] })[0].permissions).toBeUndefined();
  });

  it.each([
    ['not an array', 'users:read'],
    ['a non-string item', ['users:read', 1]],
    ['a malformed key', ['users']],
    ['an uppercase key', ['Users:Read']],
  ])('rejects %s', async (_name, value) => {
    const error = await expectSpecError(() =>
      op({ 'x-required-permissions': value }),
    );
    expect(error.issues[0]).toMatch(/array of "resource:action" keys/);
  });

  it('rejects duplicate keys', async () => {
    const error = await expectSpecError(() =>
      op({ 'x-required-permissions': ['users:read', 'users:read'] }),
    );
    expect(error.issues[0]).toMatch(/duplicate/);
  });
});

describe('pickSuccessStatus', () => {
  it.each([
    [{ '200': {}, '201': {} }, 200],
    [{ '404': {}, '202': {} }, 202],
    [{ '2XX': {} }, 200],
    [{ default: {} }, 200],
    [undefined, 200],
  ])('%j → %i', (responses, expected) => {
    expect(pickSuccessStatus(responses as never)).toBe(expected);
  });
});

describe('identity contract', () => {
  it('loads all protected routes and keeps the internal lookup off HTTP', async () => {
    const { routes } = await loadSpec(
      path.join(process.cwd(), 'specs/identity/openapi.yml'),
    );
    const perms = (id: string) =>
      routes.find((route) => route.operationId === id)?.permissions;
    expect(perms('authorization.me.access')).toEqual([]);
    expect(perms('authorization.users.assignRole')).toEqual(['roles:assign']);
    expect(perms('authorization.users.getAccess')).toEqual(['roles:read']);
    expect(perms('authorization.roles.create')).toEqual(['roles:write']);
    expect(perms('authorization.roles.listUsers')).toEqual(['roles:read']);
    expect(perms('authorization.permissions.list')).toEqual([
      'permissions:read',
    ]);
    expect(perms('identity.users.list')).toEqual(['users:read']);
    expect(
      routes.some(
        (route) => route.operationId === 'authorization.access.resolve',
      ),
    ).toBe(false);
  });

  it('no longer routes RBAC operations to identity', async () => {
    const { routes } = await loadSpec(
      path.join(process.cwd(), 'specs/identity/openapi.yml'),
    );
    const legacy = routes.filter(
      (r) =>
        /^identity\.(roles|permissions)\./.test(r.operationId) ||
        [
          'identity.me.permissions',
          'identity.users.getRole',
          'identity.users.assignRole',
          'identity.users.getPermissions',
        ].includes(r.operationId),
    );
    expect(legacy).toEqual([]);
  });

  it('declares the agreed success statuses', async () => {
    const { routes } = await loadSpec(path.join(process.cwd(), 'specs/identity/openapi.yml'));
    const status = (id: string) => routes.find((r) => r.operationId === id)?.successStatus;
    expect(status('authorization.roles.delete')).toBe(204);
    expect(status('authorization.roles.create')).toBe(201);
    expect(status('authorization.users.assignRole')).toBe(200);
    expect(status('authorization.roles.listUsers')).toBe(200);
  });

  it('maps every authorization route to the contract (method, path)', async () => {
    const { routes } = await loadSpec(
      path.join(process.cwd(), 'specs/identity/openapi.yml'),
    );
    const actual = routes
      .filter((r) => r.operationId.startsWith('authorization.'))
      .map(
        (r) => `${r.operationId} ${String(r.method).toUpperCase()} ${r.path}`,
      )
      .sort();
    expect(actual).toMatchInlineSnapshot(`
     [
       "authorization.me.access GET /me/access",
       "authorization.permissions.get GET /permissions/{key}",
       "authorization.permissions.list GET /permissions",
       "authorization.roles.addPermissions POST /roles/{key}/permissions",
       "authorization.roles.create POST /roles",
       "authorization.roles.delete DELETE /roles/{key}",
       "authorization.roles.get GET /roles/{key}",
       "authorization.roles.list GET /roles",
       "authorization.roles.listUsers GET /roles/{key}/users",
       "authorization.roles.removePermissions POST /roles/{key}/permissions/remove",
       "authorization.roles.update PATCH /roles/{key}",
       "authorization.users.assignRole PUT /users/{id}/role",
       "authorization.users.getAccess GET /users/{id}/access",
       "authorization.users.getRole GET /users/{id}/role",
     ]
    `);
  });
});
