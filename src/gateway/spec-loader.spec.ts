import { readFileSync } from 'node:fs';
import path from 'node:path';
import SwaggerParser from '@apidevtools/swagger-parser';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { OpenAPI, OpenAPIV3 } from 'openapi-types';
import { SpecValidationError } from './errors';
import { extractRoutes, loadSpec, pickSuccessStatus } from './spec-loader';

const FIXTURES = path.resolve(__dirname, '../../test/fixtures/specs');
const fixture = (project: string) =>
  path.join(FIXTURES, project, 'openapi.yml');

it('registers password reset and documents both temporary password responses', async () => {
  const file = path.resolve(__dirname, '../../specs/identity/openapi.yml');
  const spec = await loadSpec(file);
  expect(spec.routes).toContainEqual(expect.objectContaining({
    method: 'post', path: '/users/{id}/password-reset',
    operationId: 'identity.users.resetPassword', permissions: ['users:reset-password'], successStatus: 200,
  }));
  expect(spec.routes.some((route) => route.path === '/users/{id}/password-reset-email')).toBe(false);
  const api = await SwaggerParser.dereference(file) as OpenAPIV3.Document;
  for (const [route, status] of [['/users', '201'], ['/users/{id}/password-reset', '200']]) {
    const response = api.paths[route]!.post!.responses[status] as OpenAPIV3.ResponseObject;
    const schema = response.content!['application/json'].schema as OpenAPIV3.SchemaObject;
    expect(schema.properties?.temporaryPassword).toEqual({ type: 'string' });
    expect(schema.required).toContain('temporaryPassword');
  }
  const resetResponse = api.paths['/users/{id}/password-reset']!.post!.responses['200'] as OpenAPIV3.ResponseObject;
  const resetSchema = resetResponse.content!['application/json'].schema as OpenAPIV3.SchemaObject;
  expect(resetSchema.properties?.sessionsRevoked).toEqual({ type: 'boolean' });
  expect(resetSchema.required).toContain('sessionsRevoked');
});

it('registers all DLQ routes with admin-only permission in both specs', async () => {
  const expected = [
    'dlq.summary', 'dlq.messages.list', 'dlq.messages.get',
    'dlq.messages.redrive', 'dlq.messages.discard', 'dlq.jobs.redrive', 'dlq.jobs.get',
  ];
  for (const project of ['dlq', 'identity']) {
    const spec = await loadSpec(path.resolve(__dirname, `../../specs/${project}/openapi.yml`));
    const routes = spec.routes.filter((route) => expected.includes(route.operationId));
    expect(routes.map((route) => route.operationId).sort()).toEqual([...expected].sort());
    for (const route of routes) {
      expect(route.permissions).toEqual(['dlq:manage']);
      expect(route.requiresAuth).not.toBe(false);
    }
  }
});

it('describes automatic redrive state in the DLQ API', async () => {
  const api = await SwaggerParser.dereference(path.resolve(__dirname, '../../specs/dlq/openapi.yml')) as OpenAPIV3.Document;
  const schemas = api.components!.schemas as Record<string, OpenAPIV3.SchemaObject>;
  expect(schemas.Summary.properties?.exhausted).toEqual({ type: 'integer', minimum: 0 });
  expect(schemas.Message.properties?.autoRedriveCount).toEqual({ type: 'integer', minimum: 0 });
  expect(schemas.Message.properties?.nextAutoRedriveAt).toEqual({ type: 'string', format: 'date-time', nullable: true });
  expect((schemas.Message.properties!.status as OpenAPIV3.SchemaObject).enum).toContain('exhausted');
  const parameters = api.paths['/admin/dlq/messages']!.get!.parameters as OpenAPIV3.ParameterObject[];
  expect((parameters.find((parameter) => parameter.name === 'status')!.schema as OpenAPIV3.SchemaObject).enum).toContain('exhausted');
});

describe('resource list response schemas', () => {
  const adapter = new FastifyAdapter({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const app = adapter.getInstance();
  const date = '2026-12-08T09:00:00.000Z';
  const pageInfo = { limit: 20, hasNext: false, hasPrev: false, nextCursor: null, prevCursor: null };
  const project = {
    id: 'a15e5941-f560-471f-95f5-e52b446767f0', name: 'Resource management',
    key: 'RM', status: 'active', managerId: 'manager-1', managerName: 'Manager',
    memberCount: 2, taskCounts: { todo: 1, in_progress: 2, in_review: 1, done: 3 },
    lastActivityAt: date, createdAt: date, myRole: 'manager',
    budgetMinutes: 480, consumedMinutes: 60, reservedMinutes: 30,
    type: null,
  };
  const task = {
    id: 'b8046843-8897-4b96-a71d-a71308d603bf', projectId: project.id,
    projectKey: 'RM', projectName: 'Resource management', key: 'RM-1', number: 1,
    version: 3, canChangeStatus: false,
    title: 'Review task', status: 'in_review', priority: 'medium', dueDate: null,
    assigneeId: 'user-1', assigneeName: 'User',
    approval: { pending: true, approverIds: ['manager-1'] }, updatedAt: date, createdAt: date,
    type: {
      id: 'c8046843-8897-4b96-a71d-a71308d603bf', code: 'BUG', name: 'Bug',
      color: 'err', icon: 'alert', active: false,
    },
  };

  beforeAll(async () => {
    const spec = await SwaggerParser.dereference(
      path.resolve(__dirname, '../../specs/identity/openapi.yml'),
    ) as OpenAPIV3.Document;
    for (const name of ['ProjectPage', 'TaskPage']) {
      app.post(`/${name}`, { schema: { body: spec.components!.schemas![name] } },
        async (request) => request.body);
    }
    await app.ready();
  });

  afterAll(async () => adapter.close());

  it.each([
    ['ProjectPage', project], ['TaskPage', task],
    ['ProjectPage', { ...project, managerName: null, myRole: null }],
    ['TaskPage', { ...task, assigneeId: null, assigneeName: null, approval: null }],
  ])('accepts a realistic %s item', async (name, item) => {
    const payload = { items: [item], pageInfo };
    const response = await app.inject({ method: 'POST', url: `/${name}`, payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(payload);
  });

  it.each([['ProjectPage', project], ['TaskPage', task]])(
    'rejects an unknown %s item field', async (name, item) => {
      const response = await app.inject({
        method: 'POST', url: `/${name}`,
        payload: { items: [{ ...item, unknown: true }], pageInfo },
      });
      expect(response.statusCode).toBe(400);
    },
  );
});

describe('resource review response schemas', () => {
  const adapter = new FastifyAdapter({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const app = adapter.getInstance();
  const reviewedBy = '9ec622d1-e55d-49fb-b238-83b458364547';
  const reviewedAt = '2026-12-08T09:00:00.000Z';
  const task = {
    id: 'b8046843-8897-4b96-a71d-a71308d603bf',
    projectId: 'a15e5941-f560-471f-95f5-e52b446767f0',
    projectKey: 'RM',
    number: 1,
    key: 'RM-1',
    title: 'Review task',
    status: 'in_review',
    priority: 'medium',
    assigneeId: reviewedBy,
    reporterId: reviewedBy,
    labels: [],
    createdAt: reviewedAt,
    updatedAt: reviewedAt,
    version: 1,
    type: null,
  };
  beforeAll(async () => {
    const spec = await SwaggerParser.dereference(
      path.resolve(__dirname, '../../specs/identity/openapi.yml'),
    ) as OpenAPIV3.Document;
    for (const name of ['Task']) {
      app.post(`/${name}`, {
        schema: { body: spec.components!.schemas![name] },
      }, async (request) => request.body);
    }
    await app.ready();
  });

  afterAll(async () => adapter.close());

  it.each(['in_review', 'in_progress'])('accepts a task without review fields in %s', async (status) => {
    const payload = { ...task, status };
    const response = await app.inject({ method: 'POST', url: '/Task', payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(payload);
  });

  it.each([
    ['Task', { ...task, status: 'done' }],
    ['Task', { ...task, status: 'in_progress' }],
  ])('accepts %s review metadata and a 1000-character note', async (name, resource) => {
    const payload = { ...resource, reviewedBy, reviewedAt, reviewNote: 'x'.repeat(1000) };
    const response = await app.inject({ method: 'POST', url: `/${name}`, payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(payload);
  });

  it.each([['Task', task]])('rejects a %s review note over 1000 characters', async (name, resource) => {
    const response = await app.inject({
      method: 'POST', url: `/${name}`,
      payload: { ...resource, reviewNote: 'x'.repeat(1001) },
    });
    expect(response.statusCode).toBe(400);
  });

  it.each([
    { reviewedBy: 'not-a-uuid' },
    { reviewedAt: 'not-a-date-time' },
  ])('rejects invalid task review metadata %j', async (review) => {
    const response = await app.inject({
      method: 'POST', url: '/Task', payload: { ...task, ...review },
    });
    expect(response.statusCode).toBe(400);
  });
});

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
  it('documents self-service names on PATCH /me', () => {
    const { components } = JSON.parse(
      readFileSync(
        path.resolve(__dirname, '../../specs/identity/openapi.yml'),
        'utf8',
      ),
    );
    for (const name of ['firstName', 'lastName']) {
      const field = components.schemas.ProfilePatch.properties[name];
      expect(field).toMatchObject({ minLength: 1, maxLength: 100 });
      expect(new RegExp(field.pattern, 'u').test('Nguyễn Văn')).toBe(true);
      expect(new RegExp(field.pattern, 'u').test('A\u0000')).toBe(false);
    }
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

describe('x-forward-permissions', () => {
  const op = (extra: Record<string, unknown>) =>
    extractRoutes(
      doc({
        '/x': {
          get: { operationId: 'x.get', responses: ok.responses, ...extra },
        },
      }),
    );

  it('defaults to falsy when omitted or explicitly false', () => {
    expect(op({ 'x-required-permissions': [] })[0].forwardPermissions).toBeUndefined();
    expect(
      op({ 'x-required-permissions': [], 'x-forward-permissions': false })[0]
        .forwardPermissions,
    ).toBeUndefined();
  });

  it('parses x-forward-permissions: true on an authenticated route', () => {
    expect(
      op({ 'x-required-permissions': [], 'x-forward-permissions': true })[0]
        .forwardPermissions,
    ).toBe(true);
  });

  it.each([
    ['string', 'true'],
    ['number', 1],
    ['null', null],
    ['array', []],
    ['object', {}],
  ])('rejects non-boolean value (%s)', async (_label, value) => {
    const error = await expectSpecError(() =>
      op({ 'x-required-permissions': [], 'x-forward-permissions': value }),
    );
    expect(error.issues[0]).toMatch(/x-forward-permissions must be a boolean/);
  });

  it('rejects enabling x-forward-permissions on a public route', async () => {
    const error = await expectSpecError(() =>
      op({ security: [], 'x-forward-permissions': true }),
    );
    expect(error.issues[0]).toMatch(/public route/);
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

  it('loads the identity directory route without forwarding permissions', async () => {
    const { routes } = await loadSpec(
      path.join(process.cwd(), 'specs/identity/openapi.yml'),
    );
    const route = routes.find((r) => r.operationId === 'identity.directory.list');
    expect(route).toEqual({
      method: 'get',
      path: '/directory/users',
      operationId: 'identity.directory.list',
      successStatus: 200,
      requiresAuth: true,
      permissions: [],
    });
  });

  it.each(['approve', 'reject', 'reopen'])('does not expose the retired timesheet %s route', async (action) => {
    const { routes } = await loadSpec(
      path.join(process.cwd(), 'specs/identity/openapi.yml'),
    );
    expect(routes.some((route) => route.path === `/timesheets/{timesheetId}/${action}`)).toBe(false);
    expect(routes.some((route) => route.operationId === `resource.timesheets.${action}`)).toBe(false);
  });

  it('does not expose retired per-user timesheet routes or internal reserveBudget RPC', async () => {
    const { routes } = await loadSpec(
      path.join(process.cwd(), 'specs/identity/openapi.yml'),
    );
    expect(routes.some((route) => route.path.startsWith('/me/timesheets'))).toBe(false);
    expect(routes.some((route) => route.path === '/timesheets')).toBe(false);
    expect(routes.some((route) => route.path === '/timesheets/{id}')).toBe(false);
    expect(
      routes.some((route) =>
        [
          'resource.timesheets.getMine',
          'resource.timesheets.list',
          'resource.timesheets.reserveBudget',
        ].includes(route.operationId),
      ),
    ).toBe(false);
  });

  it('maps every resource.* route to CONTRACT section 4 with x-forward-permissions: true', async () => {
    const { routes } = await loadSpec(
      path.join(process.cwd(), 'specs/identity/openapi.yml'),
    );

    const expected: Array<
      [string, string, string, string[], number]
    > = [
      // Projects
      ['resource.projects.list', 'get', '/projects', [], 200],
      ['resource.projects.create', 'post', '/projects', ['projects:create'], 201],
      ['resource.projects.get', 'get', '/projects/{projectId}', [], 200],
      ['resource.projects.update', 'patch', '/projects/{projectId}', [], 200],
      ['resource.projects.archive', 'post', '/projects/{projectId}/archive', ['projects:manage-all'], 200],
      ['resource.projects.restore', 'post', '/projects/{projectId}/restore', ['projects:manage-all'], 200],
      ['resource.projects.delete', 'delete', '/projects/{projectId}', ['projects:delete'], 204],
      ['resource.projects.setManager', 'put', '/projects/{projectId}/manager', ['projects:manage-all'], 200],
      ['resource.projects.submit', 'post', '/projects/{projectId}/submit', [], 200],
      ['resource.projects.submitReadiness', 'get', '/projects/{projectId}/submit-readiness', [], 200],
      ['resource.projects.review', 'get', '/projects/{projectId}/review', [], 200],
      ['resource.projects.review.entries.add', 'post', '/projects/{projectId}/review/entries', [], 201],
      ['resource.projects.review.entries.update', 'patch', '/projects/{projectId}/review/entries/{entryId}', [], 200],
      ['resource.projects.review.entries.delete', 'delete', '/projects/{projectId}/review/entries/{entryId}', [], 200],
      // Members
      ['resource.projects.members.list', 'get', '/projects/{projectId}/members', [], 200],
      ['resource.projects.members.add', 'post', '/projects/{projectId}/members', [], 201],
      ['resource.projects.members.remove', 'post', '/projects/{projectId}/members/{userId}/remove', [], 200],
      // Tasks
      ['resource.tasks.list', 'get', '/projects/{projectId}/tasks', [], 200],
      ['resource.tasks.listMine', 'get', '/me/tasks', [], 200],
      ['resource.tasks.create', 'post', '/projects/{projectId}/tasks', [], 201],
      ['resource.tasks.get', 'get', '/tasks/{taskId}', [], 200],
      ['resource.tasks.update', 'patch', '/tasks/{taskId}', [], 200],
      ['resource.tasks.changeStatus', 'post', '/tasks/{taskId}/status', [], 200],
      ['resource.tasks.assign', 'put', '/tasks/{taskId}/assignee', [], 200],
      ['resource.tasks.delete', 'delete', '/tasks/{taskId}', [], 204],
      // Task attachments
      ['resource.tasks.attachments.list', 'get', '/tasks/{taskId}/attachments', [], 200],
      ['resource.tasks.comments.list', 'get', '/tasks/{taskId}/comments', [], 200],
      ['resource.tasks.comments.add', 'post', '/tasks/{taskId}/comments', [], 201],
      ['resource.tasks.comments.edit', 'patch', '/tasks/{taskId}/comments/{commentId}', [], 200],
      ['resource.tasks.comments.delete', 'delete', '/tasks/{taskId}/comments/{commentId}', [], 200],
      ['resource.tasks.attachments.prepare', 'post', '/tasks/{taskId}/attachments', [], 201],
      ['resource.tasks.attachments.confirm', 'post', '/tasks/{taskId}/attachments/{fileId}/confirm', [], 200],
      ['resource.tasks.attachments.url', 'get', '/tasks/{taskId}/attachments/{fileId}/url', [], 200],
      ['resource.tasks.attachments.delete', 'delete', '/tasks/{taskId}/attachments/{fileId}', [], 204],
      // Time entries
      ['resource.timeEntries.listMine', 'get', '/me/time-entries', [], 200],
      ['resource.timeEntries.create', 'post', '/me/time-entries', [], 201],
      ['resource.timeEntries.update', 'patch', '/time-entries/{entryId}', [], 200],
      ['resource.timeEntries.delete', 'delete', '/time-entries/{entryId}', [], 204],
      ['resource.timeEntries.listByProject', 'get', '/projects/{projectId}/time-entries', [], 200],
      // Project timesheets
      ['resource.timesheets.submit', 'post', '/projects/{projectId}/timesheets/{weekStart}/submit', [], 200],
      ['resource.timesheets.listByProject', 'get', '/projects/{projectId}/timesheets', [], 200],
      ['resource.timesheets.getWeek', 'get', '/projects/{projectId}/timesheets/weeks/{weekStart}', [], 200],
      ['resource.timesheets.get', 'get', '/timesheets/{timesheetId}', [], 200],
      ['resource.timesheets.budgetImpact', 'get', '/timesheets/{timesheetId}/budget-impact', [], 200],
      ['resource.timesheets.entries.add', 'post', '/timesheets/{timesheetId}/entries', [], 201],
      ['resource.timesheets.entries.update', 'patch', '/timesheets/{timesheetId}/entries/{entryId}', [], 200],
      ['resource.timesheets.entries.delete', 'delete', '/timesheets/{timesheetId}/entries/{entryId}', [], 200],
      // Type catalogs
      ['resource.projectTypes.list', 'get', '/project-types', [], 200],
      ['resource.projectTypes.create', 'post', '/project-types', ['types:manage'], 201],
      ['resource.projectTypes.update', 'patch', '/project-types/{id}', ['types:manage'], 200],
      ['resource.projectTypes.activate', 'post', '/project-types/{id}/activate', ['types:manage'], 200],
      ['resource.projectTypes.deactivate', 'post', '/project-types/{id}/deactivate', ['types:manage'], 200],
      ['resource.taskTypes.list', 'get', '/task-types', [], 200],
      ['resource.taskTypes.create', 'post', '/task-types', ['types:manage'], 201],
      ['resource.taskTypes.update', 'patch', '/task-types/{id}', ['types:manage'], 200],
      ['resource.taskTypes.activate', 'post', '/task-types/{id}/activate', ['types:manage'], 200],
      ['resource.taskTypes.deactivate', 'post', '/task-types/{id}/deactivate', ['types:manage'], 200],
      ['resource.taskTypes.addField', 'post', '/task-types/{id}/fields', ['types:manage'], 201],
      ['resource.taskTypes.updateField', 'patch', '/task-types/{id}/fields/{key}', ['types:manage'], 200],
      ['resource.taskTypes.reorderFields', 'post', '/task-types/{id}/fields/reorder', ['types:manage'], 200],
      ['resource.taskTypes.getSchema', 'get', '/task-types/{id}/schemas/{version}', [], 200],
      ['resource.users.managedProjects', 'get', '/users/{userId}/managed-projects', ['workflows:manage'], 200],
    ];

    const resourceRoutes = routes.filter((r) =>
      r.operationId.startsWith('resource.'),
    );
    expect(resourceRoutes).toHaveLength(expected.length);

    for (const [operationId, method, routePath, permissions, successStatus] of expected) {
      expect(resourceRoutes).toContainEqual({
        method,
        path: routePath,
        operationId,
        successStatus,
        requiresAuth: true,
        permissions,
        forwardPermissions: true,
      });
    }

    // Các route không phải resource.* giữ nguyên không bật x-forward-permissions.
    const nonResourceFlagged = routes.filter(
      (r) => !r.operationId.startsWith('resource.') && !r.operationId.startsWith('workflow.') && !r.operationId.startsWith('approval.') && !r.operationId.startsWith('dashboard.') && !r.operationId.startsWith('export.') && r.operationId !== 'projects.activities.list' && r.operationId !== 'activity.list' && r.forwardPermissions,
    );
    expect(nonResourceFlagged).toEqual([]);
  });
});

it('forwards permissions to all workflow routes', async () => {
  const spec = await loadSpec(path.resolve(__dirname, '../../specs/identity/openapi.yml'));
  const routes = spec.routes.filter((route) => route.operationId.startsWith('workflow.'));
  expect(routes).toHaveLength(3);
  for (const [method, routePath, operationId] of [
    ['post', '/workflows/offboarding', 'workflow.offboarding.start'],
    ['get', '/workflows', 'workflow.list'],
    ['get', '/workflows/{id}', 'workflow.get'],
  ] as const) {
    expect(routes).toContainEqual(expect.objectContaining({ method, path: routePath, operationId, permissions: ['workflows:manage'], requiresAuth: true, forwardPermissions: true }));
  }
});

it('loads all eight approval routes and forwards permissions', async () => {
  const spec = await loadSpec(path.resolve(__dirname, '../../specs/identity/openapi.yml'));
  const routes = spec.routes.filter((r) => r.operationId.startsWith('approval.'));
  expect(routes).toHaveLength(8);
  for (const [method, routePath, operationId, permissions] of [
    ['get', '/approvals', 'approval.inbox.list', []],
    ['get', '/approvals/mine', 'approval.mine.list', []],
    ['get', '/approvals/all', 'approval.list', ['approvals:read-all']],
    ['get', '/approvals/{id}', 'approval.get', []],
    ['post', '/approvals/{id}/approve', 'approval.approve', []],
    ['post', '/approvals/{id}/reject', 'approval.reject', []],
    ['post', '/approvals/{id}/request-changes', 'approval.request_changes', []],
    ['post', '/approvals/{id}/withdraw', 'approval.withdraw', []],
  ] as const) {
    expect(routes).toContainEqual(expect.objectContaining({ method, path: routePath, operationId, permissions, requiresAuth: true, forwardPermissions: true }));
  }
});

describe('input field name validation (findSpecNameIssues)', () => {
  const jsonBody = (schema: Record<string, unknown>) => ({
    requestBody: {
      content: {
        'application/json': { schema },
      },
    },
  });

  it('accepts matching path template and path parameter declaration without false collision', () => {
    const routes = extractRoutes(
      doc({
        '/users/{id}': {
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          get: {
            operationId: 'user.get',
            parameters: [{ name: 'expand', in: 'query', schema: { type: 'string' } }],
            ...ok,
          },
        },
      }),
    );
    expect(routes).toHaveLength(1);
  });

  it('rejects path vs query name collision', async () => {
    const error = await expectSpecError(() =>
      extractRoutes(
        doc({
          '/users/{id}': {
            get: {
              operationId: 'user.get',
              parameters: [{ name: 'id', in: 'query', schema: { type: 'string' } }],
              ...ok,
            },
          },
        }),
      ),
    );
    expect(error.issues).toHaveLength(1);
    expect(error.issues[0]).toMatch(/GET \/users\/\{id\}.*"id".*collision/);
  });

  it('rejects path vs body and query vs body name collisions (including $ref and allOf/oneOf)', async () => {
    const spec = {
      openapi: '3.0.3',
      info: { title: 't', version: '1' },
      components: {
        schemas: {
          UpdateBody: {
            allOf: [
              { type: 'object', properties: { id: { type: 'string' } } },
              { oneOf: [{ type: 'object', properties: { filter: { type: 'string' } } }] },
            ],
          },
        },
      },
      paths: {
        '/users/{id}': {
          patch: {
            operationId: 'user.patch',
            parameters: [{ name: 'filter', in: 'query', schema: { type: 'string' } }],
            ...jsonBody({ $ref: '#/components/schemas/UpdateBody' }),
            ...ok,
          },
        },
      },
    } as unknown as OpenAPI.Document;

    const error = await expectSpecError(() => extractRoutes(spec));
    expect(error.issues).toHaveLength(2);
    expect(error.issues[0]).toMatch(/"filter".*collision/);
    expect(error.issues[1]).toMatch(/"id".*collision/);
  });

  it.each(['user', 'requestId', 'idempotencyKey'])(
    'rejects reserved gateway field %p in path, query, or body',
    async (reserved) => {
      const pathErr = await expectSpecError(() =>
        extractRoutes(doc({ [`/items/{${reserved}}`]: { get: { operationId: 'p.get', ...ok } } })),
      );
      expect(pathErr.issues[0]).toMatch(new RegExp(`"${reserved}".*reserved`));

      const queryErr = await expectSpecError(() =>
        extractRoutes(
          doc({
            '/items': {
              get: {
                operationId: 'q.get',
                parameters: [{ name: reserved, in: 'query', schema: { type: 'string' } }],
                ...ok,
              },
            },
          }),
        ),
      );
      expect(queryErr.issues[0]).toMatch(new RegExp(`"${reserved}".*reserved`));

      const bodyErr = await expectSpecError(() =>
        extractRoutes(
          doc({
            '/items': {
              post: {
                operationId: 'b.create',
                ...jsonBody({ type: 'object', properties: { [reserved]: { type: 'string' } } }),
                ...ok,
              },
            },
          }),
        ),
      );
      expect(bodyErr.issues[0]).toMatch(new RegExp(`"${reserved}".*reserved`));
    },
  );

  it.each(['__proto__', 'constructor', 'prototype'])(
    'rejects unsafe field %p in path, query, top-level body, and nested body',
    async (unsafe) => {
      const pathErr = await expectSpecError(() =>
        extractRoutes(doc({ [`/items/{${unsafe}}`]: { get: { operationId: 'p.get', ...ok } } })),
      );
      expect(pathErr.issues[0]).toMatch(new RegExp(`"${unsafe}".*unsafe`));

      const queryErr = await expectSpecError(() =>
        extractRoutes(
          doc({
            '/items': {
              get: {
                operationId: 'q.get',
                parameters: [{ name: unsafe, in: 'query', schema: { type: 'string' } }],
                ...ok,
              },
            },
          }),
        ),
      );
      expect(queryErr.issues[0]).toMatch(new RegExp(`"${unsafe}".*unsafe`));

      const topBodyProps = Object.create(null) as Record<string, unknown>;
      topBodyProps[unsafe] = { type: 'string' };
      const bodyErr = await expectSpecError(() =>
        extractRoutes(
          doc({
            '/items': {
              post: {
                operationId: 'b.create',
                ...jsonBody({ type: 'object', properties: topBodyProps }),
                ...ok,
              },
            },
          }),
        ),
      );
      expect(bodyErr.issues[0]).toMatch(new RegExp(`"${unsafe}".*unsafe`));

      const nestedProps = Object.create(null) as Record<string, unknown>;
      nestedProps[unsafe] = { type: 'string' };
      const nestedErr = await expectSpecError(() =>
        extractRoutes(
          doc({
            '/items': {
              post: {
                operationId: 'b.nested',
                ...jsonBody({
                  type: 'object',
                  properties: {
                    meta: { type: 'object', properties: nestedProps },
                  },
                }),
                ...ok,
              },
            },
          }),
        ),
      );
      expect(nestedErr.issues[0]).toMatch(new RegExp(`"meta\\.${unsafe}".*unsafe`));
    },
  );

  it('allows nested body properties named like reserved top-level gateway keys', () => {
    const routes = extractRoutes(
      doc({
        '/items': {
          post: {
            operationId: 'items.create',
            ...jsonBody({
              type: 'object',
              properties: {
                filter: {
                  type: 'object',
                  properties: { user: { type: 'string' }, requestId: { type: 'string' } },
                },
              },
            }),
            ...ok,
          },
        },
      }),
    );
    expect(routes).toHaveLength(1);
  });

  it('loads the bundled example spec cleanly', async () => {
    const spec = await loadSpec(path.resolve(__dirname, '../../specs/example/openapi.yml'));
    expect(spec.routes.length).toBeGreaterThan(0);
  });
});

it('loads global and project activity routes with their access policies', async () => {
  const spec = await loadSpec(
    path.resolve(__dirname, '../../specs/identity/openapi.yml'),
  );
  expect(spec.routes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: '/activities',
        operationId: 'activity.list',
        requiresAuth: true,
        permissions: [],
        forwardPermissions: true,
      }),
      expect.objectContaining({
        path: '/projects/{projectId}/activities',
        operationId: 'projects.activities.list',
        forwardPermissions: true,
      }),
    ]),
  );
});

it('loads all six notification routes as authenticated-only without forwarding permissions', async () => {
  const spec = await loadSpec(
    path.resolve(__dirname, '../../specs/identity/openapi.yml'),
  );
  const routes = spec.routes.filter((r) =>
    r.operationId.startsWith('notification.'),
  );
  expect(routes).toHaveLength(6);
  for (const [method, routePath, operationId, successStatus] of [
    ['get', '/notifications', 'notification.list', 200],
    ['get', '/notifications/unread-count', 'notification.unreadCount', 200],
    ['post', '/notifications/{id}/read', 'notification.markRead', 200],
    ['post', '/notifications/read-all', 'notification.markAllRead', 200],
    ['delete', '/notifications/{id}', 'notification.delete', 204],
    ['delete', '/notifications', 'notification.deleteAll', 204],
  ] as const) {
    expect(routes).toContainEqual({
      method,
      path: routePath,
      operationId,
      successStatus,
      requiresAuth: true,
      permissions: [],
    });
  }
});

describe('budget and timesheet request schemas', () => {
  const adapter = new FastifyAdapter({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const app = adapter.getInstance();
  const bodyOf = async (name: string) => {
    const spec = await SwaggerParser.dereference(
      path.resolve(__dirname, '../../specs/identity/openapi.yml'),
    ) as OpenAPIV3.Document;
    return spec.components!.schemas![name];
  };
  const project = {
    key: 'ABC', name: 'Alpha', managerId: 'u1',
    typeId: 'c8046843-8897-4b96-a71d-a71308d603bf',
  };
  const entry = { projectId: 'p1', taskId: 't1', workDate: '2026-12-07', durationMinutes: 30 };

  beforeAll(async () => {
    for (const name of ['CreateProject', 'CreateTimeEntry', 'UpdateTimeEntry', 'CreateReviewEntry']) {
      app.post(`/${name}`, { schema: { body: await bodyOf(name) } }, async (request) => request.body);
    }
    await app.ready();
  });
  afterAll(async () => adapter.close());

  const post = (name: string, payload: unknown) => app.inject({ method: 'POST', url: `/${name}`, payload: payload as object });

  it.each([[undefined, 200], [0.25, 200], [8, 200], [1.5, 200], [0, 400], [-1, 400], [0.1, 400], [1.3, 400]])(
    'CreateProject budgetHours=%s -> %s',
    async (budgetHours, status) => {
      expect((await post('CreateProject', { ...project, budgetHours })).statusCode).toBe(status);
    },
  );

  it('requires taskId on time entry create and review add, rejects projectId and empty body on update', async () => {
    const { taskId: _t, ...noTask } = entry;
    const { projectId: _p, ...reviewEntry } = entry;
    expect((await post('CreateTimeEntry', entry)).statusCode).toBe(200);
    expect((await post('CreateTimeEntry', noTask)).statusCode).toBe(400);
    expect((await post('CreateReviewEntry', reviewEntry)).statusCode).toBe(200);
    expect((await post('CreateReviewEntry', { ...reviewEntry, note: 'Adjusted', billable: true })).statusCode).toBe(200);
    expect((await post('CreateReviewEntry', { taskId: undefined, workDate: entry.workDate, durationMinutes: 30 })).statusCode).toBe(400);
    expect((await post('CreateReviewEntry', entry)).statusCode).toBe(400);
    expect((await post('UpdateTimeEntry', { durationMinutes: 45 })).statusCode).toBe(200);
    expect((await post('UpdateTimeEntry', { projectId: 'p1', durationMinutes: 45 })).statusCode).toBe(400);
    expect((await post('UpdateTimeEntry', {})).statusCode).toBe(400);
  });

  it.each([[15, 200], [60, 200], [1440, 200], [10, 400], [20, 400], [0, 400]])(
    'time entry durationMinutes=%s -> %s',
    async (durationMinutes, status) => {
      const { projectId: _p, ...reviewEntry } = entry;
      expect((await post('CreateTimeEntry', { ...entry, durationMinutes })).statusCode).toBe(status);
      expect((await post('UpdateTimeEntry', { durationMinutes })).statusCode).toBe(status);
      expect((await post('CreateReviewEntry', { ...reviewEntry, durationMinutes })).statusCode).toBe(status);
    },
  );

  it('exposes budget fields on Project and ProjectListItem', async () => {
    for (const name of ['Project', 'ProjectListItem']) {
      const schema = await bodyOf(name) as OpenAPIV3.SchemaObject;
      for (const k of ['budgetMinutes', 'consumedMinutes', 'reservedMinutes']) {
        expect(schema.properties).toHaveProperty(k);
        expect(schema.required).toContain(k);
      }
    }
  });
});

describe('project timesheet response schemas and contracts', () => {
  const adapter = new FastifyAdapter({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const app = adapter.getInstance();
  let specDoc: OpenAPIV3.Document;

  const projectId = 'a15e5941-f560-471f-95f5-e52b446767f0';
  const timesheetId = '9bb90047-a094-41b0-bdb9-d08a1a168555';
  const taskId = 'b8046843-8897-4b96-a71d-a71308d603bf';
  const entryId = 'c8046843-8897-4b96-a71d-a71308d603bf';
  const deletedEntryId = 'd8046843-8897-4b96-a71d-a71308d603bf';
  const smEntryId = 'e8046843-8897-4b96-a71d-a71308d603bf';
  const now = '2026-12-08T09:00:00.000Z';
  const pageInfo = { limit: 10, hasNext: false, hasPrev: false, nextCursor: null, prevCursor: null };

  const baseEntry = {
    id: entryId,
    userId: 'member-1',
    projectId,
    taskId,
    workDate: '2026-12-07',
    durationMinutes: 90,
    note: 'Updated during review',
    billable: true,
    createdAt: now,
    updatedAt: now,
    approval: { approvedAt: now, approvedBy: 'sm-1', approvedMinutes: 60 },
    original: { durationMinutes: 60, taskId, workDate: '2026-12-07' },
    addedBySm: false,
    editedBySm: true,
    pendingChange: true,
  };

  const deletedEntry = {
    id: deletedEntryId,
    userId: 'member-1',
    projectId,
    taskId,
    workDate: '2026-12-08',
    durationMinutes: 30,
    billable: false,
    createdAt: now,
    updatedAt: now,
    deletedAt: now,
    deletedBy: 'sm-1',
    approval: { approvedAt: now, approvedBy: 'sm-1', approvedMinutes: 30 },
    original: { durationMinutes: 30, taskId, workDate: '2026-12-08' },
    addedBySm: false,
    editedBySm: true,
    pendingChange: true,
  };

  const smCreatedEntry = {
    id: smEntryId,
    userId: 'sm-1',
    projectId,
    taskId,
    workDate: '2026-12-09',
    durationMinutes: 45,
    billable: false,
    createdAt: now,
    updatedAt: now,
    approval: null,
    original: null,
    addedBySm: true,
    editedBySm: false,
    pendingChange: false,
  };

  const summaryTimesheet = {
    id: timesheetId,
    projectId,
    weekStart: '2026-12-07',
    weekEnd: '2026-12-13',
    status: 'submitted',
    round: 2,
    includeApproved: true,
    currentApprovalRequestId: 'round-request-2',
    submittedBy: 'pm-1',
    submittedAt: now,
    totalMinutes: 135,
    dailyMinutes: {
      '2026-12-07': 90,
      '2026-12-08': 0,
      '2026-12-09': 45,
      '2026-12-10': 0,
      '2026-12-11': 0,
      '2026-12-12': 0,
      '2026-12-13': 0,
    },
    version: 1,
  };

  const detailTimesheet = {
    ...summaryTimesheet,
    status: 'rejected',
    reviewedBy: 'sm-1',
    reviewedAt: now,
    reviewNote: 'Missing Tuesday log',
    entries: [baseEntry, deletedEntry, smCreatedEntry],
  };

  const boundedBudgetImpact = {
    timesheetId,
    projectId,
    budgetMinutes: 480,
    consumedMinutes: 60,
    reservedMinutes: 30,
    requestedMinutes: 45,
    deltaMinutes: 45,
    unapprovedMinutes: 45,
    approvedMinutes: 90,
    currentApprovedMinutes: 90,
    approvedDeltaMinutes: 0,
    remainingMinutes: 390,
    shortfallMinutes: 0,
    exceedsBudget: false,
  };

  const projectReview = {
    project: { id: projectId, key: 'RM', name: 'Resource management', status: 'submitted',
      managerId: 'pm-1', memberCount: 2, createdBy: 'pm-1', createdAt: now, updatedAt: now,
      version: 2, myRole: null, budgetMinutes: 480, consumedMinutes: 60, reservedMinutes: 0,
      reviewRound: 1, submittedBy: 'pm-1', submittedAt: now, currentApprovalRequestId: timesheetId,
      type: null },
    reviewRound: 1,
    entries: { items: [{ ...baseEntry, version: 2, weekStart: '2026-12-07' }], pageInfo },
    totals: { totalMinutes: 90, byMember: [{ userId: 'member-1', durationMinutes: 90 }],
      byTask: [{ taskId, durationMinutes: 90 }], byWeek: [{ weekStart: '2026-12-07', durationMinutes: 90 }] },
    filteredTotals: { totalMinutes: 90 },
    budget: { projectId, budgetMinutes: 480, consumedMinutes: 60, reservedMinutes: 0,
      pendingSettlementDelta: 30, overBudget: false, shortfallMinutes: 0 },
  };

  const unlimitedBudgetImpact = {
    timesheetId,
    projectId,
    budgetMinutes: null,
    consumedMinutes: 60,
    reservedMinutes: 0,
    requestedMinutes: 45,
    deltaMinutes: 45,
    unapprovedMinutes: 45,
    approvedMinutes: 90,
    currentApprovedMinutes: 90,
    approvedDeltaMinutes: 0,
    remainingMinutes: null,
    shortfallMinutes: 0,
    exceedsBudget: false,
  };

  beforeAll(async () => {
    specDoc = await SwaggerParser.dereference(
      path.resolve(__dirname, '../../specs/identity/openapi.yml'),
    ) as OpenAPIV3.Document;
    for (const name of ['Timesheet', 'TimesheetPage', 'BudgetImpact', 'ReviewEntryResult', 'ProjectReview']) {
      app.post(`/${name}`, { schema: { body: specDoc.components!.schemas![name] } }, async (request) => request.body);
    }
    await app.ready();
  });

  afterAll(async () => adapter.close());

  it('accepts a project review response with nested entries and settlement', async () => {
    const response = await app.inject({ method: 'POST', url: '/ProjectReview', payload: projectReview });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(projectReview);
  });


  const post = (name: string, payload: unknown) =>
    app.inject({ method: 'POST', url: `/${name}`, payload: payload as object });

  it('validates Timesheet virtual draft, summary, and review detail payloads strictly', async () => {
    const virtualDraft = {
      id: null,
      projectId,
      weekStart: '2026-12-07',
      weekEnd: '2026-12-13',
      status: 'draft',
      round: 0,
      includeApproved: false,
      currentApprovalRequestId: null,
      totalMinutes: 0,
      dailyMinutes: { '2026-12-07': 0 },
      entries: [],
      version: 0,
    };

    for (const valid of [virtualDraft, summaryTimesheet, detailTimesheet]) {
      const res = await post('Timesheet', valid);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(valid);
    }

    for (const invalid of [
      { ...summaryTimesheet, userId: 'legacy-user' },
      { ...summaryTimesheet, unknown: true },
      { ...detailTimesheet, reviewNote: 'x'.repeat(1001) },
      { ...detailTimesheet, entries: [{ ...baseEntry, unknown: true }] },
      {
        ...detailTimesheet,
        entries: [{ ...baseEntry, approval: { ...baseEntry.approval, extra: true } }],
      },
      {
        ...detailTimesheet,
        entries: [{ ...baseEntry, original: { ...baseEntry.original, extra: true } }],
      },
      { ...detailTimesheet, entries: [{ ...baseEntry, adjustments: [] }] },
    ]) {
      expect((await post('Timesheet', invalid)).statusCode).toBe(400);
    }
  });

  it('validates TimesheetPage, BudgetImpact (bounded and unlimited), and ReviewEntryResult strictly', async () => {
    expect((await post('TimesheetPage', { items: [summaryTimesheet], pageInfo })).statusCode).toBe(200);
    expect((await post('TimesheetPage', { items: [summaryTimesheet], pageInfo, extra: 1 })).statusCode).toBe(400);

    for (const impact of [
      boundedBudgetImpact, unlimitedBudgetImpact,
      { ...boundedBudgetImpact, requestedMinutes: -30, deltaMinutes: -30, approvedDeltaMinutes: -75, currentApprovedMinutes: 15 },
      { ...boundedBudgetImpact, requestedMinutes: 0, deltaMinutes: 0, approvedDeltaMinutes: -45, currentApprovedMinutes: 45 },
    ]) {
      expect((await post('BudgetImpact', impact)).statusCode).toBe(200);
    }
    expect((await post('BudgetImpact', { ...boundedBudgetImpact, extra: true })).statusCode).toBe(400);
    const { shortfallMinutes: _s, ...missingShortfall } = boundedBudgetImpact;
    expect((await post('BudgetImpact', missingShortfall)).statusCode).toBe(400);

    const reviewResult = { entry: smCreatedEntry, budgetImpact: boundedBudgetImpact };
    expect((await post('ReviewEntryResult', reviewResult)).statusCode).toBe(200);
    expect((await post('ReviewEntryResult', { ...reviewResult, extra: true })).statusCode).toBe(400);
    expect((await post('ReviewEntryResult', { entry: smCreatedEntry })).statusCode).toBe(400);
  });

  it('declares keyset query parameters on GET /projects/{projectId}/timesheets', () => {
    const op = specDoc.paths['/projects/{projectId}/timesheets']?.get as OpenAPIV3.OperationObject;
    const params = (op.parameters ?? []) as OpenAPIV3.ParameterObject[];
    expect(params.map((p) => p.name)).toEqual([
      'status',
      'weekStart',
      'sort',
      'order',
      'limit',
      'cursor',
      'anchor',
    ]);
    const cursor = params.find((p) => p.name === 'cursor')?.schema as OpenAPIV3.SchemaObject;
    expect(cursor.maxLength).toBe(334);
  });

  it('documents all required domain error codes across time-entry and timesheet routes', () => {
    const text = JSON.stringify(specDoc.paths);
    for (const code of [
      'INVALID_DURATION',
      'TASK_REQUIRED',
      'WORK_DATE_OUTSIDE_WEEK',
      'NOT_PROJECT_MANAGER',
      'REVIEWER_IS_PARTICIPANT',
      'REVIEWER_ENTRY',
      'ENTRY_REVIEWED_BY_SM',
      'SENIOR_MANAGER_NOT_ALLOWED',
      'TIMESHEET_EMPTY',
      'TIMESHEET_NOT_SUBMITTED',
      'TIMESHEET_LOCKED',
      'BUDGET_RESERVED',
      'ENTRY_OUTSIDE_ROUND',
      'PROJECT_ARCHIVED',
    ]) {
      expect(text).toContain(code);
    }
  });
});

describe('dashboard routes and response schemas', () => {
  const adapter = new FastifyAdapter({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const app = adapter.getInstance();
  let specDoc: OpenAPIV3.Document;

  const schemaNames = [
    'DashboardMeResponse',
    'DashboardProjectsPageResponse',
    'DashboardProjectDetailResponse',
    'DashboardCompanyResponse',
    'DashboardAdminResponse',
  ] as const;

  beforeAll(async () => {
    specDoc = await SwaggerParser.dereference(
      path.resolve(__dirname, '../../specs/identity/openapi.yml'),
    ) as OpenAPIV3.Document;
    for (const name of schemaNames) {
      app.post(`/${name}`, { schema: { body: specDoc.components!.schemas![name] } }, async (request) => request.body);
    }
    await app.ready();
  });

  afterAll(async () => adapter.close());

  const post = (name: string, payload: unknown) =>
    app.inject({ method: 'POST', url: `/${name}`, payload: payload as object });

  it('loads all five dashboard routes with permissions, forwarding, and query params', async () => {
    const { routes } = await loadSpec(path.resolve(__dirname, '../../specs/identity/openapi.yml'));
    const dashboardRoutes = routes.filter((r) => r.operationId.startsWith('dashboard.'));
    expect(dashboardRoutes).toHaveLength(5);

    const expected: Array<[string, string, string, string[]]> = [
      ['get', '/dashboard/me', 'dashboard.me', []],
      ['get', '/dashboard/projects', 'dashboard.projects.list', []],
      ['get', '/dashboard/projects/{projectId}', 'dashboard.projects.get', []],
      ['get', '/dashboard/company', 'dashboard.company', []],
      ['get', '/dashboard/admin', 'dashboard.admin', ['users:read']],
    ];
    for (const [method, routePath, operationId, permissions] of expected) {
      expect(dashboardRoutes).toContainEqual({
        method,
        path: routePath,
        operationId,
        successStatus: 200,
        requiresAuth: true,
        permissions,
        forwardPermissions: true,
      });
    }

    for (const routePath of [
      '/dashboard/me',
      '/dashboard/projects',
      '/dashboard/projects/{projectId}',
      '/dashboard/company',
      '/dashboard/admin',
    ]) {
      const op = specDoc.paths[routePath]?.get as OpenAPIV3.OperationObject;
      const params = (op.parameters ?? []) as OpenAPIV3.ParameterObject[];
      expect(params.some((p) => p.name === 'widgets' && p.in === 'query')).toBe(true);
    }

    const listOp = specDoc.paths['/dashboard/projects']?.get as OpenAPIV3.OperationObject;
    const listParams = (listOp.parameters ?? []) as OpenAPIV3.ParameterObject[];
    expect(listParams.map((p) => p.name)).toEqual(['cursor', 'limit', 'widgets']);
    const limitSchema = listParams.find((p) => p.name === 'limit')?.schema as OpenAPIV3.SchemaObject;
    expect(limitSchema.maximum).toBe(500);
    expect(limitSchema.default).toBe(20);
  });

  it('validates all five dashboard response schemas strictly (full, partial widgets, over-budget negative remaining)', async () => {
    const asOf = '2026-12-10T12:00:00.000Z';
    const taskCounts = { todo: 1, in_progress: 2, in_review: 1, done: 3 };
    const trend = [{ weekStart: '2026-12-07', loggedMinutes: 120, approvedMinutes: 60 }];
    const warnCard = {
      projectId: 'p-1',
      projectName: 'Alpha',
      key: 'ALP',
      status: 'active',
      taskCounts,
      budget: {
        budgetMinutes: 300,
        consumedMinutes: 200,
        reservedMinutes: 40,
        remainingMinutes: 60,
        usageRatio: 0.8,
        level: 'warn',
      },
      weeksNeedingAction: [{ weekStart: '2026-12-07', status: 'draft' }],
      submitReady: false,
      readinessReasons: ['TASK_NOT_DONE', 'WEEK_NOT_APPROVED'],
    };
    const overCard = {
      ...warnCard,
      projectId: 'p-2',
      budget: {
        budgetMinutes: 60,
        consumedMinutes: 75,
        reservedMinutes: 0,
        remainingMinutes: -15,
        usageRatio: 1.25,
        level: 'over',
      },
      weeksNeedingAction: [],
      submitReady: true,
      readinessReasons: [],
    };

    const validPayloads: Array<[typeof schemaNames[number], unknown]> = [
      ['DashboardMeResponse', {
        tasksByStatus: taskCounts,
        weekDays: [{ date: '2026-12-07', minutes: 60 }],
        rejectedTimesheets: [{ timesheetId: 'ts-1', projectId: 'p-1', projectName: 'Alpha', weekStart: '2026-11-30' }],
        trend,
        asOf,
      }],
      ['DashboardMeResponse', { weekDays: [{ date: '2026-12-07', minutes: 60 }], asOf }],
      ['DashboardProjectsPageResponse', {
        items: [warnCard, overCard],
        pageInfo: { limit: 20, hasNext: false, hasPrev: false, nextCursor: null, prevCursor: null },
        asOf,
      }],
      ['DashboardProjectDetailResponse', { ...overCard, trend, asOf }],
      ['DashboardCompanyResponse', {
        pendingApprovals: {
          byType: [{ type: 'timesheet', count: 2 }],
          byAge: [{ bucket: 'lt1d', count: 2 }],
          total: 2,
        },
        budgetAlerts: [{ projectId: 'p-2', projectName: 'Beta', usageRatio: 1.25, level: 'over' }],
        awaitingReview: [{ projectId: 'p-3', projectName: 'Gamma', submittedAt: asOf }],
        trend,
        topProjects: [{ projectId: 'p-2', projectName: 'Beta', minutes: 75 }],
        asOf,
      }],
      ['DashboardAdminResponse', {
        users: { active: 10, disabled: 1 },
        activityByDay: [{ day: '2026-12-10', count: 5 }],
        asOf,
      }],
    ];

    for (const [name, payload] of validPayloads) {
      const res = await post(name, payload);
      expect(res.statusCode).toBe(200);
    }

    expect((await post('DashboardMeResponse', { tasksByStatus: taskCounts })).statusCode).toBe(400);
    expect((await post('DashboardMeResponse', { asOf, extra: true })).statusCode).toBe(400);
    expect((await post('DashboardProjectDetailResponse', { ...warnCard, budget: { ...warnCard.budget, level: 'bad' }, asOf })).statusCode).toBe(400);
    expect((await post('DashboardCompanyResponse', { budgetAlerts: [{ projectId: 'p-1', projectName: 'A', usageRatio: 0.5, level: 'ok' }], asOf })).statusCode).toBe(400);
    expect((await post('DashboardAdminResponse', { users: { active: 1 }, asOf })).statusCode).toBe(400);
  });
});

it('requires typeId to create, filters lists by it and describes the type widgets', async () => {
  const spec = await SwaggerParser.dereference(
    path.resolve(__dirname, '../../specs/identity/openapi.yml'),
  ) as OpenAPIV3.Document;
  const schemas = spec.components!.schemas as Record<string, OpenAPIV3.SchemaObject>;
  for (const name of ['CreateProject', 'CreateTask'])
    expect(schemas[name].required).toContain('typeId');
  for (const name of ['UpdateProject', 'UpdateTask']) {
    expect(schemas[name].properties).toHaveProperty('typeId');
    expect(schemas[name].required ?? []).not.toContain('typeId');
  }
  for (const name of ['Project', 'ProjectListItem', 'Task', 'TaskListItem'])
    expect(schemas[name].required).toContain('type');
  expect(schemas.TaskListItem.required).toEqual(
    expect.arrayContaining(['version', 'canChangeStatus']),
  );
  expect(schemas.TaskListItem.properties).toMatchObject({
    version: { type: 'integer', minimum: 1 },
    canChangeStatus: { type: 'boolean' },
  });
  for (const route of ['/projects', '/projects/{projectId}/tasks', '/me/tasks'])
    expect(spec.paths[route]!.get!.parameters).toContainEqual(
      expect.objectContaining({ name: 'typeId', in: 'query' }),
    );
  expect(Object.keys(schemas.DashboardCompanyResponse.properties!)).toEqual(
    expect.arrayContaining(['projectsByType', 'tasksByType']),
  );
});

describe('type request descriptions', () => {
  const adapter = new FastifyAdapter({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const app = adapter.getInstance();
  const bodies = {
    CreateType: { code: 'BUG', name: 'Bug', color: 'err', icon: 'alert' },
    UpdateType: { version: 1 },
  };

  beforeAll(async () => {
    const spec = await SwaggerParser.dereference(
      path.resolve(__dirname, '../../specs/identity/openapi.yml'),
    ) as OpenAPIV3.Document;
    for (const name of Object.keys(bodies))
      app.post(`/${name}`, { schema: { body: spec.components!.schemas![name] } }, async (request) => request.body);
    await app.ready();
  });
  afterAll(async () => adapter.close());

  it.each(Object.entries(bodies))('%s takes null or up to 500 characters', async (name, body) => {
    for (const [description, status] of [[null, 200], ['', 200], ['x'.repeat(500), 200], ['x'.repeat(501), 400]] as const) {
      const response = await app.inject({ method: 'POST', url: `/${name}`, payload: { ...body, description } });
      expect(response.statusCode).toBe(status);
      if (status === 200) expect(response.json().description).toBe(description);
    }
  });
});

describe('task attachment schemas', () => {
  const adapter = new FastifyAdapter({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const app = adapter.getInstance();
  let specDoc: OpenAPIV3.Document;

  const schemaNames = [
    'PrepareTaskAttachment',
    'PreparedTaskAttachmentUpload',
    'TaskAttachment',
    'TaskAttachmentLimits',
    'TaskAttachmentList',
    'TaskAttachmentUrl',
  ] as const;

  beforeAll(async () => {
    specDoc = await SwaggerParser.dereference(
      path.resolve(__dirname, '../../specs/identity/openapi.yml'),
    ) as OpenAPIV3.Document;
    for (const name of schemaNames) {
      app.post(`/${name}`, { schema: { body: specDoc.components!.schemas![name] } }, async (request) => request.body);
    }
    await app.ready();
  });

  afterAll(async () => adapter.close());

  const post = (name: string, payload: unknown) =>
    app.inject({ method: 'POST', url: `/${name}`, payload: payload as object });

  it('validates task attachment request and response schemas strictly', async () => {
    const fileId = 'b8046843-8897-4b96-a71d-a71308d603bf';
    const createdAt = '2026-12-14T00:00:00.000Z';
    const attachment = {
      fileId,
      originalName: 'fm-report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 2048,
      uploadedBy: 'fm-user-1',
      createdAt,
    };

    const limits = {
      maxSizeBytes: 26214400,
      maxFilesPerOwner: 50,
      allowedMimeTypes: ['application/pdf', 'image/png'],
      inlineMimeTypes: ['image/png'],
    };

    expect((await post('PrepareTaskAttachment', {
      fileName: 'fm-report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 50 * 1024 * 1024,
    })).statusCode).toBe(200);
    for (const fileName of [
      'Báo-cáo-' + 'ệ'.repeat(80) + '1.pdf',
      '.gitignore',
      '...',
      '  fm-report.pdf  ',
    ]) {
      expect((await post('PrepareTaskAttachment', {
        fileName,
        mimeType: 'application/pdf',
        sizeBytes: 128,
      })).statusCode).toBe(200);
    }
    expect((await post('PreparedTaskAttachmentUpload', {
      fileId,
      upload: {
        url: 'http://localhost:9000/pm-files',
        fields: { key: 'uploads/f1', Policy: 'abc' },
      },
      expiresAt: createdAt,
    })).statusCode).toBe(200);
    expect((await post('TaskAttachment', attachment)).statusCode).toBe(200);
    expect((await post('TaskAttachmentLimits', limits)).statusCode).toBe(200);
    expect((await post('TaskAttachmentList', { items: [attachment], limits })).statusCode).toBe(200);
    expect((await post('TaskAttachmentUrl', {
      url: 'http://localhost:9000/pm-files/task/t1/f1?X-Amz-Signature=abc',
      expiresAt: createdAt,
    })).statusCode).toBe(200);

    for (const [name, invalid] of [
      ['PrepareTaskAttachment', { fileName: '   ', mimeType: 'application/pdf', sizeBytes: 1 }],
      ['PrepareTaskAttachment', { fileName: '.', mimeType: 'application/pdf', sizeBytes: 1 }],
      ['PrepareTaskAttachment', { fileName: '..', mimeType: 'application/pdf', sizeBytes: 1 }],
      ['PrepareTaskAttachment', { fileName: ' . ', mimeType: 'application/pdf', sizeBytes: 1 }],
      ['PrepareTaskAttachment', { fileName: ' .. ', mimeType: 'application/pdf', sizeBytes: 1 }],
      ['PrepareTaskAttachment', { fileName: 'a/b.pdf', mimeType: 'application/pdf', sizeBytes: 1 }],
      ['PrepareTaskAttachment', { fileName: 'a\\b.pdf', mimeType: 'application/pdf', sizeBytes: 1 }],
      ['PrepareTaskAttachment', { fileName: 'fm\u0000.pdf', mimeType: 'application/pdf', sizeBytes: 1 }],
      ['PrepareTaskAttachment', { fileName: 'fm\n.pdf', mimeType: 'application/pdf', sizeBytes: 1 }],
      ['PrepareTaskAttachment', { fileName: 'fm\u202epdf', mimeType: 'application/pdf', sizeBytes: 1 }],
      ['PrepareTaskAttachment', { fileName: 'fm.pdf', mimeType: '   ', sizeBytes: 1 }],
      ['PrepareTaskAttachment', { fileName: 'fm.pdf', mimeType: 'application/pdf', sizeBytes: 0 }],
      ['PrepareTaskAttachment', { fileName: 'fm.pdf', mimeType: 'application/pdf', sizeBytes: 10, extra: true }],
      ['TaskAttachment', { ...attachment, extra: true }],
      ['TaskAttachmentLimits', { ...limits, maxSizeBytes: 0 }],
      ['TaskAttachmentLimits', { ...limits, extra: true }],
      ['TaskAttachmentList', { items: [attachment] }],
      ['TaskAttachmentList', { items: [attachment], limits, extra: true }],
      ['TaskAttachmentUrl', { url: '', expiresAt: createdAt }],
    ] as const) {
      expect((await post(name, invalid)).statusCode).toBe(400);
    }
  });

  it('declares disposition query parameter on GET /tasks/{taskId}/attachments/{fileId}/url', () => {
    const op = specDoc.paths['/tasks/{taskId}/attachments/{fileId}/url']?.get as OpenAPIV3.OperationObject;
    const params = (op.parameters ?? []) as OpenAPIV3.ParameterObject[];
    const disposition = params.find((p) => p.name === 'disposition' && p.in === 'query');
    expect(disposition).toBeDefined();
    expect(disposition?.required).toBe(false);
    expect(disposition?.schema).toEqual({
      type: 'string',
      enum: ['attachment', 'inline'],
      default: 'attachment',
    });
  });
});

describe('data export routes and schemas', () => {
  const adapter = new FastifyAdapter({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const app = adapter.getInstance();
  let specDoc: OpenAPIV3.Document;

  const schemaNames = [
    'CreateExportRequest',
    'ExportView',
    'ExportList',
    'ExportDownloadUrl',
  ] as const;

  beforeAll(async () => {
    specDoc = await SwaggerParser.dereference(
      path.resolve(__dirname, '../../specs/identity/openapi.yml'),
    ) as OpenAPIV3.Document;
    for (const name of schemaNames) {
      app.post(`/${name}`, { schema: { body: specDoc.components!.schemas![name] } }, async (request) => request.body);
    }
    await app.ready();
  });

  afterAll(async () => adapter.close());

  const post = (name: string, payload: unknown) =>
    app.inject({ method: 'POST', url: `/${name}`, payload: payload as object });

  it('registers all four export routes with x-forward-permissions and expected statuses', async () => {
    const { routes } = await loadSpec(
      path.resolve(__dirname, '../../specs/identity/openapi.yml'),
    );
    const exportRoutes = routes.filter((r) => r.operationId.startsWith('export.'));
    expect(exportRoutes).toHaveLength(4);

    for (const [operationId, method, routePath, successStatus] of [
      ['export.create', 'post', '/exports', 202],
      ['export.list', 'get', '/exports', 200],
      ['export.get', 'get', '/exports/{exportId}', 200],
      ['export.download', 'get', '/exports/{exportId}/download', 200],
    ] as const) {
      expect(exportRoutes).toContainEqual({
        method,
        path: routePath,
        operationId,
        successStatus,
        requiresAuth: true,
        permissions: [],
        forwardPermissions: true,
      });
    }

    const createOp = specDoc.paths['/exports']?.post as OpenAPIV3.OperationObject;
    expect(Object.keys(createOp.responses ?? {}).sort()).toEqual(['202', '400', '401', '403', '429', '503']);

    const listOp = specDoc.paths['/exports']?.get as OpenAPIV3.OperationObject;
    expect(Object.keys(listOp.responses ?? {}).sort()).toEqual(['200', '400', '401', '503']);
    const listParams = (listOp.parameters ?? []) as OpenAPIV3.ParameterObject[];
    expect(listParams.find((p) => p.name === 'limit' && p.in === 'query')?.schema).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: 50,
      default: 20,
    });
    expect(listParams.find((p) => p.name === 'cursor' && p.in === 'query')).toBeDefined();

    const getOp = specDoc.paths['/exports/{exportId}']?.get as OpenAPIV3.OperationObject;
    expect(Object.keys(getOp.responses ?? {}).sort()).toEqual(['200', '400', '401', '404', '503']);

    const downloadOp = specDoc.paths['/exports/{exportId}/download']?.get as OpenAPIV3.OperationObject;
    expect(Object.keys(downloadOp.responses ?? {}).sort()).toEqual(['200', '400', '401', '404', '409', '503']);
  });

  it('validates data export request and response schemas strictly', async () => {
    const exportId = '7f6d9b3b-8e4c-4c32-9b1f-1234567890ab';
    const createdAt = '2026-12-14T12:00:00.000Z';
    const finishedAt = '2026-12-14T12:00:10.000Z';
    const expiresAt = '2026-12-21T12:00:00.000Z';

    const queuedView = {
      exportId,
      type: 'project-tasks',
      format: 'csv',
      status: 'queued',
      errorCode: null,
      rowCount: null,
      sizeBytes: null,
      fileName: null,
      createdAt,
      finishedAt: null,
      expiresAt,
    };
    const readyView = {
      ...queuedView,
      status: 'ready',
      rowCount: 42,
      sizeBytes: 2048,
      fileName: 'dx-projects-20261214-1200.csv',
      finishedAt,
    };
    const failedView = {
      ...queuedView,
      status: 'failed',
      errorCode: 'EXPORT_TOO_LARGE',
      finishedAt,
    };
    const expiredView = {
      ...readyView,
      status: 'expired',
    };

    expect((await post('CreateExportRequest', {
      type: 'project-tasks',
      params: { projectId: 'dx-proj-1' },
      filters: { status: 'todo', archived: false, limit: 50, tags: ['dx-a'] },
      format: 'xlsx',
      locale: 'vi',
    })).statusCode).toBe(200);
    expect((await post('CreateExportRequest', {
      type: 'projects',
      format: 'csv',
      locale: 'en',
    })).statusCode).toBe(200);

    for (const view of [queuedView, readyView, failedView, expiredView]) {
      expect((await post('ExportView', view)).statusCode).toBe(200);
    }
    const pageInfo = { limit: 20, hasNext: false, hasPrev: false, nextCursor: null, prevCursor: null };
    expect((await post('ExportList', { items: [readyView], pageInfo: { ...pageInfo, hasNext: true, nextCursor: exportId } })).statusCode).toBe(200);
    expect((await post('ExportList', { items: [], pageInfo })).statusCode).toBe(200);
    expect((await post('ExportDownloadUrl', {
      url: 'http://localhost:9000/pm-files/export/dx-file.csv?X-Amz-Signature=dx-sig',
      expiresAt,
    })).statusCode).toBe(200);

    for (const [name, invalid] of [
      ['CreateExportRequest', { type: 'projects', format: 'pdf', locale: 'vi' }],
      ['CreateExportRequest', { type: 'projects', format: 'csv', locale: 'fr' }],
      ['CreateExportRequest', { type: 'projects', format: 'csv' }],
      ['CreateExportRequest', { type: 'projects', format: 'csv', locale: 'vi', extra: true }],
      ['ExportView', { ...queuedView, status: 'cancelled' }],
      ['ExportView', { ...queuedView, errorCode: 'UNKNOWN_ERR' }],
      ['ExportView', { ...queuedView, rowCount: -1 }],
      ['ExportView', { ...queuedView, extra: true }],
      ['ExportView', { exportId, type: 'projects', format: 'csv', status: 'queued' }],
      ['ExportList', { items: [queuedView] }],
      ['ExportList', { items: [queuedView], nextCursor: null }],
      ['ExportList', { items: [queuedView], pageInfo, extra: true }],
      ['ExportDownloadUrl', { url: '', expiresAt }],
      ['ExportDownloadUrl', { url: 'http://localhost:9000/file.csv', expiresAt, extra: true }],
    ] as const) {
      expect((await post(name, invalid)).statusCode).toBe(400);
    }
  });
});
