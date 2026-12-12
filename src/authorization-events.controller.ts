import { Controller, Inject } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import { NonRetryableError, type RmqEvent } from '@lib-infrastructure/rabbitmq';
import { RedisPermissionResolver } from './authorization-cache';

export const AUTHZ_EVENTS = {
  userRoles: 'authorization.user_roles_changed',
  roles: 'authorization.roles_changed',
  catalog: 'authorization.catalog_synced',
  userStatus: 'user.status_changed',
  userCreated: 'user.created',
} as const;

@Controller()
export class AuthorizationEventsController {
  constructor(@Inject(RedisPermissionResolver) private readonly cache: RedisPermissionResolver) {}

  @EventPattern([AUTHZ_EVENTS.userRoles, AUTHZ_EVENTS.userStatus, AUTHZ_EVENTS.userCreated])
  async userChanged(@Payload() event: RmqEvent<{ userId: string }>): Promise<void> {
    this.validateVersion(event);
    if (typeof event.data?.userId !== 'string' || !event.data.userId.trim()) {
      throw new NonRetryableError('Invalid authorization invalidation userId');
    }
    await this.cache.invalidateUser(event.data.userId);
  }

  @EventPattern([AUTHZ_EVENTS.roles, AUTHZ_EVENTS.catalog])
  async globalChanged(@Payload() event: RmqEvent): Promise<void> {
    this.validateVersion(event);
    await this.cache.invalidateAll();
  }

  private validateVersion(event: RmqEvent): void {
    if (event.version !== 1) throw new NonRetryableError('Unsupported authorization event version');
  }
}
