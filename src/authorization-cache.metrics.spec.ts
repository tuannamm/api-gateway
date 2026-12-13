import { instruments } from '@lib-infrastructure/observability';
import { RedisPermissionResolver } from './authorization-cache';

jest.mock('@lib-infrastructure/observability', () => ({ instruments: jest.fn() }));

test('counts cache hits, misses and read errors', async () => {
  const add = jest.fn();
  jest.mocked(instruments).mockReturnValue({ authzCacheRequests: { add } } as never);
  const result = { permissions: ['read'] };
  const client = { eval: jest.fn(), withCommandOptions: jest.fn() };
  client.withCommandOptions.mockReturnValue(client);
  const resolver = new RedisPermissionResolver({ resolveAccess: jest.fn().mockResolvedValue(result) }, client as never);
  client.eval.mockResolvedValueOnce(['e', 'g', 't', JSON.stringify({ epoch: 'e', generation: 'g', userToken: 't', result }), '1']);
  await resolver.permissionsOf('u', 'r');
  client.eval.mockResolvedValueOnce([null, null, null, null, '1']);
  await resolver.permissionsOf('u', 'r');
  client.eval.mockRejectedValueOnce(new Error('offline'));
  await resolver.permissionsOf('u', 'r');
  expect(add.mock.calls).toEqual([[1, { result: 'hit' }], [1, { result: 'miss' }], [1, { result: 'error' }]]);
});
