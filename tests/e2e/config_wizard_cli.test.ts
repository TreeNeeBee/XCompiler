import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const entry = fileURLToPath(new URL('../../src/cli/xcompiler.ts', import.meta.url));
const template = fileURLToPath(new URL('../../config.example.yaml', import.meta.url));
let cwd: string;

beforeEach(async () => { cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-config-cli-')); });
afterEach(async () => { await fs.rm(cwd, { recursive: true, force: true }); });

function cli(...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), entry, '--lang', 'en', ...args], {
      cwd, env: { ...process.env, DOTENV_CONFIG_PATH: path.join(cwd, '.env') },
      stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.timeout(10_000),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('config wizard CLI command', () => {
  it('shows both operations and the explicit config option in help', async () => {
    const group = await cli('config', '--help');
    expect(group.code, group.stderr).toBe(0);
    expect(group.stdout).toMatch(/^\s+init\b/mu);
    expect(group.stdout).toMatch(/^\s+edit\b/mu);
    for (const operation of ['init', 'edit']) {
      const help = await cli('config', operation, '--help');
      expect(help.code, help.stderr).toBe(0);
      expect(help.stdout).toContain('--config <file>');
    }
    expect(await fs.readdir(cwd)).toEqual([]);
  });

  it.each(['init', 'edit'])('rejects non-interactive %s without changing local files', async (operation) => {
    const configPath = path.join(cwd, 'custom-config.yaml');
    const current = await fs.readFile(template, 'utf8');
    if (operation === 'edit') await fs.writeFile(configPath, current);

    const result = await cli('config', operation, '--config', configPath);
    expect(result.code).not.toBe(0);
    expect(result.stderr || result.stdout).toMatch(/interactive terminal|TTY/iu);
    expect(await fs.readdir(cwd)).toEqual(operation === 'edit' ? ['custom-config.yaml'] : []);
    if (operation === 'edit') expect(await fs.readFile(configPath, 'utf8')).toBe(current);
  });
});
