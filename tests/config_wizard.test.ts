import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkbox, confirm, input, password, select } from '@inquirer/prompts';
import { Command } from 'commander';
import { parse as parseEnv } from 'dotenv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { registerConfigCommand } from '../src/cli/config_wizard.js';
import { DEFAULT_MODEL_POOLS } from '../src/domain/workflow/role.js';
import { setLocale } from '../src/i18n/index.js';

vi.mock('@inquirer/prompts', () => ({ checkbox: vi.fn(), confirm: vi.fn(), editor: vi.fn(), input: vi.fn(),
  password: vi.fn(), select: vi.fn() }));

let cwd: string;
let configPath: string;
let envPath: string;
const terminals = [process.stdin, process.stdout];
const terminalDescriptors = terminals.map((terminal) => Object.getOwnPropertyDescriptor(terminal, 'isTTY'));

beforeEach(async () => {
  cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-wizard-'));
  configPath = path.join(cwd, 'settings.yaml');
  envPath = path.join(cwd, '.env');
  setLocale('en');
  vi.stubEnv('DOTENV_CONFIG_PATH', envPath);
  vi.stubEnv('DOTENV_CONFIG_DOTENV_KEY', undefined);
  vi.stubEnv('DOTENV_KEY', undefined);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const terminal of terminals) Object.defineProperty(terminal, 'isTTY', { value: true, configurable: true });
});

afterEach(async () => {
  terminals.forEach((terminal, index) => {
    const original = terminalDescriptors[index];
    if (original) Object.defineProperty(terminal, 'isTTY', original);
    else Reflect.deleteProperty(terminal, 'isTTY');
  });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  await fs.rm(cwd, { recursive: true, force: true });
});

function chooseNext(...names: string[]): void {
  for (const name of names) {
    vi.mocked(select).mockImplementationOnce(async ({ choices }) => {
      const choice = choices.find((entry) => typeof entry === 'object' && entry !== null &&
        'name' in entry && entry.name === name);
      if (typeof choice !== 'object' || choice === null || !('value' in choice)) {
        throw new Error(`Expected selectable option ${name}`);
      }
      expect('disabled' in choice ? choice.disabled : undefined).toBeFalsy();
      return choice.value;
    });
  }
}

async function runWizard(mode: 'init' | 'edit'): Promise<void> {
  const program = new Command();
  registerConfigCommand(program);
  await program.parseAsync(['config', mode, '-c', configPath], { from: 'user' });
}

describe('local configuration wizard choices', () => {
  it.each([
    { provider: 'Team-Model', keyName: 'TEAM_MODEL_API_KEY' },
    { provider: '2nd-model', keyName: '_2ND_MODEL_API_KEY' },
    { provider: 'openrouter', keyName: 'OPENROUTER_API_KEY' },
  ])('initializes every default model pool for $provider and saves its generated key only in .env', async ({ provider, keyName }) => {
    vi.stubEnv(keyName, undefined);
    chooseNext('en', 'OpenAI-compatible API', 'OpenRouter', 'Enter a key in this terminal');
    for (const answer of [provider, 'https://openrouter.ai/api/v1', 'test-model', 'default']) {
      vi.mocked(input).mockResolvedValueOnce(answer);
    }
    const fixtureKey = 'fixture-credential-123';
    vi.mocked(password).mockResolvedValueOnce(fixtureKey);
    vi.mocked(confirm).mockImplementationOnce(async ({ message }) => {
      expect(message).toBe('Save these changes?');
      // Prompting and preview cannot publish either file before confirmation.
      expect(await fs.readdir(cwd)).toEqual([]);
      return true;
    });
    await runWizard('init');

    expect(select).toHaveBeenCalledTimes(4);
    expect(confirm).toHaveBeenCalledTimes(1);
    const promptedFields = vi.mocked(input).mock.calls.map(([options]) => options.message);
    expect(promptedFields).toContain('Model name');
    expect(promptedFields).not.toContain('Environment variable name');
    expect(vi.mocked(password).mock.calls[0]?.[0]).toMatchObject({ mask: true });
    expect(vi.mocked(password).mock.calls[0]?.[0].message).toContain(envPath);
    expect(vi.mocked(password).mock.calls[0]?.[0].message).toContain(keyName);
    const raw = await fs.readFile(configPath, 'utf8');
    expect(raw).not.toContain(fixtureKey);
    const config = YAML.parse(raw);
    expect(config.locale).toBe('en');
    expect(config).toMatchObject({ llm: {
      providers: { [provider]: { model: 'test-model', type: 'openai', api_key: `\${${keyName}}` } },
      pools: Object.fromEntries(DEFAULT_MODEL_POOLS.map((name) => [name, [provider]])),
    } });
    expect(Object.keys(config.llm.providers)).toEqual([provider]);
    expect(parseEnv(await fs.readFile(envPath, 'utf8'))).toEqual({ [keyName]: fixtureKey });
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain(fixtureKey);
  });

  it('prompts for a variable name when referencing a key from the environment', async () => {
    setLocale('zh');
    vi.stubEnv('XC_WIZARD_REFERENCE_API_KEY', 'fixture-environment-key');
    chooseNext('zh', 'OpenAI 兼容 API', 'DeepSeek', '引用已有环境变量');
    for (const answer of ['team', 'https://api.deepseek.com', 'test-model', 'default', 'XC_WIZARD_REFERENCE_API_KEY']) {
      vi.mocked(input).mockResolvedValueOnce(answer);
    }
    vi.mocked(confirm).mockResolvedValueOnce(true);
    await runWizard('init');

    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: '保存这些修改吗？' }), expect.anything());
    expect(vi.mocked(input).mock.calls.map(([options]) => options.message)).toContain('模型名称');
    expect(input).toHaveBeenCalledWith(expect.objectContaining({ message: '环境变量名', default: 'DEEPSEEK_API_KEY' }),
      expect.anything());
    expect(password).not.toHaveBeenCalled();
    const raw = await fs.readFile(configPath, 'utf8');
    const config = YAML.parse(raw);
    const template = YAML.parse(await fs.readFile(new URL('../config.example.yaml', import.meta.url), 'utf8'));
    expect(config.locale).toBe('zh');
    expect(config.llm.providers.team.api_key).toBe('${XC_WIZARD_REFERENCE_API_KEY}');
    expect(config.agent.sandboxes).toEqual(template.agent.sandboxes);
    expect(raw).not.toContain('fixture-environment-key');
    expect(await fs.readdir(cwd)).toEqual(['settings.yaml']);
  });

  it('edits the language using two-letter codes and defaults to the currently configured code', async () => {
    const config = { locale: 'zh', llm: { providers: { main: { type: 'openai', model: 'base' } },
      pools: Object.fromEntries(DEFAULT_MODEL_POOLS.map((name) => [name, ['main']])) }, agent: {} };
    await fs.writeFile(configPath, YAML.stringify(config));
    chooseNext('XCompiler language');
    vi.mocked(select).mockImplementationOnce(async ({ choices, default: defaultChoice }) => {
      expect(defaultChoice).toBe('zh');
      expect(choices).toHaveLength(2);
      expect(choices).toEqual(expect.arrayContaining([{ name: 'en', value: 'en' }, { name: 'zh', value: 'zh' }]));
      return 'en';
    });
    chooseNext('Review and save');
    vi.mocked(confirm).mockResolvedValueOnce(true);
    await runWizard('edit');

    expect(YAML.parse(await fs.readFile(configPath, 'utf8'))).toEqual({ ...config, locale: 'en' });
  });

  it('returns to credential source selection when replacement of a shared key is declined', async () => {
    const existingEnv = 'MAIN_API_KEY=fixture-shared-key\n';
    await fs.writeFile(envPath, existingEnv);
    const config = { llm: { providers: {
      main: { type: 'openai', base_url: 'https://api.deepseek.com', model: 'base' },
      backup: { type: 'openai', model: 'backup-model', api_key: '${MAIN_API_KEY}' },
    }, pools: Object.fromEntries(DEFAULT_MODEL_POOLS.map((name) => [name, ['main']])) }, agent: {} };
    await fs.writeFile(configPath, YAML.stringify(config));
    chooseNext('Providers', 'main', 'OpenAI-compatible API', 'Keep the current endpoint',
      'Enter a key in this terminal', 'No API key', 'Review and save');
    for (const answer of ['', 'updated-model', 'default']) vi.mocked(input).mockResolvedValueOnce(answer);
    vi.mocked(confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await runWizard('edit');

    expect(confirm).toHaveBeenNthCalledWith(1,
      expect.objectContaining({ message: expect.stringContaining('Replace MAIN_API_KEY?') }), expect.anything());
    expect(password).not.toHaveBeenCalled();
    const updated = YAML.parse(await fs.readFile(configPath, 'utf8'));
    expect(updated.llm.providers).toEqual({ ...config.llm.providers,
      main: { ...config.llm.providers.main, model: 'updated-model' },
    });
    expect(await fs.readFile(envPath, 'utf8')).toBe(existingEnv);
  });

  it('keeps existing Docker mode while changing memberships only in the selected model pool', async () => {
    const config = { llm: { providers: { main: { type: 'openai', model: 'base' }, backup: { type: 'ollama', model: 'other' } },
      pools: Object.fromEntries(DEFAULT_MODEL_POOLS.map((name) => [name, ['main']])) },
    agent: { sandboxes: { python: { mode: 'docker' }, typescript: { mode: 'subprocess' } } } };
    await fs.writeFile(configPath, YAML.stringify(config));
    const pool = DEFAULT_MODEL_POOLS[0]!;
    chooseNext('Model pools', pool, 'Sandboxes', 'Python');
    vi.mocked(select).mockImplementationOnce(async ({ choices }) => {
      expect(choices).toContainEqual({ name: 'Docker', value: 'docker', disabled: '(unsupport)' });
      return (choices.find((entry) => typeof entry === 'object' && entry !== null &&
        'name' in entry && entry.name === 'Keep current Docker setting') as { value: string }).value;
    });
    chooseNext('Review and save');
    vi.mocked(checkbox).mockResolvedValueOnce(['main', 'backup']);
    vi.mocked(confirm).mockResolvedValueOnce(true);
    await runWizard('edit');

    expect(YAML.parse(await fs.readFile(configPath, 'utf8'))).toEqual({ ...config, llm: {
      ...config.llm, pools: { ...config.llm.pools, [pool]: ['main', 'backup'] },
    } });
    expect(await fs.readdir(cwd)).toEqual(['settings.yaml']);
  });
});
