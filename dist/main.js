"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const node_fs_1 = require("node:fs");
const common_1 = require("@nestjs/common");
const create_app_1 = require("./create-app");
const gateway_1 = require("./gateway");
if ((0, node_fs_1.existsSync)('.env'))
    process.loadEnvFile('.env');
async function bootstrap() {
    const logger = new common_1.Logger('Gateway');
    let gateway;
    try {
        gateway = await (0, gateway_1.buildGateway)((0, gateway_1.loadConfig)(), {
            log: (message) => logger.log(message),
            warn: (message) => logger.warn(message),
            error: (message) => logger.error(message),
        });
    }
    catch (error) {
        logger.error(error.message);
        process.exit(1);
    }
    const { config, spec, unservedPatterns } = gateway;
    logger.log(`Project "${config.project}": ${spec.title} v${spec.version}, ${spec.routes.length} route(s)`);
    logger.log(`Discovery: registry ${config.discovery.url} (poll every ${config.discovery.pollIntervalMs}ms)`);
    if (unservedPatterns.length > 0) {
        logger.warn(`No instance registered for: ${unservedPatterns.join(', ')} (requests will get 503)`);
    }
    const app = await (0, create_app_1.createGatewayApp)(gateway);
    await app.listen(config.port, '0.0.0.0');
    logger.log(`Listening on http://localhost:${config.port}`);
}
void bootstrap();
//# sourceMappingURL=main.js.map