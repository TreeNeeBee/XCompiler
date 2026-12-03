import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execute = promisify(execFile);
const script = path.resolve(__dirname, '../../scripts/license-scan.mjs');

const nestedParser = 'node_modules/runtime-parser/node_modules/@fixture/nested-parser';

async function scanProductionLicenses(nestedLicense: string | undefined) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-license-scan-'));
  try {
    const scripts = path.join(root, 'scripts');
    await fs.mkdir(scripts);
    const cli = path.join(scripts, 'license-scan.mjs');
    await fs.copyFile(script, cli);
    await fs.writeFile(path.join(root, 'package-lock.json'), JSON.stringify({
      name: 'private-fixture',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'private-fixture',
          version: '1.0.0',
          dependencies: { 'runtime-parser': '2.3.4' },
          devDependencies: { 'developer-tool': '5.0.0' },
        },
        'node_modules/runtime-parser': {
          version: '2.3.4',
          license: 'MIT',
          dependencies: { '@fixture/nested-parser': '3.2.1' },
          optionalDependencies: { 'native-helper': '4.0.0' },
        },
        [nestedParser]: { version: '3.2.1', license: nestedLicense },
        'node_modules/native-helper': { version: '4.0.0', license: 'BSD-3-Clause', optional: true },
        'node_modules/developer-tool': { version: '5.0.0', license: 'UNLICENSED', dev: true },
      },
    }));
    return await execute(process.execPath, [cli], { cwd: root, timeout: 10_000 }).then(
      ({ stdout, stderr }) => ({ code: 0, output: `${stdout}\n${stderr}` }),
      (error: { code: unknown; stdout?: string; stderr?: string }) => ({
        code: error.code,
        output: `${error.stdout ?? ''}\n${error.stderr ?? ''}`,
      }),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe('production dependency license scan', () => {
  it('reports direct, nested, and optional dependencies while excluding the root and dev-only entries', async () => {
    const expression = 'MIT AND (Apache-2.0 OR BSD-3-Clause)';
    const { code, output } = await scanProductionLicenses(expression);

    expect(code, output).toBe(0);
    expect(output).toContain('runtime-parser@2.3.4');
    expect(output).toContain('node_modules/runtime-parser');
    expect(output).toContain('@fixture/nested-parser@3.2.1');
    expect(output).toContain(nestedParser);
    expect(output).toContain(expression);
    expect(output).toContain('native-helper@4.0.0');
    expect(output).toContain('node_modules/native-helper');
    expect(output).not.toContain('private-fixture');
    expect(output).not.toContain('developer-tool');
  });

  it.each([
    { name: 'a missing declaration', license: undefined },
    { name: 'a blank declaration', license: '  ' },
    { name: 'NOASSERTION', license: 'NOASSERTION' },
    { name: 'NONE', license: 'NONE' },
    { name: 'UNKNOWN', license: 'UNKNOWN' },
    { name: 'UNLICENSED', license: 'UNLICENSED' },
  ])('fails on $name in a transitive production dependency', async ({ license }) => {
    const { code, output } = await scanProductionLicenses(license);

    expect(code, output).toBe(1);
    expect(output).toContain('@fixture/nested-parser@3.2.1');
    expect(output).toContain(nestedParser);
    expect(output).not.toContain('developer-tool');
  });
});
