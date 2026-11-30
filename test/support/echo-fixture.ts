import { Controller, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MessagePattern, Payload, RpcException, Transport, type MicroserviceOptions } from '@nestjs/microservices';
import type { INestMicroservice } from '@nestjs/common';
import { createServer } from 'node:net';
import type { GatewayData, GatewayRpcError } from '@lib-infrastructure/gateway-rpc';

/**
 * Microservice TCP giả, chạy ngay trong process của test.
 * Mỗi handler mô phỏng một kiểu hành vi của service thật theo contract phẳng.
 */
@Controller()
class EchoFixtureController {
  /** Trả lại payload; "missing" → lỗi nghiệp vụ 404; "slow" → chậm hơn timeout. */
  @MessagePattern('user.getById')
  async getById(@Payload() data: GatewayData) {
    if (data.id === 'missing') {
      throw new RpcException({
        statusCode: 404,
        message: 'User not found',
        code: 'USER_NOT_FOUND',
      } satisfies GatewayRpcError);
    }
    if (data.id === 'slow') await new Promise((r) => setTimeout(r, 1_000));
    return { echo: data };
  }

  @MessagePattern('authorization.access.resolve')
  permissions(@Payload() data: GatewayData) {
    if (data.id === 'allowed') return { permissions: ['users:read'] };
    if (data.id === 'pm-user') {
      // Cố ý trả về chưa sắp xếp để kiểm tra gateway sort trước khi forward.
      return { permissions: ['timesheets:read-all', 'projects:create'] };
    }
    return { permissions: [] };
  }

  @MessagePattern('resource.projects.list')
  listProjects(@Payload() data: GatewayData) {
    return { echo: data };
  }

  @MessagePattern('resource.projects.create')
  createProject(@Payload() data: GatewayData) {
    return { echo: data };
  }

  @MessagePattern('identity.directory.list')
  listDirectory(@Payload() data: GatewayData) {
    return { echo: data };
  }

  @MessagePattern('user.create')
  create(@Payload() data: GatewayData) {
    const { user: _u, requestId: _r, idempotencyKey: _k, ...fields } = data;
    return { created: fields };
  }

  /** Không trả gì: gateway phải trả 204 không body (spec khai báo 204). */
  @MessagePattern('user.remove')
  remove(): void {
    return undefined;
  }

  /** Ném Error thường, KHÔNG theo hợp đồng → gateway trả 502 UPSTREAM_ERROR. */
  @MessagePattern('user.list')
  list(): never {
    throw new Error('database exploded');
  }

  // Cố ý KHÔNG có handler cho "user.getMe" → gateway trả 502 PATTERN_NOT_HANDLED.
}

@Module({ controllers: [EchoFixtureController] })
class EchoFixtureModule {}

export async function startEchoFixture(port: number): Promise<INestMicroservice> {
  const app = await NestFactory.createMicroservice<MicroserviceOptions>(EchoFixtureModule, {
    transport: Transport.TCP,
    options: { host: '127.0.0.1', port },
    logger: false,
  });
  await app.listen();
  return app;
}

/** Lấy một cổng TCP đang trống (mở cổng 0 để hệ điều hành chọn, rồi đóng lại). */
export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}
