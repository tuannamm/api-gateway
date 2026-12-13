import { resolve } from 'node:path';
import { RequestContext } from '@lib-infrastructure/core';
import { JsonLogger } from '@lib-infrastructure/observability';
import { createGatewayApp } from './create-app';
import { GatewayHandler, loadConfig, RoundRobinBalancer, RouteTable, type Gateway, type RpcTransport, type RouteDefinition } from './gateway';

test('Fastify keeps one requestId through hooks, asynchronous RPC, logging and the HTTP response', async () => {
  const routes: RouteDefinition[] = [{ method: 'get', path: '/context', operationId: 'context.get', requiresAuth: false, successStatus: 200 }];
  const discovery = { resolve: async () => [{ service: 'fixture', id: 'one', host: 'localhost', port: 1 }] };
  const transport: RpcTransport = { close: async () => undefined, send: async (_instance, _pattern, payload) => {
    await new Promise(resolve => setImmediate(resolve));
    new JsonLogger('RequestContext').log('inside RPC');
    return { payload, context: RequestContext.current() };
  } };
  const gateway: Gateway = {
    config: loadConfig({ GATEWAY_PROJECT: 'demo', GATEWAY_REGISTRY_URL: 'http://registry.invalid', GATEWAY_SPECS_DIR: resolve(__dirname, '../test/fixtures/specs') }),
    spec: { title: 'Context', version: '1', routes }, discovery, transport, unservedPatterns: [],
    handler: new GatewayHandler({ routeTable: RouteTable.from(routes), discovery, transport, balancer: new RoundRobinBalancer(), rpcTimeoutMs: 1000, maxAttempts: 1 }),
  };
  const app = await createGatewayApp(gateway);
  const hookContexts: (string | undefined)[] = [];
  app.getHttpAdapter().getInstance().addHook('preValidation', async () => {
    await new Promise(resolve => setImmediate(resolve));
    hookContexts.push(RequestContext.current()?.requestId);
  });
  try {
    await app.init();
    const output = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const [explicit, generated] = await Promise.all([
      app.inject({ method: 'GET', url: '/context', headers: { 'x-request-id': 'http-context' } }),
      app.inject({ method: 'GET', url: '/context' }),
    ]);
    for (const response of [explicit, generated]) {
      expect(response.statusCode).toBe(200);
      const requestId = response.headers['x-request-id'];
      expect(requestId).toBeTruthy();
      expect(response.json()).toMatchObject({ payload: { requestId }, context: { requestId } });
      expect(hookContexts).toContain(requestId);
      const log = output.mock.calls.map(call => JSON.parse(String(call[0]))).find(log => log.requestId === requestId);
      expect(log).toMatchObject({ msg: 'inside RPC' });
    }
    expect(explicit.headers['x-request-id']).toBe('http-context');
    expect(generated.headers['x-request-id']).not.toBe('http-context');
    expect(RequestContext.current()).toBeUndefined();
  } finally { await app.close(); }
});
