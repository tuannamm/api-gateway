import type { INestMicroservice } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import path from 'node:path';
import { startFakeJwks, type FakeJwks } from '@lib-infrastructure/keycloak/testing';
import { createGatewayApp } from '../src/create-app';
import { JwtAuthenticator } from '../src/gateway/auth/jwt-authenticator';
import {
  GatewayHandler, loadConfig, RoundRobinBalancer, RouteTable, TcpTransport,
  type Gateway, type LoadedSpec,
} from '../src/gateway';
import { getFreePort, startEchoFixture } from './support/echo-fixture';

describe('fake JWKS through HTTP gateway and TCP backend', () => {
  let issuer: FakeJwks;
  let stranger: FakeJwks;
  let echo: INestMicroservice;
  let app: NestFastifyApplication;
  let transport: TcpTransport;
  let url: string;

  beforeAll(async () => {
    issuer = await startFakeJwks();
    stranger = await startFakeJwks();
    const port = await getFreePort();
    echo = await startEchoFixture(port);
    const config = loadConfig({
      GATEWAY_PROJECT: 'demo',
      GATEWAY_REGISTRY_URL: 'http://registry.invalid',
      GATEWAY_SPECS_DIR: path.resolve(__dirname, 'fixtures/specs'),
      KEYCLOAK_ISSUER: issuer.issuer,
      KEYCLOAK_AUDIENCE: 'w-identity',
    });
    const spec: LoadedSpec = {
      title: 'JWKS proof', version: '1',
      routes: [{ method: 'get', path: '/users/{id}', operationId: 'user.getById', successStatus: 200, requiresAuth: true }],
    };
    transport = new TcpTransport();
    const discovery = { resolve: async () => [{ service: 'echo', id: 'echo', host: '127.0.0.1', port }] };
    const gateway: Gateway = {
      config, spec, transport, discovery, unservedPatterns: [],
      handler: new GatewayHandler({
        routeTable: RouteTable.from(spec.routes), discovery, transport,
        balancer: new RoundRobinBalancer(), rpcTimeoutMs: 3000, maxAttempts: 1,
        authenticator: new JwtAuthenticator(config.auth!.issuer, config.auth!.audience),
      }),
    };
    app = await createGatewayApp(gateway);
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    await transport?.close();
    await echo?.close();
    await stranger?.close();
    await issuer?.close();
  });

  async function request(token: string) {
    return fetch(`${url}/users/42`, { headers: { authorization: `Bearer ${token}` } });
  }

  it('accepts the fake access token and forwards its actor over real TCP', async () => {
    const response = await request(issuer.signToken({ sub: 'alice', realm_access: { roles: ['admin'] } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ echo: { id: '42', user: { sub: 'alice', iss: issuer.issuer } } });
  });

  it.each(['another key', 'wrong issuer', 'expired', 'wrong audience', 'ID token'])('rejects %s with HTTP 401', async (reason) => {
    const claims = { sub: 'alice' };
    const token = reason === 'another key'
      ? stranger.signToken({ ...claims, iss: issuer.issuer })
      : issuer.signToken({ ...claims, ...{
        'wrong issuer': { iss: stranger.issuer },
        expired: { exp: Math.floor(Date.now() / 1000) - 60 },
        'wrong audience': { aud: 'other-service' },
        'ID token': { typ: 'ID' },
      }[reason] });
    const response = await request(token);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.json()).toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
