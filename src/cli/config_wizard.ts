import { checkbox, confirm, select } from '@inquirer/prompts';
import type { Command } from 'commander';
import type { Document } from 'yaml';
import { openLocalConfigEditor } from '../config/local_config_editor.js';
import { getLocale, LOCALES, type Locale } from '../i18n/index.js';
import { configureProvider } from './config_provider.js';
import { runCliAbortable } from './runtime_adapter.js';

const messages = {
  en: {
    description: 'Initialize or edit local XCompiler settings',
    initDescription: 'Create a local config.yaml from the shipped template',
    editDescription: 'Edit an existing local config.yaml',
    fileOption: 'path to the local configuration file (default: ./config.yaml)',
    needsTerminal: 'The config wizard requires an interactive terminal.',
    language: 'XCompiler language',
    chooseSection: 'What would you like to configure?',
    providers: 'Providers',
    pools: 'Model pools',
    sandboxes: 'Sandboxes',
    review: 'Review and save',
    cancel: 'Cancel',
    back: 'Back',
    chooseProvider: 'Choose a provider',
    addProvider: 'Add a provider',
    choosePool: 'Choose a model pool',
    fallbacks: 'Global fallback candidates (default role pools)',
    poolProviders: (pool: string) => `Candidates for ${pool}`,
    atLeastOne: 'Select at least one provider for this pool.',
    sandbox: (language: string) => `${language} sandbox`,
    subprocess: 'Local subprocess',
    keepDocker: 'Keep current Docker setting',
    configureSandbox: 'Choose a language',
    configPath: (file: string) => `Configuration file ${file}`,
    sections: (sections: string) => `Changes to save · ${sections}`,
    secrets: (file: string, names: string) => `API keys · ${names} will be saved locally in ${file}`,
    missingEnv: (names: string) => `Environment variables to set before use · ${names}`,
    save: 'Save these changes?',
    saved: (file: string) => `Saved ${file}. Use xcompiler doctor --config <file> to check connectivity.`,
    cancelled: 'Configuration changes discarded.',
    noChanges: 'No configuration changes.',
  },
  zh: {
    description: '初始化或编辑 XCompiler 本地配置',
    initDescription: '从发行版模板创建本地 config.yaml',
    editDescription: '编辑已有的本地 config.yaml',
    fileOption: '本地配置文件路径（默认 ./config.yaml）',
    needsTerminal: '配置向导需要在交互式终端中运行。',
    language: 'XCompiler 界面语言',
    chooseSection: '选择要配置的项目',
    providers: '模型服务',
    pools: '模型池',
    sandboxes: '沙盒',
    review: '预览并保存',
    cancel: '取消',
    back: '返回',
    chooseProvider: '选择 Provider',
    addProvider: '新增 Provider',
    choosePool: '选择模型池',
    fallbacks: '全局候选（适用于角色默认池）',
    poolProviders: (pool: string) => `${pool} 的候选模型`,
    atLeastOne: '请为这个池至少选择一个 Provider。',
    sandbox: (language: string) => `${language} 沙盒`,
    subprocess: '本地进程（subprocess）',
    keepDocker: '保留当前 Docker 配置',
    configureSandbox: '选择语言',
    configPath: (file: string) => `配置文件 ${file}`,
    sections: (sections: string) => `待保存的设置 · ${sections}`,
    secrets: (file: string, names: string) => `密钥仅写入本地 ${file} · ${names}`,
    missingEnv: (names: string) => `运行前请设置环境变量 · ${names}`,
    save: '保存这些修改吗？',
    saved: (file: string) => `已保存 ${file}。可用 xcompiler doctor --config <file> 检查连通性。`,
    cancelled: '已放弃本次配置修改。',
    noChanges: '配置没有变化。',
  },
};

type Messages = (typeof messages)[Locale];
type Editor = Awaited<ReturnType<typeof openLocalConfigEditor>>;
type Wizard = { editor: Editor; signal: AbortSignal; text: Messages; credentialUpdates: Map<string, string> };
const languages = ['python', 'typescript'] as const;
type SandboxLanguage = (typeof languages)[number];
const languageNames = { python: 'Python', typescript: 'TypeScript' };

export function registerConfigCommand(program: Command): void {
  const text = messages[getLocale()];
  const command = program.command('config').description(text.description);
  for (const mode of ['init', 'edit'] as const) {
    command.command(mode)
      .description(mode === 'init' ? text.initDescription : text.editDescription)
      .option('-c, --config <file>', text.fileOption)
      .action(async ({ config }: { config?: string }) => {
        await runCliAbortable(async (signal) => {
          try { await runWizard(mode, config, signal); }
          catch (error) { if (signal.aborted) signal.throwIfAborted(); throw error; }
        });
      });
  }
}

async function runWizard(mode: 'init' | 'edit', configPath: string | undefined, signal: AbortSignal): Promise<void> {
  const text = messages[getLocale()];
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(text.needsTerminal);
  const editor = await openLocalConfigEditor({ mode, configPath });
  const wizard: Wizard = { editor, signal, text, credentialUpdates: new Map() };
  const before = editor.document.toString();
  const sections = new Set<string>();
  if (mode === 'init') {
    await initialize(wizard);
    [text.language, text.providers, text.pools].forEach((section) => sections.add(section));
  } else if (!await edit(wizard, sections)) {
    console.log(text.cancelled);
    return;
  }
  dropUnreferencedKeys(wizard);
  if (mode === 'edit' && before === editor.document.toString() && wizard.credentialUpdates.size === 0) {
    console.log(text.noChanges);
    return;
  }
  const { missingEnv } = editor.validate(wizard.credentialUpdates);
  console.log(text.configPath(editor.configPath));
  console.log(text.sections([...sections].join(' · ')));
  if (sections.has(text.pools)) showPools(editor);
  if (wizard.credentialUpdates.size > 0) {
    console.log(text.secrets(editor.envPath, [...wizard.credentialUpdates.keys()].join(', ')));
  }
  if (missingEnv.length > 0) console.log(text.missingEnv(missingEnv.join(', ')));
  if (!await confirm({ message: text.save, default: false }, { signal })) {
    console.log(text.cancelled);
    return;
  }
  signal.throwIfAborted();
  console.log(await editor.save(wizard.credentialUpdates) ? text.saved(editor.configPath) : text.noChanges);
}

async function initialize(wizard: Wizard): Promise<void> {
  const { editor } = wizard;
  const templateProviders = providerNames(editor.document);
  await editLanguage(wizard);
  const provider = await editProvider(wizard, 'init');
  for (const name of templateProviders) {
    if (name !== provider) editor.document.deleteIn(['llm', 'providers', name]);
  }
  for (const { name } of editor.modelPools()) {
    editor.document.setIn(['llm', 'pools', name], [provider]);
  }
  if (stringList(read(editor.document, 'llm', 'fallbacks')).length > 0) {
    editor.document.setIn(['llm', 'fallbacks'], []);
  }
}

async function edit(wizard: Wizard, sections: Set<string>): Promise<boolean> {
  const { signal, text, editor, credentialUpdates } = wizard;
  const choices = [
    { name: text.providers, value: 'providers' },
    { name: text.pools, value: 'pools' },
    { name: text.language, value: 'language' },
    { name: text.sandboxes, value: 'sandboxes' },
    { name: text.review, value: 'review' },
    { name: text.cancel, value: 'cancel' },
  ] as const;
  while (true) {
    const section = await select({ message: text.chooseSection, choices }, { signal });
    if (section === 'review' || section === 'cancel') return section === 'review';
    const before = editor.document.toString();
    const previousUpdates = new Map(credentialUpdates);
    switch (section) {
      case 'providers': await chooseProvider(wizard); break;
      case 'pools': await editPool(wizard); break;
      case 'language': await editLanguage(wizard); break;
      case 'sandboxes': {
        const language = await select<SandboxLanguage | null>({ message: text.configureSandbox,
          choices: [...languages.map((value) => ({ value, name: languageNames[value] })), { name: text.back, value: null }],
        }, { signal });
        if (language) await chooseSandbox(wizard, language);
        break;
      }
    }
    if (editor.document.toString() !== before || [...credentialUpdates].some(([name, value]) => previousUpdates.get(name) !== value)) {
      sections.add(text[section]);
    }
  }
}

async function editLanguage({ editor, signal, text }: Wizard): Promise<void> {
  const previous = read(editor.document, 'locale');
  const locale = await select<Locale>({ message: text.language,
    default: LOCALES.find((code) => code === previous) ?? getLocale(),
    choices: LOCALES.map((code) => ({ name: code, value: code })),
  }, { signal });
  if (locale !== previous) editor.document.setIn(['locale'], locale);
}

async function chooseProvider(wizard: Wizard): Promise<void> {
  const { editor, signal, text } = wizard;
  const choice = await select<{ name?: string; back?: true }>({ message: text.chooseProvider,
    choices: [
      ...providerNames(editor.document).map((name) => ({ name, value: { name } })),
      { name: text.addProvider, value: {} },
      { name: text.back, value: { back: true } },
    ],
  }, { signal });
  if (!choice.back) await editProvider(wizard, 'edit', choice.name);
}

function editProvider(wizard: Wizard, mode: 'init' | 'edit', existingName?: string): Promise<string> {
  const { editor, credentialUpdates, signal } = wizard;
  return configureProvider({ document: editor.document, envPath: editor.envPath, mode,
    existingName, credentialUpdates, signal });
}

async function editPool({ editor, signal, text }: Wizard): Promise<void> {
  const { document } = editor;
  const pool = await select<{ pool?: string; back?: true }>({ message: text.choosePool,
    choices: [
      ...editor.modelPools().map(({ name, roles }) => ({ name, description: roles.join(', '), value: { pool: name } })),
      { name: text.fallbacks, value: {} },
      { name: text.back, value: { back: true } },
    ],
  }, { signal });
  if (pool.back) return;
  const key = pool.pool ? ['llm', 'pools', pool.pool] : ['llm', 'fallbacks'];
  const previous = stringList(read(document, ...key));
  const providers = providerNames(document);
  const ordered = [...new Set([...previous.filter((name) => providers.includes(name)), ...providers])];
  const candidates = await checkbox({ message: pool.pool ? text.poolProviders(pool.pool) : text.fallbacks,
    choices: ordered.map((name) => ({ name, value: name, checked: previous.includes(name) })),
    validate: (selected) => !pool.pool || selected.length > 0 || text.atLeastOne,
  }, { signal });
  if (JSON.stringify(previous) !== JSON.stringify(candidates) || pool.pool && !document.hasIn(key)) {
    document.setIn(key, candidates);
  }
}

async function chooseSandbox({ editor, signal, text }: Wizard, language: SandboxLanguage): Promise<void> {
  const path = ['agent', 'sandboxes', language, 'mode'];
  const current = read(editor.document, ...path);
  const choices = [{ name: text.subprocess, value: 'subprocess' },
    { name: 'Docker', value: 'docker', disabled: '(unsupport)' }];
  if (current === 'docker') choices.unshift({ name: text.keepDocker, value: 'keep' });
  const value = await select({ message: text.sandbox(languageNames[language]), choices }, { signal });
  if (value === 'subprocess' && current !== value) editor.document.setIn(path, value);
}

function showPools(editor: Editor): void {
  const { document } = editor;
  for (const { name, roles } of editor.modelPools()) {
    const candidates = stringList(read(document, 'llm', 'pools', name));
    console.log(`  ${name}${roles.length ? ` (${roles.join(', ')})` : ''} → ${candidates.join(', ') || '—'}`);
  }
  const fallback = stringList(read(document, 'llm', 'fallbacks'));
  if (fallback.length > 0) console.log(`  ${messages[getLocale()].fallbacks} → ${fallback.join(', ')}`);
}

function providerNames(document: Document): string[] {
  return Object.keys(record(read(document, 'llm', 'providers')));
}

function dropUnreferencedKeys({ editor, credentialUpdates }: Wizard): void {
  if (credentialUpdates.size === 0) return;
  const providers = Object.values(record(read(editor.document, 'llm', 'providers')));
  for (const name of credentialUpdates.keys()) {
    const reference = `\${${name}}`;
    if (!providers.some((provider) => {
      const key = record(provider).api_key;
      return typeof key === 'string' && key.includes(reference);
    })) credentialUpdates.delete(name);
  }
}

function read(document: Document, ...keys: string[]): unknown {
  return keys.reduce<unknown>((value, key) => record(value)[key], document.toJS());
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}
