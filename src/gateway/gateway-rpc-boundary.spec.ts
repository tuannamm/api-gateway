import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const APP_ROOT = path.resolve(__dirname, '../..');

function collectTsFiles(dir: string): string[] {
  const result: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      result.push(fullPath);
    }
  }
  return result;
}

describe('gateway-rpc import boundary', () => {
  it('removes legacy src/gateway/contracts.ts and never imports @lib-infrastructure/gateway-rpc/worker', () => {
    expect(fs.existsSync(path.join(APP_ROOT, 'src/gateway/contracts.ts'))).toBe(false);

    const files = [
      ...collectTsFiles(path.join(APP_ROOT, 'src')),
      ...collectTsFiles(path.join(APP_ROOT, 'test')),
    ].filter((file) => !file.endsWith('gateway-rpc-boundary.spec.ts'));

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      expect({ file, workerImport: content.includes('@lib-infrastructure/gateway-rpc/worker') }).toEqual({
        file,
        workerImport: false,
      });
      expect({ file, legacyContracts: /from ['"]\.{1,2}\/.*contracts['"]/.test(content) }).toEqual({
        file,
        legacyContracts: false,
      });
    }
  });

  it('imports @lib-infrastructure/gateway-rpc root entry without loading NestJS or class-validator/transformer', () => {
    const script = [
      "require('ts-node/register/transpile-only');",
      "const rpc = require('../lib-infrastructure/libs/gateway-rpc/src/index.ts');",
      "if (typeof rpc.buildGatewayData !== 'function' || typeof rpc.findSpecNameIssues !== 'function') {",
      "  throw new Error('Missing expected root exports');",
      '}',
      'const loaded = Object.keys(require.cache);',
      'const forbidden = loaded.filter((id) => /(@nestjs|class-validator|class-transformer)/.test(id));',
      'if (forbidden.length > 0) throw new Error("Loaded forbidden modules: " + forbidden.join(", "));',
    ].join('\n');

    expect(() =>
      execFileSync(process.execPath, ['-e', script], {
        cwd: APP_ROOT,
        stdio: 'pipe',
      }),
    ).not.toThrow();
  });
});
