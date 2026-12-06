import type { Workspace } from '../workspace/workspace.js';
import type { Sandbox } from '../sandbox/types.js';
import type { AuditLogger } from '../audit/audit.js';
import type { Language } from '../domain/planning/execution_plan.js';
import type { TestAssetContext } from '../domain/quality/test_assets.js';
import type { StepType } from '../domain/steps/step.js';
import type { RecordReplayController } from '../application/record_replay/controller.js';
import type { FileTreeSink } from './workspace_write.js';

export type ToolPermissionOperation =
  | 'shell_command'
  | 'file_write'
  | 'file_delete'
  | 'install_dependency'
  | 'config_change'
  | 'git_operation'
  | 'network_access'
  | 'test_command'
  | 'build_command'
  | 'external_read'
  | 'external_write';

export interface ToolPermissionRequest {
  id?: string;
  operationType: ToolPermissionOperation;
  target: string;
  reason: string;
  risk: string;
  scope: string;
  skippable: boolean;
  denyBehavior: string;
  stepId?: string;
  tool?: string;
  metadata?: Record<string, unknown>;
}

/**
 * A permission Runtime cannot proceed without was refused — by the user, the configured policy, or
 * because nothing could ask. That is a decision to honour, not a defect, so callers recognise it by
 * type and report what was refused and how to continue rather than an unhandled error.
 */
export class PermissionDeniedError extends Error {
  constructor(readonly request: ToolPermissionRequest, readonly decisionReason?: string) {
    super(`permission denied for ${request.operationType}: ${request.target}`);
    this.name = 'PermissionDeniedError';
  }
}

export interface ToolPermissionDecision {
  approved: boolean;
  reason?: string;
  outcome?: 'approved' | 'denied' | 'timed_out' | 'hard_denied';
  capability?: string;
  cached?: boolean;
}

export type ToolPermissionRequester = (request: ToolPermissionRequest) => Promise<ToolPermissionDecision>;

export interface ToolExecutionEvent {
  /** Unique per invocation, including repeated calls to the same tool in one Step. */
  callId: string;
  status: 'started' | 'completed';
  stepId: string;
  /** Human-readable Step name for UI; stepId remains the canonical identity. */
  stepName?: string;
  tool: string;
  target?: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  summary?: string;
  error?: string;
  changedFiles?: string[];
  patch?: string;
}

export type ToolExecutionReporter = (event: ToolExecutionEvent) => void | Promise<void>;

export interface SkillResourceResult {
  skill: string;
  path: string;
  content: string;
  totalBytes: number;
  truncated: boolean;
}

export interface SkillResourceReader {
  read(skill: string, resourcePath: string, maxBytes: number): Promise<SkillResourceResult>;
}

/** 工具调用的统一上下文。 */
export interface ToolContext {
  ws: Workspace;
  sandbox: Sandbox;
  audit?: AuditLogger;
  /** 当前 Step 的 outputs 白名单（写操作必须落在白名单内）。 */
  allowedWrites: string[];
  /** Entries in allowedWrites that grant only the named file, never its descendants. */
  exactWritePaths?: readonly string[];
  /**
   * The shared project file tree, when Runtime has one.
   *
   * Optional so a tool exercised without the domain still writes; an unindexed write is a gap in
   * the record, not a refused operation.
   */
  fileTree?: FileTreeSink;
  /** 当前 Step 的 id（仅用于审计）。 */
  stepId: string;
  /**
   * The V-model phase being executed.
   *
   * Some tools are owned by one phase: the dependency manifest is authored by HIGH_LEVEL_DESIGN so
   * that one design decides the whole dependency set, and a Step elsewhere that needs a package
   * raises a Change Request to it rather than editing the manifest under it.
   */
  phase?: StepType;
  /** 目标语言（决定依赖清单文件等）。默认 python。 */
  language?: Language;
  /** 当前 Step 的 write_file / append_file 单次 content 字节预算。 */
  writeChunkBytes?: number;
  /** 当前活动模型的 input+output context window。 */
  contextWindowTokens?: number;
  /** 当前模型调用可用于生成 JSON/tool actions 的响应 token 预算。 */
  responseTokenBudget?: number;
  /** 下一轮可回传给模型的工具详情字符预算。 */
  feedbackCharBudget?: number;
  /** read_file 单次读取并回传的动态字节预算。 */
  readChunkBytes?: number;
  /** Runtime-owned executable gate. Model-provided selectors cannot replace or widen this scope. */
  testGateArgs?: string[];
  /** Declared file-level test selectors and Phase scenario programs for this plan. */
  testAssetContext?: TestAssetContext;
  /** Original file-qualified test scopes bound to the delivered Bug under reporter verification. */
  originalBugTestSelectors?: readonly string[];
  /** Retain verified execution evidence for independent review of a Change Request. */
  captureVerificationEvidence?: boolean;
  /** Retain individual test verdicts from the delivered Bug's reporter verification run. */
  captureBugVerificationCases?: boolean;
  /** The source repair cannot execute the downstream Bug's verification in this attempt. */
  baselineExecutionDeferred?: boolean;
  /** Verification-owned directory scanned at run_tests time and appended to the baseline gate. */
  supplementalTestRoot?: string;
  /** Earlier Phases' tests this Step inherited and may update: files, or supplement roots ending in `/`. */
  inheritedTestAssets?: string[];
  /**
   * The inherited tests the gate runs, resolved at run_tests time: a test Step runs its level
   * complete, a development Step only the inherited tests it has changed in this attempt.
   */
  inheritedGateTests?: () => Promise<string[]>;
  /** The documents this Step may cite as the basis for changing an inherited test. */
  contractBasisDocuments?: string[];
  /** Decides, before any permission or write, whether a write to inherited tests may proceed. */
  contractBasisGate?: ContractBasisGate;
  /** Incremental Tickets may create files but must patch, rather than overwrite, accepted files. */
  preserveExistingFiles?: boolean;
  /**
   * Existing files named directly by failure evidence that a Debug attempt may rewrite in full.
   *
   * This is intentionally an exact-path list rather than another allowlist: broad output globs are
   * suitable for containment, but would let one failing artifact authorize unrelated rewrites.
   */
  rewriteExistingFiles?: string[];
  /** Optional protocol/UI permission hook for sensitive tool operations. */
  requestPermission?: ToolPermissionRequester;
  /** Optional protocol/UI event hook for tool calls and file changes. */
  onToolEvent?: ToolExecutionReporter;
  /** Generic external-interaction record/replay boundary. */
  recordReplay?: RecordReplayController;
  /** Read-only access to resources owned by Agent Skills activated for this Step. */
  skillResources?: SkillResourceReader;
}

/** Stable identifiers for failures other modules must recognise without reading the message. */
/** Whether a write to inherited tests may proceed, and how to record it once it has. */
/** `record` is called once the write ran; a judged group registers only after every one of its writes has. */
export type ContractBasisVerdict = { error: string } | { record: () => Promise<void> };

export interface ContractBasisProposal {
  targets: readonly string[];
  basis: unknown;
  tool: string;
  args: Record<string, unknown>;
}

export interface ContractBasisGate {
  /**
   * A turn's writes, answered in the same order; undefined for a write that touches no inherited test,
   * and for a slot given none. Writes to one test are judged together and stand or fall together:
   * judged one at a time, a rename refused beside an accepted use of the new name left a test that
   * could not even be collected. A refusal says what the Step has to change.
   */
  checkTurn(proposals: readonly (ContractBasisProposal | undefined)[]): Promise<(ContractBasisVerdict | undefined)[]>;
}

export type ToolFailureCode =
  | 'write_denied'
  /** The run could not happen: an artifact another Step owns does not exist yet. */
  | 'manifest_missing'
  /** The dependency manifest belongs to another phase; the need has to travel there. */
  | 'dependency_not_owned'
  /** The command needs product source that CODE has not written yet. */
  | 'product_not_implemented'
  /** The test runner started but reached no verdict: the invocation was rejected or found no tests. */
  | 'test_run_without_verdict'
  /** The requested tests are outside this Runtime-owned gate; none were executed. */
  | 'test_scope_not_allowed'
  | 'baseline_execution_deferred'
  /** run_tests refused: this Step's own declared test files are not written yet. */
  | 'declared_tests_unwritten'
  /** The call's arguments are malformed: a wrong type or a missing required value. */
  | 'invalid_args'
  /** A file tool was given no usable file path: absent, blank, or the workspace root itself. */
  | 'path_argument_missing'
  /** write_file/append_file content is not a string. */
  | 'content_argument_invalid'
  /** A write to an inherited test carried no contract basis this Step may cite. */
  | 'contract_basis_refused'
  /** The path resolves outside the project directory. */
  | 'path_outside_project'
  /** The path names nothing in the workspace. */
  | 'path_not_found'
  /** replace_in_file found its find text a different number of times than it expected. */
  | 'replace_count_mismatch'
  /**
   * A path Runtime itself owns resolves outside the project. Nothing the Step does changes that, and
   * access outside the project cannot be authorised, so the attempt stops as permission blocked.
   */
  | 'runtime_path_outside_project';

/**
 * Whether a failure describes a condition this Step does not own and cannot repair.
 *
 * Three separate places have to make this judgment — the verification-repeat breaker, the
 * unresolved-failure record, and the quality gate — and each one that holds an unownable failure
 * against a Step blocks a completion no role there can earn. Listing the codes at each site is how
 * the third one gets forgotten, which is exactly what happened when `manifest_missing` was added.
 */
export function isUnownedStepFailure(code: ToolFailureCode | undefined): boolean {
  return code === 'manifest_missing' ||
    code === 'dependency_not_owned' ||
    code === 'product_not_implemented';
}

/**
 * Whether a failed test run is no evidence about the product: no test ran to a verdict.
 *
 * Rejected invocations, unwritten files and an explicitly deferred baseline cannot support a
 * verdict. A live UNIT_TEST Step whose first invocation pytest rejected as a usage error was
 * handed to CODE as if it had demonstrated a product defect.
 */
export function isTestRunWithoutVerdict(code: ToolFailureCode | undefined): boolean {
  return code === 'test_run_without_verdict' || code === 'declared_tests_unwritten' ||
    code === 'baseline_execution_deferred' || code === 'test_scope_not_allowed';
}

/** 单次工具调用的结果统一结构。 */
export interface ToolResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  /**
   * Set when a caller has to branch on *why* this failed.
   *
   * Matching the message text instead is how a wording change silently alters control flow: the
   * executor's loop-breaker keyed on the old denial prose and switched behaviour the moment that
   * prose was improved.
   */
  code?: ToolFailureCode;
  /** 用于摘要展示。 */
  summary?: string;
}

export interface Tool<A = unknown, R = unknown> {
  readonly name: string;
  readonly description: string;
  /** 简要 JSON Schema 描述参数（仅用于 prompt，不强校验）。 */
  readonly argsSchema: Record<string, unknown>;
  run(args: A, ctx: ToolContext): Promise<ToolResult<R>>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(t: Tool): void {
    this.tools.set(t.name, t);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /** 仅返回白名单内可见的工具，供按 Step.tools 限定调用范围。 */
  pick(names: string[]): Tool[] {
    return names.map((n) => this.tools.get(n)).filter((x): x is Tool => !!x);
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }
}

/**
 * 判断给定相对路径是否落在 allowedWrites 任何一项之下。
 *
 * Entries may be concrete paths, directory prefixes, or globs. Globs are not decoration: a Step
 * routinely declares outputs like `tests/modules/*.ts` before the individual files exist, and the
 * same list is shown to the model as its writable candidates. Matching them literally told the model
 * a path was writable and then refused every file under it, which is unfixable from the model's side
 * and burns a Step's whole round budget.
 *
 * Only decides *which* in-workspace path a Step may write; containment is enforced separately when
 * the path is resolved, so a pattern can never reach outside the workspace.
 */
export function isAllowedWrite(rel: string, allowed: readonly string[], exactPaths: readonly string[] = []): boolean {
  const norm = normalizeRel(rel);
  return allowed.some((a) => {
    if (exactPaths.includes(a)) return rel === a;
    const an = normalizeRel(a);
    if (norm === an) return true;
    if (isGlob(an)) return globToRegExp(an).test(norm);
    if (an.endsWith('/')) return norm.startsWith(an);
    // 目录前缀（不含 / 的也按目录前缀匹配）
    return norm === an || norm.startsWith(an + '/');
  });
}

/**
 * Names what *is* writable, not merely that this path is not.
 *
 * A denial the model cannot act on costs a full round every time it guesses again; the allowlist is
 * in the system prompt but many rounds back and possibly trimmed, so it is repeated here.
 */
export function deniedRuntimeOwnedWrite<T>(
  action: 'write' | 'append',
  owned: { path: string; remedy: string },
): ToolResult<T> {
  return {
    ok: false,
    code: 'write_denied',
    error: `${action} denied: ${owned.path} is not written by a Step. ${owned.remedy}`,
  };
}

export function deniedWrite<T>(
  action: 'write' | 'append',
  rel: string,
  allowed: readonly string[],
): ToolResult<T> {
  const list = allowed.length > 0 ? allowed.join(', ') : '(none declared for this Step)';
  return {
    ok: false,
    code: 'write_denied',
    error: `${action} denied: ${rel} is not in this Step's writable allowlist=[${list}]. ` +
      'Write to one of those paths, or a path matching one of those patterns.',
  };
}

/** Whether a declared path is a pattern rather than one concrete file. */
export function isPathPattern(pattern: string): boolean {
  return isGlob(normalizeRel(pattern));
}

/** Matches a concrete workspace-relative path against a declared pattern. */
export function matchesPathPattern(rel: string, pattern: string): boolean {
  return globToRegExp(normalizeRel(pattern)).test(normalizeRel(rel));
}

function isGlob(pattern: string): boolean {
  return /[*?]/u.test(pattern);
}

/**
 * `**` crosses directory separators, `*` and `?` do not. Everything else is matched literally, so a
 * pattern cannot smuggle in regular-expression syntax.
 */
function globToRegExp(pattern: string): RegExp {
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        // `a/**/b` must also match `a/b`, so the separator that follows is absorbed here.
        const separator = pattern[index + 2] === '/';
        source += separator ? '(?:.*/)?' : '.*';
        index += separator ? 2 : 1;
        continue;
      }
      source += '[^/]*';
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/gu, '\\$&');
  }
  return new RegExp(`^${source}$`, 'u');
}

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}
