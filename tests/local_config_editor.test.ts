import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseEnv } from 'dotenv';
import { simpleGit } from 'simple-git';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfigWithPath } from '../src/config/config.js';
import { openLocalConfigEditor } from '../src/config/local_config_editor.js';
import { DEFAULT_MODEL_POOLS } from '../src/domain/workflow/role.js';

const keyName = 'XC_WIZARD_TEST_PROVIDER_KEY';
const fakeKey = 'fixture value # quoted $sign';
const providerPath = ['llm', 'providers', 'demo'];
const keyReference = `\${${keyName}}`;
const originalConfig = [
  '# A human-authored note',
  'locale: en # Display language',
  'llm:',
  '  providers:',
  '    demo:',
  '      type: openai',
  `      api_key: ${keyReference} # Keep the reference`,
  '      base_url: https://example.invalid/v1',
  '      model: previous-model # Update this field only',
  '      connect_timeout_ms: 45000',
  '  pools:',
  ...DEFAULT_MODEL_POOLS.map((pool) => `    ${pool}: [demo]`),
  'agent: {}',
  '',
].join('\n');

let cwd: string;
let configPath: string;
let envPath: string;

beforeEach(async () => {
  cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-local-config-'));
  configPath = path.join(cwd, 'config.yaml');
  envPath = path.join(cwd, '.env');
  for (const name of [keyName, 'DOTENV_CONFIG_PATH', 'DOTENV_CONFIG_ENCODING', 'DOTENV_CONFIG_OVERRIDE',
    'DOTENV_CONFIG_DOTENV_KEY', 'DOTENV_KEY']) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(cwd, { recursive: true, force: true });
});

describe('local config editor', () => {
  it('keeps preparation in memory and initializes only a new local config file', async () => {
    const draft = await openLocalConfigEditor({ mode: 'init', cwd });
    expect(draft.configPath).toBe(configPath);
    expect(draft.envPath).toBe(envPath);
    expect(await fs.readdir(cwd)).toEqual([]);

    // Two prompts can open at the same time while the destination is still absent.
    const otherDraft = await openLocalConfigEditor({ mode: 'init', cwd });
    draft.document.set('locale', 'en');
    expect(await draft.save()).toBe(true);
    const created = await fs.readFile(configPath, 'utf8');
    expect((await loadConfigWithPath(configPath)).config.locale).toBe('en');
    expect(await fs.readdir(cwd)).toEqual(['config.yaml']);
    expect(await draft.save()).toBe(false);

    otherDraft.document.set('locale', 'zh');
    await expect(otherDraft.save()).rejects.toThrow();
    await expect(openLocalConfigEditor({ mode: 'init', cwd })).rejects.toThrow();
    expect(await fs.readFile(configPath, 'utf8')).toBe(created);
  });

  it('preserves comments, defaults and an existing API key reference when editing YAML', async () => {
    const rawEnv = `# Keep this file\n${keyName}=fixture-key\nUNCHANGED=unchanged\n`;
    await fs.writeFile(configPath, originalConfig);
    await fs.writeFile(envPath, rawEnv);

    const draft = await openLocalConfigEditor({ mode: 'edit', cwd });
    expect(draft.validate().missingEnv).not.toContain(keyName);
    expect(await draft.save()).toBe(false);
    expect(await fs.readFile(configPath, 'utf8')).toBe(originalConfig);

    draft.document.setIn([...providerPath, 'model'], 'replacement-model');
    expect(await draft.save()).toBe(true);
    const updated = await fs.readFile(configPath, 'utf8');
    expect(updated).toContain('# A human-authored note');
    expect(updated).toContain('# Display language');
    expect(updated).toContain(`${keyReference} # Keep the reference`);
    expect(updated).toContain('model: replacement-model # Update this field only');
    expect(updated).toContain('connect_timeout_ms: 45000');
    expect(updated).not.toContain('fixture-key');
    expect(await fs.readFile(envPath, 'utf8')).toBe(rawEnv);
  });

  it('writes only the chosen secret entry to the startup directory environment file', async () => {
    const settings = path.join(cwd, 'settings');
    await fs.mkdir(settings);
    const separateConfig = path.join(settings, 'project.yaml');
    await fs.writeFile(separateConfig, originalConfig);
    await fs.writeFile(envPath, `# Local credentials\n${keyName}=old-key # Keep this comment\nUNCHANGED="a # b"\n`);

    const draft = await openLocalConfigEditor({ mode: 'edit', configPath: 'settings/project.yaml', cwd });
    expect(draft.envPath).toBe(envPath);
    const changes = new Map([[keyName, fakeKey]]);
    expect(draft.validate(changes).missingEnv).not.toContain(keyName);
    expect(await draft.save(changes)).toBe(true);

    const updatedEnv = await fs.readFile(envPath, 'utf8');
    expect(parseEnv(updatedEnv)).toEqual({ [keyName]: fakeKey, UNCHANGED: 'a # b' });
    expect(updatedEnv).toContain('# Local credentials');
    expect(updatedEnv).toContain('# Keep this comment');
    expect(updatedEnv).toContain('UNCHANGED="a # b"');
    expect(await fs.readFile(separateConfig, 'utf8')).toBe(originalConfig);
    expect(await fs.readdir(settings)).toEqual(['project.yaml']);
    if (process.platform !== 'win32') expect((await fs.stat(envPath)).mode & 0o777).toBe(0o600);
  });

  it('rejects an invalid draft before writing its staged credential', async () => {
    await fs.writeFile(configPath, originalConfig);
    const draft = await openLocalConfigEditor({ mode: 'edit', cwd });
    draft.document.setIn(['llm', 'pools', DEFAULT_MODEL_POOLS[0]!], ['absent-provider']);
    const change = new Map([[keyName, fakeKey]]);
    const reason = await draft.save(change).then(() => undefined, (error: Error) => error.message);
    expect(reason).toContain('absent-provider');
    expect(reason).not.toContain(fakeKey);
    expect(await fs.readFile(configPath, 'utf8')).toBe(originalConfig);
    await expect(fs.stat(envPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('only saves credentials in ignored, untracked Git worktree files', async () => {
    const git = simpleGit(cwd);
    await git.init();
    await fs.writeFile(configPath, originalConfig);
    const updates = new Map([[keyName, fakeKey]]);
    const draft = await openLocalConfigEditor({ mode: 'edit', cwd });

    await expect(draft.save(updates)).rejects.toThrow(/ignored and untracked/u);
    await expect(fs.stat(envPath)).rejects.toMatchObject({ code: 'ENOENT' });

    await fs.writeFile(path.join(cwd, '.gitignore'), '/.env\n');
    await expect(draft.save(updates)).resolves.toBe(true);
    expect(parseEnv(await fs.readFile(envPath, 'utf8'))[keyName]).toBe(fakeKey);
    expect((await git.raw(['status', '--short', '--untracked-files=all'])).split('\n')).not.toContain('?? .env');

    await git.raw(['add', '-f', '--', '.env']);
    const tracked = await openLocalConfigEditor({ mode: 'edit', cwd });
    await expect(tracked.save(new Map([[keyName, 'should-not-be-written']]))).rejects.toThrow(/ignored and untracked/u);
    expect(parseEnv(await fs.readFile(envPath, 'utf8'))[keyName]).toBe(fakeKey);
  });

  it('rejects a credential destination that differs from a tracked path only in case', async () => {
    const git = simpleGit(cwd);
    await git.init();
    await git.addConfig('core.ignoreCase', 'true');
    const indexedPath = path.join(cwd, '.ENV');
    const indexedContents = `${keyName}=existing-fixture\n`;
    await fs.writeFile(indexedPath, indexedContents);
    await git.add('.ENV');
    await fs.writeFile(path.join(cwd, '.gitignore'), '/.env\n');

    const draft = await openLocalConfigEditor({ mode: 'init', cwd });
    await expect(draft.save(new Map([[keyName, fakeKey]]))).rejects.toThrow(/ignored and untracked/u);
    expect(await fs.readFile(indexedPath, 'utf8')).toBe(indexedContents);
    await expect(fs.stat(configPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['configuration', 'environment'] as const)('preserves both files when the %s changed externally', async (target) => {
    const initialEnv = `${keyName}=old-key\n`;
    await fs.writeFile(configPath, originalConfig);
    await fs.writeFile(envPath, initialEnv);
    const draft = await openLocalConfigEditor({ mode: 'edit', cwd });
    draft.document.setIn([...providerPath, 'model'], 'pending-model');
    const expectedConfig = target === 'configuration' ? `# Parallel change\n${originalConfig}` : originalConfig;
    const expectedEnv = target === 'environment' ? `${keyName}=external-key\n` : initialEnv;
    if (target === 'configuration') await fs.writeFile(configPath, expectedConfig);
    else await fs.writeFile(envPath, expectedEnv);

    await expect(draft.save(new Map([[keyName, fakeKey]]))).rejects.toThrow();
    expect(await fs.readFile(envPath, 'utf8')).toBe(expectedEnv);
    expect(await fs.readFile(configPath, 'utf8')).toBe(expectedConfig);
  });
});
