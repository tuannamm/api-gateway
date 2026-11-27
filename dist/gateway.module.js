"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
var GatewayModule_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.GatewayModule = void 0;
const common_1 = require("@nestjs/common");
const core_1 = require("@nestjs/core");
const gateway_controller_1 = require("./gateway.controller");
const redis_1 = require("@lib-infrastructure/redis");
const gateway_1 = require("./gateway");
const redis_fixed_window_store_1 = require("./redis-fixed-window.store");
const rate_limit_guard_1 = require("./rate-limit.guard");
const GATEWAY = Symbol('GATEWAY');
let GatewayModule = GatewayModule_1 = class GatewayModule {
    gateway;
    constructor(gateway) {
        this.gateway = gateway;
    }
    static forRoot(gateway) {
        const { rateLimit } = gateway.config;
        const rateLimitProviders = rateLimit
            ? [
                {
                    provide: rate_limit_guard_1.RATE_LIMITER,
                    inject: [redis_1.RedisService],
                    useFactory: (redis) => new gateway_1.FixedWindowRateLimiter(new redis_fixed_window_store_1.RedisFixedWindowStore(redis, `gateway:${gateway.config.project}:ratelimit`), rateLimit),
                },
                { provide: core_1.APP_GUARD, useClass: rate_limit_guard_1.RateLimitGuard },
            ]
            : [];
        return {
            module: GatewayModule_1,
            imports: rateLimit ? [redis_1.RedisModule] : [],
            controllers: [gateway_controller_1.GatewayController],
            providers: [
                { provide: GATEWAY, useValue: gateway },
                { provide: gateway_1.GatewayHandler, useValue: gateway.handler },
                ...rateLimitProviders,
            ],
        };
    }
    async onApplicationShutdown() {
        this.gateway.discovery.close?.();
        await this.gateway.transport.close();
    }
};
exports.GatewayModule = GatewayModule;
exports.GatewayModule = GatewayModule = GatewayModule_1 = __decorate([
    (0, common_1.Module)({}),
    __param(0, (0, common_1.Inject)(GATEWAY)),
    __metadata("design:paramtypes", [Object])
], GatewayModule);
//# sourceMappingURL=gateway.module.js.map