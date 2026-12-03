import { LocaleSchema } from '../domain/locale.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import 'dotenv/config';
import { xcEnv } from './env.js';
import { RuleEmbeddingBaseUrlSchema, RuleIdentityStringSchema } from './rule_embedding.js';
import { DEFAULT_MODEL_POOLS } from '../domain/workflow/role.js';
import {
  CONFIGURABLE_RULE_SELECTION_STRATEGIES, RULE_SELECTION_STRATEGIES, RuleRetrievalProfileSchema,
  type RunnableRuleSelectionStrategy,
} from '../domain/rules/selection.js';
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from '../llm/window.js';
import { DEFAULT_PROVIDER_RETRY } from '../llm/retry.js';
import { XCOMPILER_VERSION } from '../version.js';

const ProviderStringScalarSchema = z.union([z.string(), z.number(), z.boolean()]);
const OptionalProviderStringSchema = ProviderStringScalarSchema.nullish().transform((v) =>
  v == null ? '' : String(v),
);
const RequiredProviderStringSchema = ProviderStringScalarSchema.transform((v) => String(v)).pipe(
  z.string().min(1),
);
const ProviderAccessTypeSchema = z.enum(['openai', 'ollama']);
const JsonResponseFormatSchema = z.enum(['json_object', 'json_schema', 'none']);
const ProviderTagsSchema = z.array(z.string().min(1)).optional().transform((tags) =>
  tags?.map((tag) => tag.trim().toLowerCase()).filter(Boolean),
);
export const ContextWindowSchema = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return value;
  const normalized = value.trim();
  if (!normalized) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/iu.exec(normalized);
  if (!match) return value;
  const amount = Number(match[1]);
  const multiplier = match[2]?.toLowerCase() === 'm'
    ? 1024 * 1024
    : match[2]?.toLowerCase() === 'k'
      ? 1024
      : 1;
  return Math.floor(amount * multiplier);
}, z.number().int().positive().default(DEFAULT_CONTEXT_WINDOW_TOKENS));

/**
 * A wait expressed as milliseconds, or as a duration string such as `32s` / `500ms`.
 *
 * Rate-limit budgets read naturally in seconds, and the surrounding timeout fields are already
 * plain milliseconds; accepting both keeps one spelling from forcing the other.
 */
const DurationMsSchema = z.preprocess((value) => {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return value;
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*(ms|s|m)?\s*$/iu.exec(value);
  if (!match) return value;
  const amount = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  const multiplier = unit === 's' ? 1000 : unit === 'm' ? 60_000 : 1;
  return Math.floor(amount * multiplier);
}, z.number().int().nonnegative());

/**
 * How a provider waits before retrying a request it was rate limited on.
 *
 * A 429 says "not now", not "not ever", and switching providers does not answer it: an account
 * limited on one route is usually limited on the others too, so a chain that only switches burns
 * every candidate and fails the whole run over a wait of a few seconds.
 */
const ProviderRetrySchema = z.object({
  /** Retries after the first attempt. 0 disables retrying a rate-limited request. */
  max_retries: z.number().int().nonnegative().default(DEFAULT_PROVIDER_RETRY.max_retries),
  /** Ceiling for one wait. Exponential growth stops here; a provider's own retry-after is capped by it too. */
  max_delay: DurationMsSchema.default(DEFAULT_PROVIDER_RETRY.max_delay),
  /**
   * Whether concurrent callers spread their retries out.
   * - random: half the computed delay plus a random share of the other half, so a chain that was
   *   limited together does not return in lockstep and trip the same limit again.
   * - none: the computed delay exactly, for reproducible runs.
   */
  jitter: z.enum(['random', 'none']).default(DEFAULT_PROVIDER_RETRY.jitter),
}).default(DEFAULT_PROVIDER_RETRY);

const ProviderSchema = z.object({
  /**
   * Transport/API family used by this provider.
   *  - openai: OpenAI-compatible /v1/chat/completions endpoint, including OpenRouter, vLLM, mlx-server.
   *  - ollama: native Ollama /api/chat endpoint.
   */
  type: ProviderAccessTypeSchema,
  api_key: OptionalProviderStringSchema,
  base_url: OptionalProviderStringSchema,
  model: RequiredProviderStringSchema,
  /** Model input+output context capacity. Empty or omitted values default to 128K tokens. */
  context_window: ContextWindowSchema,
  /**
   * Provider labels used by runtime policy.
   * - cluster: aggregated/route provider such as OpenRouter free routes. These are
   *   useful backups but should start below dedicated providers in score ranking.
   */
  tags: ProviderTagsSchema,
  /** 非流式总超时；流式请求仅在首个内容 token 前生效。默认 15 分钟。0 = 不限制。 */
  request_timeout_ms: z.number().int().nonnegative().optional(),
  /** OpenAI-compatible DNS/TCP/TLS 建连超时（毫秒）。默认 60 秒。0 = 不限制。 */
  connect_timeout_ms: z.number().int().nonnegative().optional(),
  /**
   * 内核在连接静默多久后开始发 TCP 探活包（毫秒）。默认 30 秒。0 = 关闭。
   *
   * 检测的是路径而非进度：断网留下的 socket 收不到 RST/FIN，应用层无从察觉，只有探活能把它变成
   * 连接错误。不需要 provider 做任何配合 —— 对端内核会回应探活，哪怕它的模型还在推理。
   */
  tcp_keepalive_ms: z.number().int().nonnegative().optional(),
  /** 收到首个 token 后的流式空闲超时（毫秒）。默认值由 transport 决定。0 = 不限制。 */
  stream_idle_timeout_ms: z.number().int().nonnegative().optional(),
  /** 等待首个流式 token 的超时（毫秒）。默认 5 分钟。0 = 不限制。 */
  stream_first_token_timeout_ms: z.number().int().nonnegative().optional(),
  /**
   * 流式请求等待响应头的超时（毫秒）。默认 30 秒。0 = 不限制。仅对流式生效。
   *
   * 流式服务端先写响应头、再开始思考，所以「头没来」是连接问题（秒级），「头来了但 token 慢」是
   * 模型问题（分钟级）。这两件事此前共用同一个 5 分钟预算，死掉的端点和正在作答的模型无从区分。
   */
  stream_headers_timeout_ms: z.number().int().nonnegative().optional(),
  /** 流式异常保护阈值。真实有效输出不会因长度本身被截断；0 = 关闭该阈值。 */
  max_output_chars: z.number().int().nonnegative().optional(),
  /**
   * OpenAI-compatible structured JSON response format.
   * Some providers (for example selected OpenRouter routes) do not support
   * `json_object` but do support `json_schema`.
   */
  json_response_format: JsonResponseFormatSchema.optional(),
  /** Exponential backoff for rate-limited (HTTP 429) requests. */
  retry: ProviderRetrySchema,
  /** Ollama thinking 模型是否启用长思考；弱服务器上的结构化任务可设为 false。 */
  think: z.boolean().optional(),
});

export const SANDBOX_MODES = ['subprocess', 'docker'] as const;
export const SANDBOX_NETWORK_POLICIES = ['off', 'download-only', 'full'] as const;
const SandboxModeSchema = z.enum(SANDBOX_MODES);

const SandboxLimitsSchema = z
  .object({
    cpu: z.number().positive().default(1),
    memory_mb: z.number().int().positive().default(1024),
    wall_seconds: z.number().int().positive().default(60),
    /**
     * Sandbox network policy.
     *  - `off`            — no network at all (`docker --network none`).
     *  - `download-only`  — outbound traffic allowed, no inbound port publishing.
     *  - `full`           — outbound + every port in `expose_ports` is published
     *                       to `127.0.0.1` so host-side tests can reach the app.
     */
    network: z.enum(SANDBOX_NETWORK_POLICIES).default('download-only'),
    /** Container ports to publish to 127.0.0.1 when `network=full`. */
    expose_ports: z.array(z.number().int().min(1).max(65535)).default([]),
  })
  .default({
    cpu: 1,
    memory_mb: 1024,
    wall_seconds: 60,
    network: 'download-only',
    expose_ports: [],
  });

const LocalSandboxSchema = z
  .object({
    sandbox_dir: z.string().min(1).optional(),
    python_bin: z.string().min(1).optional(),
    inherit_env: z.boolean().default(false),
    /**
     * Package registry the sandbox resolves dependencies from. Unset means the tool's own default.
     *
     * Needed because the sandbox redirects HOME to keep host credentials away from generated
     * projects, which also discards the host's registry configuration. Declared here rather than
     * read from the host: which registry a generated project uses is a project decision, and an
     * endpoint inherited silently is one nobody chose.
     */
    registry: z.string().url().optional(),
    limits: SandboxLimitsSchema,
  })
  .default(() => ({ inherit_env: false, limits: defaultSandboxLimits() }));

const DockerSandboxSchema = z
  .object({
    image: z.string().default('python:3.11-slim'),
    workdir: z.string().default('/workspace'),
    pull: z.boolean().default(false),
    docker_bin: z.string().default('docker'),
    extra_run_args: z.array(z.string()).default([]),
    sandbox_dir: z.string().min(1).optional(),
    limits: SandboxLimitsSchema,
  })
  .default({
    image: 'python:3.11-slim',
    workdir: '/workspace',
    pull: false,
    docker_bin: 'docker',
    extra_run_args: [],
    limits: defaultSandboxLimits(),
  });

const LanguageSandboxSchema = z
  .object({
    mode: SandboxModeSchema.default('subprocess'),
    local: LocalSandboxSchema,
    docker: DockerSandboxSchema,
  })
  .default(() => ({
    mode: 'subprocess' as const,
    local: { inherit_env: false, limits: defaultSandboxLimits() },
    docker: {
      image: 'python:3.11-slim',
      workdir: '/workspace',
      pull: false,
      docker_bin: 'docker',
      extra_run_args: [],
      limits: defaultSandboxLimits(),
    },
  }));

const SandboxesSchema = z
  .object({
    python: LanguageSandboxSchema.optional(),
    typescript: LanguageSandboxSchema.optional(),
  })
  .default({})
  .transform((sandboxes) => ({
    python: mergeLanguageSandbox(
      defaultLanguageSandbox('python', 'subprocess', defaultSandboxLimits()),
      sandboxes.python,
    ),
    typescript: mergeLanguageSandbox(
      defaultLanguageSandbox('typescript', 'subprocess', defaultSandboxLimits()),
      sandboxes.typescript,
    ),
  }));

const LlmSchema = z.object({
  providers: z.record(z.string(), ProviderSchema),
  /**
   * Named model pools: pool name -> ordered provider candidates. A role profile names its default
   * pool and an actor may override it with another configured pool; the order inside a pool is
   * re-ranked by ScoreStore at call time. Pools are not roles: several roles may share one.
   */
  pools: z.record(z.string().refine(value => value.trim().length > 0),
    z.array(z.string().refine(value => value.trim().length > 0)).min(1)).default({}),
  /** 默认角色池包含这些候选并按评分排序；Actor 显式覆盖池独立，不继承此列表。 */
  fallbacks: z.array(z.string()).default([]),
  /**
   * Providers tagged `cluster` (for example aggregated free routes) use this
   * narrower dynamic score range so they naturally remain backup choices.
   */
  cluster_score_min: z.number().min(0.1).max(1).optional(),
  cluster_score_max: z.number().min(0.1).max(1).optional(),
  /**
   * How long a provider may send nothing at all before the runtime diagnoses the silence.
   *
   * Separate from the timeouts, and deliberately not one of them: this does not end the request. It
   * runs the environment check once so the eventual failure can say whether the endpoint was
   * reachable, rather than leaving an operator to guess between a dead network and a slow model —
   * two faults that produce the same timeout and need opposite responses. 0 disables it.
   */
  stall_diagnosis_after_ms: z.number().int().nonnegative().default(600_000),
}).strict().superRefine((llm, ctx) => {
  for (const pool of DEFAULT_MODEL_POOLS) {
    if ((llm.pools[pool] ?? []).length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pools', pool],
        message:
          `llm.pools.${pool} must list at least one provider: a built-in role uses it by default ` +
          '(model selection is manual; llm.roles was replaced by llm.pools).',
      });
    }
  }
  for (const [pool, providers] of Object.entries(llm.pools)) {
    for (const [index, provider] of providers.entries()) {
      if (!Object.hasOwn(llm.providers, provider)) ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ['pools', pool, index],
        message: `llm.pools.${pool} references an unconfigured provider: ${provider}`,
      });
    }
  }
  for (const [index, provider] of llm.fallbacks.entries()) {
    if (!Object.hasOwn(llm.providers, provider)) ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ['fallbacks', index],
      message: `llm.fallbacks references an unconfigured provider: ${provider}`,
    });
  }
  const min = llm.cluster_score_min ?? 0.2;
  const max = llm.cluster_score_max ?? 0.5;
  if (min > max) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['cluster_score_min'],
      message: 'cluster_score_min must be less than or equal to cluster_score_max',
    });
  }
});

/**
 * Rule retrieval is deliberately configured outside `llm.providers`: an embedding endpoint is a
 * separate capability and must not inherit chat-role fallback or scoring behavior.  The endpoint,
 * model and embedding space version are all explicit so a changed vector space cannot silently
 * reuse an old index.
 */
const RuleEmbeddingSchema = z.object({
  provider: ProviderAccessTypeSchema,
  api_key: OptionalProviderStringSchema,
  base_url: RuleEmbeddingBaseUrlSchema,
  model: RuleIdentityStringSchema,
  space_version: RuleIdentityStringSchema,
  dimensions: z.number().int().positive(),
  request_timeout_ms: z.number().int().positive().default(120_000),
}).strict();

const RuleRetrievalConfigSchema = z.object({
  threshold: RuleRetrievalProfileSchema.shape.threshold,
  max_candidates: RuleRetrievalProfileSchema.shape.maxCandidates,
}).strict().transform(({ threshold, max_candidates }) => ({
  threshold,
  maxCandidates: max_candidates,
}));

/**
 * The default relevance-selection strategy (revision 11.2). Code may narrow it per work; this
 * release runs only `bound-only`, so the other strategy names are refused rather than ignored.
 */
const RuleSelectionConfigSchema = z.object({
  strategy: z.enum(RULE_SELECTION_STRATEGIES)
    .refine((strategy) => (CONFIGURABLE_RULE_SELECTION_STRATEGIES as readonly string[]).includes(strategy), {
      message: `Rule selection strategy is not available in this release; use ${CONFIGURABLE_RULE_SELECTION_STRATEGIES.join(' or ')}`,
    })
    .transform((strategy) => strategy as RunnableRuleSelectionStrategy)
    .default('bound-only'),
}).strict();

const RulesSchema = z.object({
  selection: RuleSelectionConfigSchema.prefault({}),
  /** Required only when a new selection has applicable optional Rules to encode. */
  embedding: RuleEmbeddingSchema.optional(),
  /** Initial Q4 profile, normalized to the Application selector's camel-case fields. */
  retrieval: RuleRetrievalConfigSchema.prefault({}),
}).strict().prefault({});

const AgentSchema = z.object({
    max_rounds_per_step: z.number().int().positive().default(6),
    max_debug_rounds_per_step: z.number().int().positive().optional(),
    max_edit_lines_per_step: z.union([z.literal('auto'), z.number().int().positive()]).default('auto'),
    sandboxes: SandboxesSchema,
  }).strict();

const RecordReplaySchema = z.object({
  /** off=live, record=append, replay=offline, auto=replay/live append, refresh=live superseding append. */
  mode: z.enum(['off', 'record', 'replay', 'auto', 'refresh']).default('off'),
  /** Workspace-relative recording root. */
  path: z.string().min(1).default('.xcompiler/record-replay'),
  channels: z.array(z.enum(['http', 'llm', 'subprocess', 'tool'])).default(['http', 'llm']),
  redacted_fields: z.array(z.string().min(1)).default([]),
}).strict().default({
  mode: 'off',
  path: '.xcompiler/record-replay',
  channels: ['http', 'llm'],
  redacted_fields: [],
});

const PermissionsSchema = z.object({
  mode: z.enum(['request', 'auto', 'deny']).default('request'),
  /** 0 means an interactive permission request waits until the user answers or cancels the task. */
  timeout_ms: z.number().int().nonnegative().default(0),
}).strict().default({ mode: 'request', timeout_ms: 0 });

/**
 * Build intake. Clarification asks one question at a time until the model judges the requirement
 * clear, or until a final assessment, which the context budget or a run of unproductive answers
 * triggers.
 */
const PlanningSchema = z.object({
  clarification: z.object({
    /**
     * Share of the context the clarification prompt may fill before the final assessment. The
     * window is the smaller of the clarifying and planning models', less the safety margin and
     * reply room; the rest is left for the final assessment and planning's own prompt.
     */
    context_ratio: z.number().min(0.2).max(0.9).default(0.7),
    /** Answered questions in a row that change no dimension's coverage before the final assessment. */
    stall_turns: z.number().int().min(2).max(20).default(4),
  }).strict().prefault({}),
}).strict().prefault({});

const ConfigSchema = z.object({
  /** The user's language: CLI output, interactive prompts and every text shown to the user. */
  locale: LocaleSchema.default('en'),
  /**
   * `on`: models read English prompts and Rules, and text crossing between the user and a model is
   * translated (locale <-> English) when the locale is not English. `off`: models read the locale.
   */
  prompt_translate: z.enum(['off', 'on']).default('off'),
  llm: LlmSchema,
  rules: RulesSchema,
  agent: AgentSchema,
  record_replay: RecordReplaySchema,
  permissions: PermissionsSchema,
  planning: PlanningSchema,
}).strict();

export type XCompilerConfig = z.infer<typeof ConfigSchema>;
export type XCompilerRuleConfig = XCompilerConfig['rules'];

type NormalizedSandboxLimits = z.infer<typeof SandboxLimitsSchema>;
type NormalizedLanguageSandbox = z.infer<typeof LanguageSandboxSchema>;

function defaultSandboxLimits(): NormalizedSandboxLimits {
  return {
    cpu: 1,
    memory_mb: 1024,
    wall_seconds: 60,
    network: 'download-only',
    expose_ports: [],
  };
}

function defaultLanguageSandbox(
  language: 'python' | 'typescript',
  mode: 'subprocess' | 'docker',
  limits: NormalizedSandboxLimits,
): NormalizedLanguageSandbox {
  return {
    mode,
    local: {
      sandbox_dir: `.sandbox/${language}`,
      inherit_env: false,
      limits: { ...limits, expose_ports: [...(limits.expose_ports ?? [])] },
    },
    docker: {
      image: language === 'typescript' ? 'node:24-slim' : 'python:3.11-slim',
      workdir: '/workspace',
      pull: false,
      docker_bin: 'docker',
      extra_run_args: [],
      sandbox_dir: `.sandbox/${language}`,
      limits: { ...limits, expose_ports: [...(limits.expose_ports ?? [])] },
    },
  };
}

function mergeLanguageSandbox(
  defaults: NormalizedLanguageSandbox,
  override?: NormalizedLanguageSandbox,
): NormalizedLanguageSandbox {
  const dockerOverride = override?.docker;
  return {
    mode: override?.mode ?? defaults.mode,
    local: {
      ...defaults.local,
      ...(override?.local ?? {}),
      limits: override?.local?.limits ?? defaults.local.limits,
    },
    docker: {
      ...defaults.docker,
      ...(dockerOverride ?? {}),
      limits: dockerOverride?.limits ?? defaults.docker.limits,
    },
  };
}

/**
 * 配置文件查找顺序（优先级从高到低）：
 *   1. 显式 --config / explicitPath
 *   2. 当前目录 ./config.yaml
 *   3. $XC_PATH/config.yaml            （安装/全局配置目录，默认 ~/.xc）
 *   4. 当前目录 ./config.example.yaml  （仓库 fallback）
 *   5. $XC_PATH/config.example.yaml
 */
export function getXCompilerPath(): string {
  const env = xcEnv('PATH');
  if (env && env.trim()) return path.resolve(env.trim());
  const home = process.env.HOME ?? process.env.USERPROFILE ?? '/root';
  return path.join(home, '.xc');
}

function defaultSearchPaths(): string[] {
  const xcompilerPath = getXCompilerPath();
  return [
    path.resolve('config.yaml'),
    path.join(xcompilerPath, 'config.yaml'),
    path.resolve('config.example.yaml'),
    path.join(xcompilerPath, 'config.example.yaml'),
  ];
}

export async function loadConfig(explicitPath?: string): Promise<XCompilerConfig> {
  const r = await loadConfigWithPath(explicitPath);
  return r.config;
}

export interface LoadedConfig {
  config: XCompilerConfig;
  /** 实际命中的 config 文件绝对路径（供 ScoreStore 在同目录下落盘 sidecar 评分文件）。 */
  path: string;
  /** Referenced environment variables that were absent and expanded to empty strings. */
  missingEnv: string[];
}

export async function loadConfigWithPath(explicitPath?: string): Promise<LoadedConfig> {
  const tried: string[] = [];
  const candidates = explicitPath ? [path.resolve(explicitPath)] : defaultSearchPaths();
  for (const abs of candidates) {
    tried.push(abs);
    try {
      const raw = await fs.readFile(abs, 'utf8');
      // Parse first so comments are not treated as active placeholders and substituted values stay
      // strings even when a key happens to look numeric (for example, `1111`).
      return validateConfigValue(abs, YAML.parse(raw));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
  }
  throw new Error(
    `No config file found. Tried (in order):\n  ${tried.join('\n  ')}\n` +
      `\nHint: set XC_PATH to point at a directory containing config.yaml, ` +
      `or create a local config.yaml from config.example.yaml before running XCompiler. ` +
      `The npm package ships config.example.yaml as a template; config.yaml is your local runtime config.`,
  );
}

/** Validate parsed YAML using the same rules for loading a file and preparing an edit. */
export function validateConfigValue(
  configPath: string,
  input: unknown,
  lookupEnv: (name: string) => string | undefined = (name) => process.env[name],
): LoadedConfig {
  const expanded = expandEnvValues(input, lookupEnv);
  const parsed = ConfigSchema.safeParse(expanded.value);
  if (!parsed.success) throw new Error(describeConfigFailure(configPath, parsed.error));
  return { config: parsed.data, path: configPath, missingEnv: expanded.missing };
}

/**
 * 0.3 intentionally drops backward compatibility, so a config written for 0.2 must fail — but it has
 * to fail legibly. A raw schema dump leaves the user guessing; this names the offending keys, calls
 * out the ones 0.3 removed on purpose, and points at the template to rebuild from.
 */
function describeConfigFailure(configPath: string, error: z.ZodError): string {
  const lines = [`Config file is not valid for XCompiler ${XCOMPILER_VERSION}: ${configPath}`, ''];
  let hasUnknownKeys = false;
  for (const issue of error.issues) {
    const at = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    if (issue.code === 'unrecognized_keys') {
      const keys = issue.keys.map((key) => (at === '(root)' ? key : `${at}.${key}`));
      hasUnknownKeys = true;
      lines.push(`  - unknown key(s): ${keys.join(', ')}`);
      continue;
    }
    lines.push(`  - ${at}: ${issue.message}`);
  }
  if (hasUnknownKeys) {
    lines.push(
      '',
      'Keys that no longer exist were most likely valid in 0.2. 0.3 does not migrate old config;',
      'remove them, or rebuild this file from the shipped config.example.yaml template.',
    );
  }
  return lines.join('\n');
}

function expandEnvValues(input: unknown, lookupEnv: (name: string) => string | undefined): { value: unknown; missing: string[] } {
  const missing = new Set<string>();

  const visit = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => {
        const environmentValue = lookupEnv(name);
        if (environmentValue === undefined || environmentValue === '') {
          missing.add(name);
          return '';
        }
        return environmentValue;
      });
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, visit(child)]),
      );
    }
    return value;
  };

  return { value: visit(input), missing: [...missing] };
}
