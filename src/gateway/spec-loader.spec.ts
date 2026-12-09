import path from 'node:path';
import SwaggerParser from '@apidevtools/swagger-parser';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { OpenAPI, OpenAPIV3 } from 'openapi-types';
import { SpecValidationError } from './errors';
import { extractRoutes, loadSpec, pickSuccessStatus } from './spec-loader';

const FIXTURES = path.resolve(__dirname, '../../test/fixtures/specs');
const fixture = (project: string) =>
  path.join(FIXTURES, project, 'openapi.yml');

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
  };
  const task = {
    id: 'b8046843-8897-4b96-a71d-a71308d603bf', projectId: project.id,
    projectKey: 'RM', projectName: 'Resource management', key: 'RM-1', number: 1,
    title: 'Review task', status: 'in_review', priority: 'medium', dueDate: null,
    assigneeId: 'user-1', assigneeName: 'User',
    approval: { pending: true, approverIds: ['manager-1'] }, updatedAt: date, createdAt: date,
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
  };
  const timesheet = {
    id: '9bb90047-a094-41b0-bdb9-d08a1a168555',
    userId: reviewedBy,
    weekStart: '2026-12-07',
    weekEnd: '2026-12-13',
    status: 'approved',
    totalMinutes: 0,
    dailyMinutes: {},
    version: 1,
  };

  beforeAll(async () => {
    const spec = await SwaggerParser.dereference(
      path.resolve(__dirname, '../../specs/identity/openapi.yml'),
    ) as OpenAPIV3.Document;
    for (const name of ['Task', 'Timesheet']) {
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
    ['Timesheet', timesheet],
  ])('accepts %s review metadata and a 1000-character note', async (name, resource) => {
    const payload = { ...resource, reviewedBy, reviewedAt, reviewNote: 'x'.repeat(1000) };
    const response = await app.inject({ method: 'POST', url: `/${name}`, payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(payload);
  });

  it.each([['Task', task], ['Timesheet', timesheet]])('rejects a %s review note over 1000 characters', async (name, resource) => {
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
      // Time entries
      ['resource.timeEntries.listMine', 'get', '/me/time-entries', [], 200],
      ['resource.timeEntries.create', 'post', '/me/time-entries', [], 201],
      ['resource.timeEntries.update', 'patch', '/time-entries/{entryId}', [], 200],
      ['resource.timeEntries.delete', 'delete', '/time-entries/{entryId}', [], 204],
      ['resource.timeEntries.listByProject', 'get', '/projects/{projectId}/time-entries', [], 200],
      // Timesheets
      ['resource.timesheets.getMine', 'get', '/me/timesheets/{weekStart}', [], 200],
      ['resource.timesheets.submit', 'post', '/me/timesheets/{weekStart}/submit', [], 200],
      ['resource.timesheets.list', 'get', '/timesheets', ['timesheets:read-all'], 200],
      ['resource.timesheets.get', 'get', '/timesheets/{timesheetId}', ['timesheets:read-all'], 200],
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
      (r) => !r.operationId.startsWith('resource.') && !r.operationId.startsWith('approval.') && r.operationId !== 'projects.activities.list' && r.forwardPermissions,
    );
    expect(nonResourceFlagged).toEqual([]);
  });
});

it('loads all six approval routes and forwards permissions', async () => {
  const spec = await loadSpec(path.resolve(__dirname, '../../specs/identity/openapi.yml'));
  const routes = spec.routes.filter((r) => r.operationId.startsWith('approval.'));
  expect(routes).toHaveLength(6);
  for (const [method, routePath, operationId, permissions] of [
    ['get', '/approvals', 'approval.inbox.list', []],
    ['get', '/approvals/mine', 'approval.mine.list', []],
    ['get', '/approvals/all', 'approval.list', ['approvals:read-all']],
    ['get', '/approvals/{id}', 'approval.get', []],
    ['post', '/approvals/{id}/approve', 'approval.approve', []],
    ['post', '/approvals/{id}/reject', 'approval.reject', []],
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

it('loads admin and project activity routes with their access policies', async () => {
  const spec = await loadSpec(
    path.resolve(__dirname, '../../specs/identity/openapi.yml'),
  );
  expect(spec.routes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: '/activities',
        operationId: 'activity.list',
        permissions: ['activities:read-all'],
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
