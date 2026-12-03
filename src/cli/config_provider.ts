import { confirm, input, password, select } from '@inquirer/prompts';
import { isAlias, isMap, isScalar, type Document } from 'yaml';
import { ContextWindowSchema } from '../config/config.js';
import { ENV_VARIABLE_NAME } from '../config/local_config_editor.js';
import { getLocale } from '../i18n/index.js';

type Protocol = 'openai' | 'ollama';
type CredentialSource = 'keep' | 'reference' | 'enter' | 'none';

interface ConnectionPreset {
  alias: string;
  baseUrl?: string;
  envName: string;
  noAuthByDefault?: boolean;
}

const openaiPresets = [
  { name: 'OpenAI', value: { alias: 'openai', baseUrl: 'https://api.openai.com/v1', envName: 'OPENAI_API_KEY' } },
  { name: 'DeepSeek', value: { alias: 'deepseek', baseUrl: 'https://api.deepseek.com', envName: 'DEEPSEEK_API_KEY' } },
  { name: 'OpenRouter', value: { alias: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', envName: 'OPENROUTER_API_KEY' } },
] satisfies { name: string; value: ConnectionPreset }[];

const messages = {
  en: {
    protocol: 'API protocol', openai: 'OpenAI-compatible API', ollama: 'Ollama native API',
    service: 'Provider preset', custom: 'Custom OpenAI-compatible service', local: 'Local Ollama', remote: 'Remote Ollama',
    existing: 'Keep the current endpoint', alias: 'Provider name',
    invalidAlias: 'Use letters, digits, hyphens, or underscores, starting with a letter or digit.',
    aliasInUse: 'That provider name is already in use.', unsupportedAlias: 'This provider is a YAML alias. Edit its definition in the YAML file.',
    baseUrl: 'Base URL', existingBaseUrl: 'Base URL (leave blank to keep the current value)',
    invalidUrl: 'Enter an HTTP or HTTPS Base URL or an environment variable reference.',
    model: 'Model name', requiredModel: 'Enter a model name.', contextWindow: 'Context window (for example 128K or default)',
    invalidContext: 'Enter a valid context window, an environment variable reference, or default.',
    credentialSource: 'API key source', keepKey: 'Keep the current credential', enterKey: 'Enter a key in this terminal',
    referenceKey: 'Use an existing environment variable', noKey: 'No API key',
    envName: 'Environment variable name', invalidEnv: 'Use uppercase letters, digits, and underscores, starting with a letter or underscore.',
    replaceShared: (name: string) => `Replace ${name}? Other configured providers or pending changes reference it.`,
    secretPrompt: (file: string, name: string) => `API key (hidden, saved as ${name} only in your local file ${file} when you confirm)`,
    invalidSecret: 'Enter a non-empty API key on one line.',
    exportedEnv: 'An already exported shell variable normally takes precedence over this file.',
  },
  zh: {
    protocol: 'API 类型', openai: 'OpenAI 兼容 API', ollama: 'Ollama 原生 API',
    service: '服务预设', custom: '自定义 OpenAI 兼容服务', local: '本机 Ollama', remote: '远程 Ollama',
    existing: '保留当前服务地址', alias: 'Provider 名称',
    invalidAlias: '名称以字母或数字开头，只能包含字母、数字、短横线和下划线。',
    aliasInUse: '该 Provider 名称已存在。', unsupportedAlias: '此 Provider 使用 YAML 别名，请在 YAML 文件里修改它的定义。',
    baseUrl: 'Base URL', existingBaseUrl: 'Base URL（留空保留当前值）',
    invalidUrl: '请输入 HTTP 或 HTTPS Base URL，或使用环境变量引用。',
    model: '模型名称', requiredModel: '请输入模型名称。', contextWindow: '上下文窗口（例如 128K，或输入 default 恢复默认值）',
    invalidContext: '请输入有效的上下文窗口、环境变量引用或 default。',
    credentialSource: 'API Key 来源', keepKey: '保留当前密钥设置', enterKey: '在终端输入密钥',
    referenceKey: '引用已有环境变量', noKey: '无 API Key',
    envName: '环境变量名', invalidEnv: '变量名以大写字母或下划线开头，只能包含大写字母、数字和下划线。',
    replaceShared: (name: string) => `替换 ${name}？其他已配置的 Provider 或待保存的改动引用了它。`,
    secretPrompt: (file: string, name: string) => `API Key（隐藏输入，确认后仅以 ${name} 写入本地文件 ${file}）`,
    invalidSecret: '请输入单行、非空的 API Key。',
    exportedEnv: '已经导出的同名 shell 变量通常优先于该文件。',
  },
};

type ProviderMessages = (typeof messages)[keyof typeof messages];
const providerMapPath = ['llm', 'providers'];
const envReference = /^\$\{([A-Z_][A-Z0-9_]*)\}$/u;

interface ConfigureProviderOptions {
  document: Document;
  envPath: string;
  mode: 'init' | 'edit';
  existingName?: string;
  credentialUpdates: Map<string, string>;
  signal: AbortSignal;
}

export async function configureProvider(options: ConfigureProviderOptions): Promise<string> {
  const { document, mode, existingName, signal } = options;
  const text = messages[getLocale()];
  const existingPath = existingName === undefined ? undefined : [...providerMapPath, existingName];
  if (existingPath && isAlias(document.getIn(existingPath, true))) throw new Error(text.unsupportedAlias);
  const current = (field: string): unknown => {
    const node = existingPath && document.getIn([...existingPath, field], true);
    if (isAlias(node)) {
      const target = node.resolve(document);
      return isScalar(target) ? target.value : undefined;
    }
    return isScalar(node) ? node.value : undefined;
  };

  const type = await select<Protocol>({
    message: text.protocol,
    choices: [{ name: text.openai, value: 'openai' }, { name: text.ollama, value: 'ollama' }],
    default: current('type') === 'ollama' ? 'ollama' : 'openai',
  }, { signal });

  const choices: Array<{ name: string; value: ConnectionPreset }> = type === 'openai' ? [
    ...openaiPresets,
    { name: text.custom, value: { alias: 'custom', envName: 'CUSTOM_API_KEY', noAuthByDefault: true } },
  ] : [
    { name: text.local, value: { alias: 'ollama', baseUrl: 'http://localhost:11434', envName: 'OLLAMA_API_KEY', noAuthByDefault: true } },
    { name: text.remote, value: { alias: 'ollama', envName: 'OLLAMA_API_KEY', noAuthByDefault: true } },
  ];
  const activeKey = current('api_key');
  const currentEnvName = typeof activeKey === 'string' ? envReference.exec(activeKey)?.[1] : undefined;
  const keepEndpoint = existingName !== undefined && type === current('type');
  if (keepEndpoint) choices.unshift({ name: text.existing, value: {
    alias: existingName, envName: currentEnvName ?? providerKeyName(existingName),
    noAuthByDefault: !activeKey,
  } });
  const preset = await select({ message: text.service, choices }, { signal });
  const keepCurrentEndpoint = keepEndpoint && preset === choices[0]!.value;

  const name = existingName ?? (await input({
    message: text.alias,
    default: preset.alias,
    validate: (value) => {
      const alias = value.trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(alias)) return text.invalidAlias;
      return mode === 'init' || !document.hasIn([...providerMapPath, alias]) || text.aliasInUse;
    },
  }, { signal })).trim();
  const previousUrl = current('base_url');
  // Configs may embed credentials in an old URL. Keep that address on blank input without echoing it.
  const visibleUrl = typeof previousUrl === 'string' && isDisplayableUrl(previousUrl) ? previousUrl : undefined;
  const enteredUrl = (await input({
    message: keepCurrentEndpoint ? text.existingBaseUrl : text.baseUrl,
    default: keepCurrentEndpoint ? visibleUrl : preset.baseUrl,
    validate: (value) => (keepCurrentEndpoint && value.trim() === '') || isHttpAddress(value.trim()) || text.invalidUrl,
  }, { signal })).trim();
  const baseUrl = keepCurrentEndpoint && !enteredUrl ? previousUrl : enteredUrl;
  const beforeModel = current('model');
  const model = (await input({
    message: text.model,
    default: beforeModel === undefined ? undefined : String(beforeModel),
    validate: (value) => Boolean(value.trim()) || text.requiredModel,
  }, { signal })).trim();
  const beforeContext = current('context_window');
  const contextWindow = (await input({
    message: text.contextWindow,
    default: beforeContext == null ? undefined : String(beforeContext),
    validate: (value) => {
      const entry = value.trim();
      return entry === 'default' || envReference.test(entry) || ContextWindowSchema.safeParse(entry).success || text.invalidContext;
    },
  }, { signal })).trim();
  // A different service address requires a fresh credential choice so changing a preset cannot
  // silently reuse another service's token.
  const mayKeepKey = type === current('type') && baseUrl === previousUrl;
  const credential = await configureCredential(options, text, name, preset, activeKey, mayKeepKey, currentEnvName);

  const providerPath = [...providerMapPath, name];
  if (mode === 'init' || !existingPath) {
    document.setIn(providerPath, {
      type,
      ...(credential ? { api_key: credential } : {}),
      base_url: baseUrl,
      model,
      ...(contextWindow && contextWindow !== 'default' ? { context_window: contextWindow } : {}),
    });
    return name;
  }
  if (type !== current('type')) document.setIn([...providerPath, 'type'], type);
  if (baseUrl !== previousUrl) document.setIn([...providerPath, 'base_url'], baseUrl);
  if (beforeModel === undefined || model !== String(beforeModel)) document.setIn([...providerPath, 'model'], model);
  if (contextWindow === 'default') document.deleteIn([...providerPath, 'context_window']);
  else if (contextWindow && contextWindow !== String(beforeContext ?? '')) {
    document.setIn([...providerPath, 'context_window'], contextWindow);
  }
  if (credential === null) document.deleteIn([...providerPath, 'api_key']);
  else if (credential !== undefined && credential !== activeKey) document.setIn([...providerPath, 'api_key'], credential);
  return name;
}

function isHttpAddress(value: string): boolean {
  if (envReference.test(value)) return true;
  if (!/^https?:\/\//iu.test(value)) return false;
  try {
    const url = new URL(value.replace(/\$\{[A-Z0-9_]+\}/gu, 'env-value'));
    return Boolean(url.hostname);
  } catch {
    return false;
  }
}

function isDisplayableUrl(value: string): boolean {
  if (envReference.test(value)) return true;
  try {
    const url = new URL(value.replace(/\$\{[A-Z0-9_]+\}/gu, 'env-value'));
    return !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function providerKeyName(provider: string): string {
  const name = provider.toUpperCase().replace(/[^A-Z0-9_]/gu, '_');
  return `${/^[0-9]/u.test(name) ? '_' : ''}${name}_API_KEY`;
}

/** undefined keeps an existing YAML node intact, null removes the credential. */
async function configureCredential(
  options: ConfigureProviderOptions,
  text: ProviderMessages,
  provider: string,
  preset: ConnectionPreset,
  activeKey: unknown,
  mayKeepKey: boolean,
  currentEnvName?: string,
): Promise<string | undefined | null> {
  const { document, envPath, existingName, credentialUpdates, signal } = options;
  const choices: Array<{ name: string; value: CredentialSource }> = [
    { name: text.referenceKey, value: 'reference' }, { name: text.enterKey, value: 'enter' }, { name: text.noKey, value: 'none' },
  ];
  if (existingName !== undefined && mayKeepKey) choices.unshift({ name: text.keepKey, value: 'keep' });
  const defaultSource = existingName !== undefined && mayKeepKey && document.hasIn([...providerMapPath, existingName, 'api_key'])
    ? 'keep' : preset.noAuthByDefault ? 'none' : 'reference';
  while (true) {
    const source = await select({ message: text.credentialSource, choices, default: defaultSource }, { signal });
    if (source === 'keep') return undefined;
    if (source === 'none') return activeKey === undefined ? undefined : null;
    if (source === 'reference') {
      const name = (await input({
        message: text.envName,
        default: (mayKeepKey ? currentEnvName : undefined) ?? preset.envName,
        validate: (value) => ENV_VARIABLE_NAME.test(value.trim()) || text.invalidEnv,
      }, { signal })).trim();
      return `\${${name}}`;
    }

    const name = providerKeyName(provider);
    const reference = `\${${name}}`;
    const shared = options.mode === 'edit' && usedByAnotherProvider(document, provider, reference);
    if (credentialUpdates.has(name) || shared) {
      if (!await confirm({ message: text.replaceShared(name), default: false }, { signal })) continue;
    }
    const message = [text.secretPrompt(envPath, name), process.env[name] ? text.exportedEnv : ''].filter(Boolean).join('\n');
    const value = await password({
      message,
      mask: true,
      validate: (value) => (Boolean(value.trim()) && !/[\r\n\0]/u.test(value)) || text.invalidSecret,
    }, { signal });
    credentialUpdates.set(name, value);
    return reference;
  }
}

function usedByAnotherProvider(document: Document, provider: string, reference: string): boolean {
  const providers = document.getIn(providerMapPath, true);
  if (!isMap(providers)) return false;
  return providers.items.some(({ key }) => {
    if (!isScalar(key) || typeof key.value !== 'string' || key.value === provider) return false;
    const credential = document.getIn([...providerMapPath, key.value, 'api_key']);
    return typeof credential === 'string' && credential.includes(reference);
  });
}
