import path from 'node:path';
import {
  VERIFICATION_SUPPLEMENT_DIR,
  verificationSupplementUpwardPrefix,
} from '../domain/quality/test_assets.js';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import {
  V_MODEL_DEVELOPMENT_PHASES,
  V_MODEL_TEST_PHASES,
  type PlanIntent,
  type ProjectType,
  type Step,
} from '../domain/planning/execution_plan.js';
import type { DebugFailureCategory } from '../domain/quality/failure_category.js';
import {
  normalizeQualityAssessment,
  qualityAssessmentShapeIssues,
  type StageQualityAssessment,
} from '../domain/quality/stage_quality.js';
import type {
  ChangeRequestTicket,
  EnhancementTicket,
  Ticket,
} from '../domain/tickets/ticket.js';
import { VALIDATION_CONTRACT_DEFECT_CODE } from '../domain/tickets/ticket.js';
import { getLanguageProfile, type LanguageProfile } from '../application/execution/language_support.js';
import { RECORDED_FIXTURE_DIR } from '../domain/quality/external_dependency.js';
import { isAllowedWrite, isTestRunWithoutVerdict, isUnownedStepFailure } from '../tools/types.js';
import type { ToolFailureCode } from '../tools/types.js';
import type {
  Tool,
  ToolContext,
  ToolPermissionRequest,
  ToolResult,
} from '../tools/types.js';
import {
  isContentRejectionExhausted, isLLMRequestError, ResponseValidationRejection, type ResponseRepairHint,
} from '../llm/errors.js';
import type { RuleBusinessChatOptions } from '../llm/rule_business_request.js';
import {
  EXECUTION_TURN_TEMPLATE_VERSION, ExecutionTurnContractViolation, ExecutionTurnEnvelopeError,
  ExecutionTurnRequestConfigurationError, ExecutionTurnRequestFailure, ExecutionTurnRoundRefusal, validateExecutionTurnPayload,
  type ExecutionResponseIdentity, type ExecutionPromptContext, type ExecutionTurnPayload, type ExecutionTurnRequestPort,
} from '../application/execution/execution_turn_request.js';
import { AuditPersistenceError } from '../audit/errors.js';
import {
  agentContentRejectionFailure, agentExecutionStallFailure, missingOutputsFailure, permissionBlockedFailure,
  type AttemptFailure, type PriorAttemptFailure,
} from '../application/execution/failure_classification.js';
import type { AcceptedContractChange } from '../application/execution/accepted_contract_changes.js';
import type { PlanContract } from '../application/execution/plan_contract.js';
import type { RoleId } from '../domain/workflow/role.js';
import { isDeclarativeOutputWork, stepWork, type WorkId } from '../domain/workflow/work.js';
import { isCancellationError } from '../util/cancellation.js';
import { makeStreamReporter } from '../llm/stream.js';
import { getLocale, getPromptLocale, t, tFor } from '../i18n/index.js';
import {
  extractChangeRequestDisposition,
  extractBugResolutionPlan,
  extractBugResolutionDisposition,
  extractValidationDefect,
  isCompleteTurnJson,
  rejectedExecutionTurnEnvelopeKey,
  parseTurn,
  type ChangeRequestDisposition,
  type BugResolutionDisposition,
  type LLMAction,
  type LLMTurn,
  ExecutionTurnProtocolError,
} from './execution/turn_parser.js';
import { renderExecutionUserPrompt } from './execution/prompt_renderer.js';
import {
  buildExecutionFeedback,
  formatExecutionFeedback,
  missingQualityAssessmentFields,
} from './execution/feedback_renderer.js';
import { ExecutionPromptHistory } from './execution/prompt_history.js';
import {
  describeToolForStep,
  normalizeActions,
  safeRunTool,
} from './execution/tool_action_normalizer.js';
import {
  actionTargetPaths,
  buildPermissionRequest,
  normalizeRelPath,
} from './execution/action_policy.js';
import { verifyOutputs } from './execution/output_verifier.js';

export { isCompleteTurnJson } from './execution/turn_parser.js';
export { verifyOutputs } from './execution/output_verifier.js';

/**
 * Names the outputs still owed, so a repeat-command ticket carries its cause and not just its shape.
 *
 * "You reran a command" is the symptom; "you have not written the files that command runs" is the
 * reason, and only the reason tells the role receiving the ticket what to do. A live Bug landed
 * on a Debugger saying the command had been repeated, while the five unwritten outputs it was
 * repeating over sat in a separate feedback line the ticket did not carry.
 */
async function owedOutputsSuffix(inp: ExecutorRunInput): Promise<string> {
  try {
    const verify = await verifyOutputs(inp);
    return verify.missing.length > 0
      ? ` This Step has not produced its declared outputs yet: ${verify.missing.join(', ')} — write those first.`
      : '';
  } catch {
    // The ticket text is worth more than the extra detail; a failed check must not lose it.
    return '';
  }
}

const MISSING_OUTPUT_STALL_ROUND_LIMIT = 3;
const INVALID_COMPLETION_ROUND_LIMIT = 2;
const RECOVERY_PROBE_ACTIONS_PER_ROUND = 4;
const MAX_DIRECT_REPAIR_PROBE_ROUNDS = 4;

/**
 * Executor 把一个 Step 交给对应角色的 LLM，要求其用一组 tool calls 完成产出。
 *
 * 协议：LLM 必须严格返回 JSON：
 *   { "thoughts": "短说明", "validationDefect": "可选验证缺陷", "qualityAssessment": {...}, "actions": [...], "done": true|false }
 * DEBUG Bug Ticket 场景还必须额外返回 bugResolutionPlan，供 Ticket/debug-wiki 持久化。
 *
 * 主循环：
 *   while not done and rounds < maxRounds:
 *     ask LLM (with previous tool results)
 *     for each action: lookup tool in step.tools whitelist, run, collect summary
 *
 * 最终通过 verifyOutputs() 校验 step.outputs 是否全部生成。
 */

export interface ExecutorOptions {
  request?: ExecutionTurnRequestPort;
  signal?: AbortSignal;
  /** Enables direct human terminal stream rendering for the CLI adapter only. */
  streamOutput?: boolean;
  /** 同一 Step 内最多对话轮数，避免无限循环。 */
  maxRounds?: number;
  /** run_tests 连续/累计失败达到该预算后提前停止，让外层 V 模型回退处理。 */
  maxFailedTestRuns?: number;
  /** Tools whose failed calls are diagnostic only for this attempt and should not block completion. */
  advisoryFailureTools?: string[];
  /** Fine-grained failed calls that should be treated as diagnostics instead of blocking completion. */
  advisoryFailureRules?: AdvisoryFailureRule[];
}

export interface ExecutorRunInput {
  step: Step;
  /** Human-readable domain Step name used only for prompts and UI, for example P1-S004. */
  stepName?: string;
  /**
   * The work this attempt does; defaults to the Step's own work. A Bug attempt is `repair.debug`:
   * debugging is a way of working on the same Step, not a separate persona.
   */
  work?: WorkId;
  /** The assembled actor's role, used to label audit and stream output. */
  role?: RoleId;
  /** Whether this left-side delivery gate executes its authored baseline suite in this attempt. */
  baselineTestExecution?: 'execute' | 'defer';
  /** Auditable reason for executing or deferring that exact baseline suite. */
  baselineTestExecutionReason?:
    | 'initial-pre-code'
    | 'pre-code-correction'
    | 'contract-change'
    | 'source-delivery'
    | 'code-step'
    | 'post-code-correction'
    | 'verification-step';
  /** 仅暴露给 LLM 的工具子集（已按 step.tools 过滤）。 */
  tools: Tool[];
  ctx: ToolContext;
  /** 注入到 user prompt 的额外上下文（如已有 inputs 内容）。 */
  contextSnippets?: ExecutionPromptContext['contextSnippets'];
  /** Canonical task handoff for this execution boundary. */
  ticket?: Ticket;
  /** Active engineering CR. The Step must apply only this delta to the existing baseline. */
  changeRequest?: ChangeRequestTicket;
  /** Active quality-gap remediation. The Step appends only the missing or under-target work. */
  enhancement?: EnhancementTicket;
  /** 来自 Skill 的提示词，拼接到 system prompt 后。 */
  skillHints?: string[];
  /** debug 模式下传入上一轮失败记录（错误文本 / 失败测试 / 上下文）。 */
  /** The plan's mode and project type; Rule applicability reads them (revision 11.4). */
  project?: { intent: PlanIntent; projectType: ProjectType };
  debugContext?: {
    bugTicketId?: string;
    reason: string;
    /** The Debug brief's typed category, for Rule applicability. */
    failureCategory?: DebugFailureCategory;
    /** Typed facts of this Ticket's previous failed attempt; recovery modes branch on these, not on text. */
    previousFailure?: PriorAttemptFailure;
    /** Declared outputs the failure being repaired still owed, as the recording Executor typed them. */
    missingOutputs?: readonly string[];
    failureLog: string;
    debugBrief?: string;
    suggestions?: string;
    repairRequired?: boolean;
    verificationScope?: {
      stepId: string;
      phase: Step['phase'];
      testArgs: string[];
    };
    deferredVerificationScope?: {
      stepId: string;
      phase: Step['phase'];
    };
    /** The live Phase gate owns replay of a problem reported through PM intake. */
    phaseDeliveryVerification?: {
      phaseId: string;
      findingCode: string;
    };
  };
  /**
   * The layered Project → Phase → Step → Ticket-chain context assembled for this execution. Already
   * budgeted by the assembler, so it is injected as-is.
   */
  layeredContext?: string;
  /** Plan 级别的全局 system prompt（xcompiler build 沉淀）。 */
  globalPrompt?: string;
  /** What the user confirmed in the plan; the contract every Step's artifacts must agree with. */
  planContract?: PlanContract;
  /** Contract revisions accepted in this Phase after `globalPrompt` was planned. */
  acceptedContractChanges?: readonly AcceptedContractChange[];
  /** 目标语言 profile（决定 executor system prompt 的语言专属覆盖块）。默认 python。 */
  languageProfile?: LanguageProfile;
}

export interface ExecutorRunResult {
  success: boolean;
  rounds: number;
  toolCalls: ToolCallRecord[];
  finalThought?: string;
  /** Debugger 处理 Bug Ticket 时输出的可复用方案，成功后写回 Ticket/debug-wiki。 */
  bugResolutionPlan?: string;
  /** Structured evidence for the exceptional case where a Bug has no source-Step mutation. */
  bugResolutionDisposition?: BugResolutionDisposition;
  /** Auditable CR decision; not-applicable records a verified empty changelist. */
  changeRequestDisposition?: ChangeRequestDisposition;
  /** A role found a semantic test/contract defect backed by current or inherited executable evidence. */
  validationDefect?: string;
  /**
   * Who authored `validationDefect`, because the two authors mean opposite things.
   *
   * `role-asserted` is a claim: the role read the evidence and says the contract it was handed is
   * defective. `gate-rendered` is not a claim at all — the runtime formatted a failing `run_tests`
   * into text because the role said nothing about fault. Routing read only whether the field was
   * set, so a plain gate failure was treated as a role contradicting the active Change Request's
   * diagnosis and was filed against that chain's origin Step instead of the Step that failed.
   */
  validationDefectSource?: 'role-asserted' | 'gate-rendered';
  diagnosisResponse?: ExecutionResponseIdentity;
  /** Structured completion/alignment/coverage evidence evaluated by the Runtime quality gate. */
  qualityAssessment?: StageQualityAssessment;
  /** Executed frozen gate whose failure the final, post-tool assessment diagnosed. */
  diagnosedTestCallId?: string;
  error?: string;
  /** Producer-owned failure identity; presentation text must not choose defect routing. */
  failure?: AttemptFailure;
  /** 健康度统计：用于调用方做"滑动窗口"自适应重试决策。 */
  metrics: ExecutorRunMetrics;
}

export interface ToolCallRecord {
  callId?: string;
  tool: string;
  args?: Record<string, unknown>;
  ok: boolean;
  /** Runtime rejected this requested call before the Tool executed. */
  executionStatus?: 'permission-blocked' | 'tool-not-allowed';
  summary?: string;
  error?: string;
  /** Why it failed, when a caller has to act on the reason rather than report it. */
  code?: ToolFailureCode;
  data?: unknown;
}

export interface ExecutorRunMetrics {
  /** 实际跑过的轮数（与 rounds 相同，便于消费方独立解读）。 */
  rounds: number;
  /** JSON 解析失败的轮数（LLM 返回空 / 不可解析）。 */
  parseFailures: number;
  /** 与上一轮 actions 完全相同的轮数（疑似 loop / 卡死）。 */
  repeatedTurns: number;
  /** 工具调用失败比例（0..1）。无调用时为 0。 */
  toolFailRatio: number;
  /** 进度比例：1 - 当前缺失输出 / 起始缺失输出（0..1）。无初始缺失时为 1。 */
  progressRatio: number;
  /** [0..1] 健康度得分；越高越值得继续重试。 */
  healthScore: number;
  /** Providers that produced accepted response turns during this attempt. */
  providers: string[];
}

export interface AdvisoryFailureRule {
  tool?: string;
  pathPrefix?: string;
  errorIncludes?: string;
}

export class StepExecutor {
  constructor(private readonly opts: ExecutorOptions) {}

  async run(inp: ExecutorRunInput): Promise<ExecutorRunResult> {
    const request = this.opts.request;
    if (!request) throw new ExecutionTurnRequestConfigurationError();
    this.opts.signal?.throwIfAborted();
    const locale = getPromptLocale();
    const prompts = tFor(locale).prompts;
    const maxRounds = this.opts.maxRounds ?? 6;
    let roundLimit = maxRounds;
    const work = inp.work ?? stepWork(inp.step.phase);
    const role: string = inp.role ?? work;
    const debugWork = work === 'repair.debug';
    const bugResolutionPlanRequired = debugWork && !!inp.debugContext?.bugTicketId;
    const toolMap = new Map(inp.tools.map((t) => [t.name, t]));
    const toolDocs = inp.tools
      .map((t) => `- ${t.name}: ${describeToolForStep(t, inp.ctx, inp.step)} args=${JSON.stringify(t.argsSchema)}`)
      .join('\n');
    const initialVerify = await verifyOutputs(inp);
    const initialMissingOutputs = initialVerify.missing;
    const skillBlock =
      inp.skillHints && inp.skillHints.length > 0
        ? prompts.executorSkillBlock(inp.skillHints)
        : '';
    const debugBlock = inp.debugContext
      ? prompts.executorDebugBlock(inp.debugContext.reason, inp.debugContext.suggestions)
      : '';
    const globalBlock =
      inp.globalPrompt && inp.globalPrompt.trim()
        ? prompts.executorGlobalBlock(inp.globalPrompt.trim())
        : '';
    const planContractBlock = inp.planContract ? prompts.executorPlanContractBlock(inp.planContract) : '';
    const contractChangeBlock = inp.acceptedContractChanges && inp.acceptedContractChanges.length > 0
      ? prompts.executorAcceptedContractChangesBlock(inp.acceptedContractChanges)
      : '';
    const contextBlock = inp.layeredContext?.trim()
      ? prompts.executorContextBlock(inp.layeredContext.trim())
      : '';
    const stepBlock = prompts.executorStepBlock(inp.step.systemPrompt.trim());
    const userPrompt = renderExecutionUserPrompt({ ...inp, work, runtimeEvidence: 'adaptive-v1' }, toolDocs, initialMissingOutputs, locale);
    const profile = inp.languageProfile ?? getLanguageProfile('python');

    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      {
        role: 'system',
        content:
          // Who, the work and its mode fragments (D-17) are the Rule block Runtime prepends; this
          // message carries the framework protocol and this execution's When/Where/Why facts.
          prompts.executorSystem(profile) +
          globalBlock +
          planContractBlock +
          contractChangeBlock +
          contextBlock +
          stepBlock +
          skillBlock +
          debugBlock,
      },
      { role: 'user', content: userPrompt },
    ];
    const calls: ExecutorRunResult['toolCalls'] = [];
    const history = new ExecutionPromptHistory();
    let finalThought: string | undefined;
    let bugResolutionPlan: string | undefined;
    let bugResolutionDisposition: BugResolutionDisposition | undefined;
    let changeRequestDisposition: ChangeRequestDisposition | undefined;
    let diagnosisResponse: ExecutionResponseIdentity | undefined;
    let qualityAssessment: StageQualityAssessment | undefined;
    let qualityAssessmentRound = 0;
    let qualityAssessmentShapeProblems: string[] = [];
    let lastToolActionRound = 0;
    let completionSignaled = false;

    // 健康度信号采集
    const initialMissing = initialVerify.missing.length;
    const hardRoundLimit = Math.max(maxRounds, maxRounds + Math.min(12, Math.max(4, initialMissing * 2)));
    let lastMissingCount = initialMissing;
    let missingOutputStallRounds = 0;
    let parseFailures = 0;
    let repeatedTurns = 0;
    let consecutiveLowQualityRejections = 0;
    let lastActionsKey: string | null = null;
    /** 每个 (tool+args) 指纹被尝试过的累计次数；用于检测"换汤不换药"。 */
    const actionFingerprints = new Map<string, number>();
    const unresolvedToolFailures = new Map<string, UnresolvedToolFailure>();
    const failedVerificationAttempts = new Map<string, number>();
    const failedExactVerificationAttempts = new Map<string, ToolResult>();
    const failedMutationAttempts = new Map<string, number>();
    let mutationGeneration = 0;
    let verifiedMutationGeneration = 0;
    // A compiler check and a baseline test prove different gates. Tracking only one generic
    // verification generation let an old run_tests result become current again after a later
    // run_program succeeded. Keep the executable baseline generation independent.
    let baselineTestVerifiedMutationGeneration = -1;
    let successfulTestRequest: { generation: number; args: string; callId: string; result: ToolResult } | undefined;
    let failedGate: { callId: string; key: string; reason: string } | undefined;
    let actualRounds = 0;
    let consecutiveReadOnlyRounds = 0;
    let consecutiveNoProgressRounds = 0;
    let consecutiveInvalidCompletionRounds = 0;
    let consecutiveMissingCrMutationRounds = 0;
    let failedTestRunRounds = 0;
    let permissionAdaptationRound: number | undefined;
    let permissionBlockedReason: string | undefined;
    const deniedCapabilities = new Set<string>();
    const permissionFailure = async (round: number, currentMissing: number, reason: string): Promise<ExecutorRunResult> => {
      const metrics = computeMetrics({ rounds: actualRounds, parseFailures, repeatedTurns, calls,
        initialMissing, currentMissing, providers: [...providers] });
      await inp.ctx.audit?.event('note', reason, {
        messageId: 'audit.executor_permission_blocked', stepId: inp.step.id, round,
        deniedCapabilities: [...deniedCapabilities], adaptationRound: permissionAdaptationRound,
      });
      return { success: false, rounds: round, toolCalls: calls, finalThought, bugResolutionPlan,
        error: reason, failure: permissionBlockedFailure(reason), metrics };
    };
    let repairEvidence = false;
    const ownedChangeRequestArtifacts = currentStepAffectedArtifacts(inp);
    const changeRequestMutationRequired = ownedChangeRequestArtifacts.length > 0;
    const repairRequired = inp.debugContext?.repairRequired === true || changeRequestMutationRequired;
    const previousFailure = inp.debugContext?.previousFailure;
    const readOnlyRecoveryMode = previousFailure?.stallKind === 'read-only-loop' ||
      previousFailure?.stallKind === 'read-only-recovery-loop';
    const strictReadOnlyRecoveryMode = previousFailure?.stallKind === 'content-rejection' &&
      previousFailure.violationReason === 'debugger-repeated-probe';
    const directRepairMode =
      debugWork &&
      repairRequired &&
      (initialMissing > 0 || hasActionableDebuggerFailure(inp.debugContext));
    const directRepairProbeRoundBudget = directRepairMode
      ? resolveDirectRepairProbeRoundBudget(inp.debugContext)
      : 0;
    let readOnlyRecoveryRounds = 0;
    // A refused basis asks for a clause word for word, so the turn after it may read a citable
    // document whatever the probe budget says; otherwise the only quote left is one from memory.
    let basisRefusedLastRound = false;
    const directRepairProbeRoundsByGeneration = new Map<number, number>();
    const recoveryProbeFingerprints = new Set<string>();
    const advisoryFailureTools = new Set(this.opts.advisoryFailureTools ?? []);
    const advisoryFailureRules = this.opts.advisoryFailureRules ?? [];
    const providers = new Set<string>();

    const rejectProtocolRound = async (round: number, output: string, details: Readonly<Record<string, unknown>>,
      feedback: unknown, provider?: string, repairHint?: ResponseRepairHint): Promise<ExecutorRunResult | undefined> => {
      actualRounds = round;
      parseFailures++;
      await inp.ctx.audit?.executorTurn(inp.step.id, role, round, { actions: [], done: false, raw: output, provider });
      await inp.ctx.audit?.event('llm.error', 'Executor reply rejected by the complete-response protocol', {
        messageId: 'audit.executor_turn_protocol_rejected', stepId: inp.step.id, role, round, provider,
        client: request.name, ...details,
      });
      if (permissionAdaptationRound !== undefined && round > permissionAdaptationRound) {
        permissionBlockedReason ??=
          `permission_blocked: no permitted alternative was produced for ${[...deniedCapabilities].join(', ')}`;
        return permissionFailure(round, (await verifyOutputs(inp)).missing.length, permissionBlockedReason);
      }
      const prompts = tFor(getPromptLocale());
      messages.push({ role: 'user', content: repairHint === 'response-truncated'
        ? prompts.llm.responseTruncatedGuidance
        : prompts.prompts.executorFeedbackProtocolRejected(JSON.stringify(feedback)) });
    };

    const stepLabel = inp.stepName?.trim() || inp.step.id;
    for (let round = 1; round <= roundLimit; round++) {
      history.beginRound(messages.length, calls.length);
      const testPhaseGatePendingAtRoundStart =
        (V_MODEL_TEST_PHASES as readonly string[]).includes(inp.step.phase) &&
        toolMap.has('run_tests') &&
        !calls.some((call) => call.tool === 'run_tests');
      const qualityAssessmentBeforeRound = qualityAssessment;
      const qualityAssessmentRoundBeforeRound = qualityAssessmentRound;
      const changeRequestDispositionBeforeRound = changeRequestDisposition;
      const priorDiagnosisResponse = diagnosisResponse;
      let responseIdentity: ExecutionResponseIdentity | undefined;
      const rep = makeStreamReporter(
        `${stepLabel} ${role} round ${round}`,
        request.name,
        { enabled: this.opts.streamOutput === true },
      );
      // 另起一份本轮完整原始输出的拼接，以便 llm.chat 报错/超时/loop 被 abort 时仔细存证。
      // 上限 256KB，略大于 ollama 默认 maxOutputChars，只作为内存保护。
      const RAW_CAP = 256 * 1024;
      let rawAggregate = '';
      let provider: string | undefined;
      let text: string;
      try {
        const directRepairProbeRounds =
          directRepairProbeRoundsByGeneration.get(mutationGeneration) ?? 0;
        const allowNovelDirectRepairProbe =
          directRepairMode &&
          directRepairProbeRounds < directRepairProbeRoundBudget &&
          (!strictReadOnlyRecoveryMode || mutationGeneration > 0);
        const enforceRecoveryContract =
          debugWork && (
            strictReadOnlyRecoveryMode ||
            (readOnlyRecoveryMode && recoveryProbeFingerprints.size > 0) ||
            (
              directRepairMode &&
              (
                consecutiveReadOnlyRounds >= 1 ||
                unresolvedToolFailures.size > 0 ||
                directRepairProbeRounds > 0
              )
            )
          );
        const validateCompletionQuality = !!inp.step.qualityGate && lastMissingCount === 0;
        const validateDebuggerRecovery =
          debugWork && (
            enforceRecoveryContract ||
            (bugResolutionPlanRequired && !bugResolutionPlan?.trim())
          );
        const projectedHistory = history.project(messages, calls, {
          snippets: inp.contextSnippets,
          keyFiles: [...inp.step.inputs, ...(inp.ctx.contractBasisDocuments ?? [])],
          unresolvedErrors: [...new Set([...unresolvedToolFailures.values()].map(failure => failure.detail))],
          debug: !!inp.debugContext,
          locale,
        });
        const payload = validateExecutionTurnPayload({
          schemaVersion: 1, kind: 'step-execution-turn', templateVersion: EXECUTION_TURN_TEMPLATE_VERSION,
          locale, outputLocale: getLocale(), parseContext: { language: (inp.languageProfile ?? getLanguageProfile('python')).id }, round,
          promptContext: {
            runtimeEvidence: 'adaptive-v1',
            step: inp.step, work, ...(inp.role ? { role: inp.role } : {}), ...(inp.project ? { project: inp.project } : {}),
            baselineTestExecution: inp.baselineTestExecution,
            baselineTestExecutionReason: inp.baselineTestExecutionReason, contextSnippets: projectedHistory.snippets,
            acceptedContractChanges: inp.acceptedContractChanges,
            ticket: inp.ticket, changeRequest: inp.changeRequest, enhancement: inp.enhancement, debugContext: inp.debugContext,
            ctx: {
              allowedWrites: inp.ctx.allowedWrites, preserveExistingFiles: inp.ctx.preserveExistingFiles,
              ...(inp.ctx.inheritedTestAssets?.length ? { inheritedTestAssets: inp.ctx.inheritedTestAssets } : {}),
              ...(inp.ctx.contractBasisDocuments?.length ? { contractBasisDocuments: inp.ctx.contractBasisDocuments } : {}),
              rewriteExistingFiles: inp.ctx.rewriteExistingFiles,
              contextWindowTokens: inp.ctx.contextWindowTokens, responseTokenBudget: inp.ctx.responseTokenBudget,
              feedbackCharBudget: inp.ctx.feedbackCharBudget, readChunkBytes: inp.ctx.readChunkBytes,
              writeChunkBytes: inp.ctx.writeChunkBytes,
            },
          }, initialMissingOutputs,
          tools: inp.tools.map(tool => ({ name: tool.name, description: tool.description, argsSchema: tool.argsSchema })),
          validation: {
            completionQuality: validateCompletionQuality, debuggerRecovery: validateDebuggerRecovery,
            enforceRecoveryContract, requireBugResolutionPlanBeforeAction: bugResolutionPlanRequired && !bugResolutionPlan?.trim(),
            allowNovelReadOnlyProbes: (readOnlyRecoveryMode && !directRepairMode) || allowNovelDirectRepairProbe,
            basisDocumentReads: basisRefusedLastRound ? inp.ctx.contractBasisDocuments ?? [] : [],
            seenProbeFingerprints: [...recoveryProbeFingerprints], baselineExecutionDeferred: inp.baselineTestExecution === 'defer',
          },
        });
        const retainedToolDocs = payload.tools.map(tool =>
          `- ${tool.name}: ${describeToolForStep(tool, payload.promptContext.ctx, payload.promptContext.step)} args=${JSON.stringify(tool.argsSchema)}`,
        ).join('\n');
        const chatMessages = projectedHistory.messages;
        chatMessages[1] = { role: 'user', content: renderExecutionUserPrompt(payload.promptContext, retainedToolDocs,
          payload.initialMissingOutputs, payload.locale) };
        const chatOptions: RuleBusinessChatOptions = {
          responseFormat: 'json', temperature: 0.1, maxTokens: inp.ctx.responseTokenBudget,
          onProvider: (name) => { provider = name; },
          onProviderStart: (name, model) => {
            provider = name;
            rawAggregate = '';
            rep.reset();
            rep.setModel(`${name}/${model}`);
          },
          onToken: (chunk) => {
            if (rawAggregate.length < RAW_CAP) rawAggregate = (rawAggregate + chunk).slice(0, RAW_CAP);
            const rejectedEnvelopeKey = rejectedExecutionTurnEnvelopeKey(rawAggregate);
            if (rejectedEnvelopeKey) throw new ExecutionTurnEnvelopeError(rejectedEnvelopeKey, rawAggregate);
            rep.onToken(chunk);
          },
        };
        const response = await request.send({ payload, messages: chatMessages, options: chatOptions, signal: this.opts.signal,
          validate: (text) => { validateExecutionTurnResponse(text, payload); },
          onWindow: (window) => { Object.assign(inp.ctx, {
            contextWindowTokens: window.contextWindowTokens, responseTokenBudget: window.responseTokenBudget,
            feedbackCharBudget: window.feedbackCharBudget, readChunkBytes: window.readChunkBytes,
            writeChunkBytes: window.writeChunkBytes,
          }); },
        });
        this.opts.signal?.throwIfAborted();
        text = response.text;
        responseIdentity = response.responseIdentity;
        provider = response.provider;
        providers.add(provider);

      } catch (err) {
        rep.done('failed');
        // Storage loss is an infrastructure interruption, not model-output repair feedback.
        this.opts.signal?.throwIfAborted();
        if (err instanceof AuditPersistenceError || isCancellationError(err, this.opts.signal)) throw err;
        if (err instanceof ExecutionTurnRoundRefusal) {
          const terminal = await rejectProtocolRound(round, err.output, { code: err.code, stage: err.stage, ...err.details },
            err.details.feedback ?? { stage: err.stage }, provider,
            err.details.repairHint === 'response-truncated' ? 'response-truncated' : undefined);
          if (terminal) return terminal;
          continue;
        }
        const candidateRejection = isContentRejectionExhausted(err) || err instanceof ExecutionTurnProtocolError
          || err instanceof ExecutionTurnContractViolation || err instanceof ResponseValidationRejection;
        if (!candidateRejection && !isLLMRequestError(err)) {
          throw new ExecutionTurnRequestFailure({ stepId: inp.ctx.stepId ?? inp.step.id, work, role: inp.role, round }, { cause: err });
        }
        const errMsg = (err as Error).message;
        actualRounds = round;
        // Partial model output is diagnostic evidence, never a generated-project deliverable.
        let partialDump: string | undefined;
        try {
          if (inp.ctx.audit) {
            const dumpAbs = inp.ctx.audit.artifactPath(
              `llm-stream/${inp.step.id}-${role}-r${round}.txt`,
            );
            partialDump = dumpAbs;
            await fs.mkdir(path.dirname(dumpAbs), { recursive: true });
            await fs.writeFile(
              dumpAbs,
              `${t().audit.partialFailureHeader(errMsg)}\n${t().audit.streamLength(rawAggregate.length)}\n\n${rawAggregate}`,
              'utf8',
            );
          }
        } catch {
          /* best-effort */
        }
        await inp.ctx.audit?.executorTurn(inp.step.id, role, round, {
          thoughts: t().audit.llmChatFailedThought(errMsg),
          actions: [],
          done: false,
          raw: err instanceof ExecutionTurnProtocolError ? err.output : rawAggregate,
          provider,
        });
        if (err instanceof ExecutionTurnProtocolError) {
          parseFailures++;
          await inp.ctx.audit?.event('llm.error', 'Executor reply rejected by the full JSON protocol', {
            messageId: 'audit.executor_turn_protocol_rejected', stepId: inp.step.id, role, round, provider,
            client: request.name,
            code: err.code, protocol: err.protocol, diagnostic: err.diagnostic, stage: 'caller-validation',
          });
        }
        await inp.ctx.audit?.event(
          'llm.error',
          t().audit.llmChatAborted(inp.step.id, round, rawAggregate.length, errMsg),
          {
            messageId: 'audit.llm_chat_aborted',
            stepId: inp.step.id,
            role,
            round,
            partialDump,
            partialBytes: rawAggregate.length,
          },
        );
        // Only producer-typed content rejection enters the existing bounded grace path.
        if (isContentRejectionExhausted(err) || err instanceof ExecutionTurnProtocolError ||
          err instanceof ExecutionTurnContractViolation || err instanceof ResponseValidationRejection) {
          repeatedTurns++;
          consecutiveLowQualityRejections++;
          if (permissionAdaptationRound !== undefined && round > permissionAdaptationRound) {
            permissionBlockedReason ??=
              `permission_blocked: no permitted alternative was produced for ${[...deniedCapabilities].join(', ')}`;
            return permissionFailure(round, (await verifyOutputs(inp)).missing.length, permissionBlockedReason);
          }
          const verify = await verifyOutputs(inp);
          if (
            consecutiveLowQualityRejections < 2 &&
            round < hardRoundLimit
          ) {
            if (round >= roundLimit) {
              roundLimit = Math.min(hardRoundLimit, roundLimit + 1);
            }
            messages.push({
              role: 'assistant',
              content: JSON.stringify({
                thoughts: 'provider output rejected by the Debugger recovery contract',
                actions: [],
                done: false,
              }),
            });
            const prompts = tFor(getPromptLocale());
            messages.push({
              role: 'user',
              content: err instanceof ExecutionTurnProtocolError
                ? prompts.prompts.executorFeedbackProtocolRejected(JSON.stringify(err.diagnostic))
                : rejectedResponseRepairHint(err) === 'response-truncated'
                  ? prompts.llm.responseTruncatedGuidance
                  : prompts.prompts.executorFeedbackText.providerOutputRejected(truncate(errMsg, 1600)),
            });
            await inp.ctx.audit?.event(
              'note',
              `${inp.step.id} retained Debugger context after a low-quality provider response`,
              {
                messageId: 'audit.executor_low_quality_context_retained',
                stepId: inp.step.id,
                role,
                round,
                consecutiveLowQualityRejections,
                nextRoundLimit: roundLimit,
              },
            );
            continue;
          }
          const metrics = computeMetrics({
            rounds: actualRounds,
            parseFailures,
            repeatedTurns,
            calls,
            initialMissing,
            currentMissing: verify.missing.length,
            providers: [...providers],
          });
          return {
            success: false,
            rounds: round,
            toolCalls: calls,
            finalThought,
            bugResolutionPlan,
            error: errMsg,
            failure: agentContentRejectionFailure(err),
            metrics,
          };
        }
        throw err;
      }
      rep.done();
      consecutiveLowQualityRejections = 0;
      let turn: LLMTurn;
      try {
        turn = parseTurn(text);
      } catch (error) {
        if (!(error instanceof ExecutionTurnProtocolError)) throw error;
        const terminal = await rejectProtocolRound(round, text,
          { code: error.code, protocol: error.protocol, diagnostic: error.diagnostic, stage: 'post-chat' },
          error.diagnostic, provider);
        if (terminal) return terminal;
        continue;
      }
      finalThought = turn.thoughts;
      bugResolutionPlan = extractBugResolutionPlan(turn) ?? bugResolutionPlan;
      bugResolutionDisposition =
        extractBugResolutionDisposition(turn) ?? bugResolutionDisposition;
      const disposition = extractChangeRequestDisposition(turn);
      if (disposition) {
        changeRequestDisposition = disposition;
        diagnosisResponse = responseIdentity;
      }
      const rawTurnQualityAssessment = turn.qualityAssessment ?? turn.quality_assessment;
      const turnQualityAssessment = normalizeQualityAssessment(rawTurnQualityAssessment);
      if (rawTurnQualityAssessment !== undefined) {
        // A malformed current assessment must not inherit a valid assessment from an earlier turn.
        // Doing so hides the actual protocol error and can make a CR repeat forever.
        qualityAssessment = turnQualityAssessment;
        qualityAssessmentRound = turnQualityAssessment ? round : 0;
        qualityAssessmentShapeProblems = qualityAssessmentShapeIssues(rawTurnQualityAssessment);
      }
      const normalizedActions = normalizeActions(turn.actions, toolMap);
      let actions = normalizedActions.actions;
      if (debugWork && (readOnlyRecoveryMode || directRepairMode)) {
        const bounded = boundRecoveryProbeActions(actions);
        actions = bounded.actions;
        if (bounded.omitted > 0) {
          await inp.ctx.audit?.event(
            'note',
            `bounded Debugger recovery probes to ${bounded.kept} read-only action(s); omitted ${bounded.omitted}`,
            {
              messageId: 'audit.executor_recovery_probe_bound',
              stepId: inp.step.id,
              round,
              keptReadOnlyActions: bounded.kept,
              omittedReadOnlyActions: bounded.omitted,
            },
          );
        }
      }
      if (normalizedActions.invalid.length > 0) {
        parseFailures++;
        await inp.ctx.audit?.event(
          'note',
          `ignored ${normalizedActions.invalid.length} invalid action item(s) from LLM turn`,
          {
            messageId: 'audit.executor_invalid_actions_ignored',
            stepId: inp.step.id,
            role,
            round,
            invalidActions: normalizedActions.invalid.map((item) => ({
              index: item.index,
              error: item.result.error,
              raw: item.raw,
            })),
          },
        );
      }
      const repairOrVerificationRequested = actions.some((action) =>
        isRepairEvidenceTool(action.tool),
      );
      if (
        bugResolutionPlanRequired &&
        !bugResolutionPlan?.trim() &&
        (repairOrVerificationRequested || turn.done === true)
      ) {
        actualRounds = round;
        await inp.ctx.audit?.executorTurn(inp.step.id, role, round, {
          thoughts: turn.thoughts,
          actions: [],
          done: false,
          raw: text,
          provider,
        });
        await inp.ctx.audit?.event(
          'note',
          `${inp.step.id} rejected Debugger repair actions submitted before bugResolutionPlan`,
          {
            messageId: 'audit.executor_bug_resolution_plan_required_before_action',
            stepId: inp.step.id,
            role,
            round,
            rejectedActions: actions.map((action) => action.tool),
          },
        );
        if (round >= roundLimit && roundLimit < hardRoundLimit) {
          roundLimit = Math.min(hardRoundLimit, roundLimit + 1);
        }
        if (round < roundLimit) {
          messages.push({ role: 'assistant', content: compactTurnForHistory(turn, toolMap) });
          messages.push({ role: 'user', content: tFor(getPromptLocale()).prompts.executorFeedbackBugResolutionPlanMissing });
          continue;
        }
        const metrics = computeMetrics({
          rounds: actualRounds,
          parseFailures,
          repeatedTurns,
          calls,
          initialMissing,
          currentMissing: (await verifyOutputs(inp)).missing.length,
          providers: [...providers],
        });
        return {
          success: false,
          rounds: round,
          toolCalls: calls,
          finalThought,
          bugResolutionPlan,
          error: 'DEBUG bug-ticket repair rejected: bugResolutionPlan is required before repair or verification actions.',
          metrics,
        };
      }
      const actorRequestedNoActions = actions.length === 0;
      const missingRequiredOutputs = (await verifyOutputs(inp)).missing;
      const allowVerifiedChangeRequestNoop =
        turn.done === true &&
        actorRequestedNoActions &&
        canAcceptExplicitChangeRequestNoop(
          inp,
          ownedChangeRequestArtifacts,
          calls,
          qualityAssessment,
          changeRequestDisposition,
        );
      const automaticDevelopmentVerifications = await automaticDevelopmentVerificationActions({
        actions,
        phase: inp.step.phase,
        baselineTestExecution: inp.baselineTestExecution ?? 'execute',
        baselineTestVerified: baselineTestVerifiedMutationGeneration === mutationGeneration,
        missingRequiredOutputs,
        allowVerifiedChangeRequestNoop,
        language: profile.id,
        toolMap,
        ctx: inp.ctx,
      });
      if (automaticDevelopmentVerifications.length > 0) {
        actions = [...actions, ...automaticDevelopmentVerifications];
        await inp.ctx.audit?.event(
          'note',
          `${inp.step.id} appended development delivery verification gate(s) after mutation`,
          {
            messageId: 'audit.executor_automatic_development_verification',
            stepId: inp.step.id,
            role,
            round,
            phase: inp.step.phase,
            baselineTestExecution: inp.baselineTestExecution ?? 'execute',
            language: profile.id,
            actions: automaticDevelopmentVerifications,
          },
        );
      }
      const automaticTestPhaseVerifications = automaticTestPhaseVerificationActions({
        actions,
        phase: inp.step.phase,
        toolMap,
        calls,
      });
      if (automaticTestPhaseVerifications.length > 0) {
        actions = [...actions, ...automaticTestPhaseVerifications];
        await inp.ctx.audit?.event(
          'note',
          `${inp.step.id} appended the mandatory executable verification gate`,
          {
            messageId: 'audit.executor_automatic_test_phase_verification',
            stepId: inp.step.id,
            role,
            round,
            phase: inp.step.phase,
            actions: automaticTestPhaseVerifications,
          },
        );
      }
      let deferredPreVerificationActions: LLMAction[] = [];
      if (testPhaseGatePendingAtRoundStart) {
        const gate = actions.find((action) => action.tool === 'run_tests');
        const inspections = actions.filter((action) =>
          isPreVerificationInspectionAction(action) ||
          (action.tool !== 'run_tests' && !toolMap.has(action.tool)));
        const supplements = actions.filter((action) =>
          isVerificationSupplementAction(action, inp.ctx));
        deferredPreVerificationActions = actions.filter((action) =>
          action.tool !== 'run_tests' &&
          toolMap.has(action.tool) &&
          !isPreVerificationInspectionAction(action) &&
          !isVerificationSupplementAction(action, inp.ctx));
        // Risk supplements are authored before the gate and become immutable input to the run that
        // follows them. Every other mutation/report waits until the frozen suite has returned.
        actions = gate ? [...inspections, ...supplements, gate] : [...inspections, ...supplements];

        // A report, diagnosis, or CR disposition produced before this Step's executable gate is
        // speculative. Preserve only evidence from earlier verified rounds and make the model
        // consume this run_tests result before it can close the Step or write derived artifacts.
        qualityAssessment = qualityAssessmentBeforeRound;
        qualityAssessmentRound = qualityAssessmentRoundBeforeRound;
        changeRequestDisposition = changeRequestDispositionBeforeRound;
        diagnosisResponse = priorDiagnosisResponse;
        turn.qualityAssessment = undefined;
        turn.quality_assessment = undefined;
        turn.changeRequestDisposition = undefined;
        turn.change_request_disposition = undefined;
        turn.validationDefect = null;
        turn.validation_defect = null;
        turn.validationFailure = null;
        turn.validation_failure = null;
        turn.done = false;
        turn.actions = actions;

        if (deferredPreVerificationActions.length > 0) {
          await inp.ctx.audit?.event(
            'note',
            `${inp.step.id} deferred actions until the executable verification result is available`,
            {
              messageId: 'audit.executor_pre_verification_actions_deferred',
              stepId: inp.step.id,
              role,
              round,
              phase: inp.step.phase,
              deferredActions: deferredPreVerificationActions.map((action) => ({
                tool: action.tool,
                targets: actionTargetPaths(action.tool, action.args),
              })),
            },
          );
        }
      }
      actualRounds = round;
      // 解析失败 / 空响应：关键的"不健康"信号。
      if (!turn || (turn.thoughts === undefined && actions.length === 0 && turn.done === undefined)) {
        parseFailures++;
      }
      // 重复检测：与上一轮 actions 完全相同（且非空）→ 卡死信号。
      const actionsKey = JSON.stringify(actions);
      if (actions.length > 0 && lastActionsKey === actionsKey) {
        repeatedTurns++;
      }
      lastActionsKey = actionsKey;
      // 单 action 级重复：即使整体不一样，只要本轮包含已经尝试过的指纹，
      // 也视作"卡在同一坑"。LLM 常见模式：把同一无效 replace 拼到不同 action 列里。
      let perActionRepeats = 0;
      for (const a of actions) {
        const fp = JSON.stringify({ t: a.tool, a: a.args });
        const prev = actionFingerprints.get(fp) ?? 0;
        if (prev > 0) perActionRepeats++;
        actionFingerprints.set(fp, prev + 1);
      }
      // 一轮里有 ≥ 2 个 action 是旧指纹的重复 → 强信号；只 1 个不计入避免误伤。
      if (perActionRepeats >= 2) repeatedTurns++;
      const readOnlyRound = actions.length > 0 && actions.every(isReadOnlyOrProbeAction);
      const probeFingerprints = readOnlyRound
        ? actions.flatMap(recoveryProbeActionFingerprints)
        : [];
      const novelProbeFingerprints = probeFingerprints.filter(
        (fingerprint) => !recoveryProbeFingerprints.has(fingerprint),
      );
      const novelDiagnosticProbeRound =
        debugWork &&
        readOnlyRound &&
        novelProbeFingerprints.length > 0;
      if (directRepairMode && novelDiagnosticProbeRound) {
        directRepairProbeRoundsByGeneration.set(
          mutationGeneration,
          (directRepairProbeRoundsByGeneration.get(mutationGeneration) ?? 0) + 1,
        );
      }
      for (const fingerprint of probeFingerprints) {
        recoveryProbeFingerprints.add(fingerprint);
      }
      const noProgressRound = actions.length === 0 && turn.done !== true;
      if (noProgressRound) {
        consecutiveNoProgressRounds++;
      } else {
        consecutiveNoProgressRounds = 0;
      }
      if (readOnlyRound) {
        if (novelDiagnosticProbeRound) {
          consecutiveReadOnlyRounds = 0;
          readOnlyRecoveryRounds = readOnlyRecoveryMode ? 1 : 0;
        } else {
          consecutiveReadOnlyRounds++;
          if (readOnlyRecoveryMode) {
            readOnlyRecoveryRounds++;
          }
        }
      } else if (actions.length > 0) {
        consecutiveReadOnlyRounds = 0;
        readOnlyRecoveryRounds = 0;
      }
      // 把 LLM 本轮的"思考过程 + 计划行动"写入审计，作为交付时的可追溯材料
      await inp.ctx.audit?.executorTurn(inp.step.id, role, round, {
        thoughts: turn.thoughts,
        bugResolutionPlan,
        actions,
        done: turn.done === true,
        raw: text,
        provider,
      });
      const turnResults: Array<ToolResult & { tool: string }> = normalizedActions.invalid.map((item) => ({
        ...item.result,
        tool: item.result.tool,
      }));
      let repeatedVerificationFailure: string | undefined;
      let repeatedMutationFailure: string | undefined;
      let testGateFailure: ToolResult & { tool: string } | undefined;
      for (const item of normalizedActions.invalid) {
        calls.push({ tool: item.result.tool, ok: false, error: item.result.error });
      }
      // Before any write runs: what this turn does to an inherited test is judged as one change.
      const basisVerdicts = inp.ctx.contractBasisGate
        ? await inp.ctx.contractBasisGate.checkTurn(actions.map((action) =>
          isOutputMutationTool(action.tool) && toolMap.has(action.tool)
            ? { targets: actionTargetPaths(action.tool, action.args), basis: action.args.contractBasis, tool: action.tool, args: action.args }
            : undefined))
        : [];
      for (const [actionIndex, a] of actions.entries()) {
        if (
          a.tool === 'run_tests' &&
          successfulTestRequest?.generation === mutationGeneration &&
          successfulTestRequest.args === stableActionValue(a.args)
        ) {
          const summary = `Reused run_tests receipt ${successfulTestRequest.callId} for the identical request: ` +
            (successfulTestRequest.result.summary ?? 'See the retained execution result.');
          updateUnresolvedToolFailures(unresolvedToolFailures, a, successfulTestRequest.result, advisoryFailureTools, advisoryFailureRules);
          turnResults.push({ ...successfulTestRequest.result, tool: a.tool, summary });
          await inp.ctx.audit?.event('note', summary, {
            messageId: 'audit.executor_redundant_test_gate_reused',
            stepId: inp.step.id,
            phase: inp.step.phase,
            round,
            mutationGeneration,
            requestedArgs: a.args,
            originalCallId: successfulTestRequest.callId,
          });
          continue;
        }
        const exactVerificationKey = COMPLETION_VERIFICATION_TOOLS.has(a.tool)
          ? `${mutationGeneration}:${a.tool}:${stableActionValue(a.args)}`
          : undefined;
        const previousExactVerificationFailure = exactVerificationKey
          ? failedExactVerificationAttempts.get(exactVerificationKey)
          : undefined;
        // A change earlier in this turn that failed is not "nothing was changed": the run is skipped and
        // the model told why, but the attempt goes on. Ending it here threw away two live CODE attempts
        // whose run_tests came right after a malformed patch in the same reply.
        const failedChangeThisTurn = previousExactVerificationFailure
          ? turnResults.find((result) => !result.ok && isOutputMutationTool(result.tool))
          : undefined;
        if (failedChangeThisTurn) {
          const skipped = tFor(getPromptLocale()).prompts.executorFeedbackText
            .verificationSkippedAfterFailedChange(failedChangeThisTurn.tool);
          turnResults.push({ tool: a.tool, ok: false, error: skipped });
          await inp.ctx.audit?.event('note', skipped, {
            messageId: 'audit.executor_verification_skipped_after_failed_change',
            stepId: inp.step.id,
            phase: inp.step.phase,
            round,
            mutationGeneration,
            failedChangeTool: failedChangeThisTurn.tool,
            action: a,
          });
          continue;
        }
        if (previousExactVerificationFailure) {
          repeatedVerificationFailure =
            `verification command repeated without a successful mutation: ${verificationActionLabel(a)}; ` +
            `latest failure: ${truncate(previousExactVerificationFailure.error ?? previousExactVerificationFailure.summary ?? 'unknown error', 1000)}; ` +
            'the duplicate command was not executed again; resolve the reported failure before repeating this command.' +
            await owedOutputsSuffix(inp);
          updateUnresolvedToolFailures(unresolvedToolFailures, a, previousExactVerificationFailure, advisoryFailureTools, advisoryFailureRules);
          turnResults.push({
            ...previousExactVerificationFailure,
            tool: a.tool,
            ok: false,
            error: repeatedVerificationFailure,
          });
          await inp.ctx.audit?.event('note', repeatedVerificationFailure, {
            messageId: 'audit.executor_duplicate_verification_blocked',
            stepId: inp.step.id,
            phase: inp.step.phase,
            round,
            mutationGeneration,
            action: a,
          });
          continue;
        }
        const selectedTool = toolMap.get(a.tool);
        if (!selectedTool) {
          const r = { ok: false, error: `tool not allowed for this step: ${a.tool}` };
          updateUnresolvedToolFailures(unresolvedToolFailures, a, r, advisoryFailureTools, advisoryFailureRules,
            { executionStatus: 'tool-not-allowed' });
          calls.push({ tool: a.tool, args: a.args, ok: false, error: r.error,
            executionStatus: 'tool-not-allowed' });
          turnResults.push({ ...r, tool: a.tool });
          await inp.ctx.audit?.event('tool.call', t().audit.toolDenied(a.tool), {
            messageId: 'audit.tool_denied', stepId: inp.step.id, tool: a.tool,
          });
          continue;
        }
        // Before any permission prompt: a write no contract allows should not reach the user. It is
        // answered as a failed call, so every later count and record treats it as one.
        const basisVerdict = basisVerdicts[actionIndex];
        const basisRefusal = basisVerdict && 'error' in basisVerdict ? basisVerdict : undefined;
        const callId = randomUUID();
        const permission = buildPermissionRequest(a.tool, a.args, inp.step.id, inp.ctx.language, stepLabel);
        if (permission) permission.id = callId;
        await inp.ctx.onToolEvent?.({
          callId,
          status: 'started',
          stepId: inp.step.id,
          stepName: stepLabel,
          tool: a.tool,
          target: actionTargetPaths(a.tool, a.args).join(', ') || undefined,
          args: a.args,
          patch: a.tool === 'apply_patch' && typeof a.args.patch === 'string' ? a.args.patch : undefined,
        });
        if (permission && inp.ctx.requestPermission && !basisRefusal) {
          const requestedCapability = `${permission.operationType}:${permission.target}`;
          const decision = deniedCapabilities.has(requestedCapability)
            ? {
                approved: false,
                outcome: 'denied' as const,
                reason: 'capability was already denied during this run',
                capability: requestedCapability,
                cached: true,
              }
            : await inp.ctx.requestPermission(permission);
          if (!decision.approved) {
            const capability = decision.capability ?? requestedCapability;
            const repeatedAfterAdaptation = permissionAdaptationRound !== undefined && round > permissionAdaptationRound;
            deniedCapabilities.add(capability);
            permissionAdaptationRound ??= round;
            // The permission wait and decision complete this round. Guarantee exactly one later
            // model turn for protocol-correction adaptation even when denial arrives at the nominal round limit.
            if (round >= roundLimit && roundLimit < hardRoundLimit) {
              roundLimit = Math.min(hardRoundLimit, roundLimit + 1);
            }
            const r = {
              ok: false,
              error: `permission ${decision.outcome ?? 'denied'} for ${permission.operationType}: ${permission.target}` +
                (decision.reason ? ` (${decision.reason})` : ''),
            };
            if (repeatedAfterAdaptation) {
              permissionBlockedReason =
                `permission_blocked: the one allowed adaptation still requires denied capability ${capability}`;
            }
            updateUnresolvedToolFailures(unresolvedToolFailures, a, r, advisoryFailureTools, advisoryFailureRules,
              { executionStatus: 'permission-blocked', permissionOperation: permission.operationType });
            await inp.ctx.audit?.event('tool.result', t().audit.toolResult(a.tool, false, r.error), {
              messageId: 'audit.tool_result',
              stepId: inp.step.id,
              tool: a.tool,
              ok: false,
              permissionDenied: true,
            });
            calls.push({ callId, tool: a.tool, args: a.args, ok: false, error: r.error,
              executionStatus: 'permission-blocked' });
            turnResults.push({ ...r, tool: a.tool });
            await inp.ctx.onToolEvent?.({
              callId,
              status: 'completed',
              stepId: inp.step.id,
              stepName: stepLabel,
              tool: a.tool,
              target: permission.target,
              ok: false,
              error: r.error,
            });
            continue;
          }
        }
        await inp.ctx.audit?.event('tool.call', t().audit.toolCalled(a.tool), {
          messageId: 'audit.tool_called', stepId: inp.step.id, tool: a.tool, args: a.args,
        });
        const toolReporter = makeStreamReporter(
          t().stream.toolExecution(stepLabel, a.tool),
          t().stream.toolRunner,
          { enabled: this.opts.streamOutput === true },
        );
        const r: ToolResult = basisRefusal
          ? { ok: false, error: basisRefusal.error, code: 'contract_basis_refused' }
          : await safeRunTool(selectedTool, a.args, inp.ctx);
        toolReporter.done(r.ok ? 'done' : 'failed');
        await syncSandboxIfManifestWritten(a, r, inp.ctx);
        updateUnresolvedToolFailures(unresolvedToolFailures, a, r, advisoryFailureTools, advisoryFailureRules);
        const successfulMutation = didPerformSuccessfulMutation(a, r);
        if (successfulMutation || a.tool === 'run_tests') {
          const scope = ranSelectorsKey(a, r);
          failedGate = scope?.selectors.length && !r.ok && !r.code && isPlainRecord(r.data) &&
            r.data.exitCode === 1 && r.data.timedOut === false
            ? { callId, key: scope.key, reason: r.error ?? r.summary ?? 'Test gate failed.' } : undefined;
        }
        // Only now: a basis covers a change that happened, never a write refused or denied on the way.
        // Every write of a judged group has to run for the group to count, including one that found
        // the file already as wanted; the gate registers only once all of them have.
        if (r.ok && basisVerdict && 'record' in basisVerdict) await basisVerdict.record();
        if (successfulMutation) {
          const hadPendingVerification = mutationGeneration > verifiedMutationGeneration;
          const baselineWasVerified = baselineTestVerifiedMutationGeneration === mutationGeneration;
          const requiresExecutionVerification = mutationRequiresExecutionVerification(
            a,
            r,
            inp.baselineTestExecution === 'defer',
          );
          mutationGeneration++;
          if (!hadPendingVerification && !requiresExecutionVerification) {
            verifiedMutationGeneration = mutationGeneration;
          }
          if (baselineWasVerified && !requiresExecutionVerification) {
            baselineTestVerifiedMutationGeneration = mutationGeneration;
            if (successfulTestRequest) successfulTestRequest.generation = mutationGeneration;
          }
        }
        if (isOutputMutationTool(a.tool)) {
          const mutationKey = `${mutationGeneration}:${JSON.stringify({ tool: a.tool, args: a.args })}`;
          if (successfulMutation) {
            failedMutationAttempts.delete(mutationKey);
          } else if (!r.ok && shouldTrackRepeatedMutationFailure(r)) {
            const count = (failedMutationAttempts.get(mutationKey) ?? 0) + 1;
            failedMutationAttempts.set(mutationKey, count);
            if (count >= 2 && !advisoryFailureTools.has(a.tool)) {
              repeatedMutationFailure =
                `mutation action repeated without a successful mutation: ${a.tool} ${truncate(stableActionValue(a.args), 600)}; ` +
                `latest failure: ${truncate(r.error ?? r.summary ?? 'unknown error', 1000)}; ` +
                'next attempt must use corrected arguments or a different repair strategy.';
            }
          }
        }
        if (COMPLETION_VERIFICATION_TOOLS.has(a.tool)) {
          const verificationKey = `${mutationGeneration}:${verificationActionKey(a)}`;
          if (r.ok) {
            failedVerificationAttempts.delete(verificationKey);
            if (exactVerificationKey) failedExactVerificationAttempts.delete(exactVerificationKey);
            verifiedMutationGeneration = mutationGeneration;
            if (a.tool === 'run_tests') {
              baselineTestVerifiedMutationGeneration = mutationGeneration;
              successfulTestRequest = { generation: mutationGeneration, args: stableActionValue(a.args), callId, result: r };
            }
          } else if (isUnownedStepFailure(r.code)) {
            // Nothing the Step can do makes this command succeed: the manifest is another Step's
            // declared output. Counting the repeat as no-progress fails the attempt for a condition
            // it does not own — the third guard to have needed telling.
            failedVerificationAttempts.delete(verificationKey);
          } else {
            if (exactVerificationKey) {
              failedExactVerificationAttempts.set(
                exactVerificationKey,
                r,
              );
            }
            const count = (failedVerificationAttempts.get(verificationKey) ?? 0) + 1;
            failedVerificationAttempts.set(verificationKey, count);
            if (count >= 2 && !advisoryFailureTools.has(a.tool)) {
              repeatedVerificationFailure =
                `verification command repeated without a successful mutation: ${verificationActionLabel(a)}; ` +
                `latest failure: ${truncate(r.error ?? r.summary ?? 'unknown error', 1000)}; ` +
                'next attempt must patch/write before rerunning this command.' +
                await owedOutputsSuffix(inp);
            }
          }
        }
        if (r.ok && isRepairEvidenceTool(a.tool) && (
          !isOutputMutationTool(a.tool) || successfulMutation
        )) {
          repairEvidence = true;
        }
        await inp.ctx.audit?.event('tool.result', t().audit.toolResult(a.tool, r.ok, r.summary ?? r.error ?? ''), {
          messageId: 'audit.tool_result',
          stepId: inp.step.id,
          callId,
          tool: a.tool,
          ok: r.ok,
          ...(r.summary === undefined ? {} : { summary: r.summary }),
          // Keep the raw data from receipts the model-facing history may compact.
          ...(RETAINED_HISTORY_TOOL_DATA.has(a.tool) && r.data !== undefined ? { result: r.data } : {}),
          // The message shows the summary when there is one, which for a runner is its output tail;
          // the tool's diagnosis and the code callers branch on would otherwise be in no record.
          ...(r.ok ? {} : { ...(r.error ? { error: r.error } : {}), ...(r.code ? { code: r.code } : {}) }),
        }, { persistence: 'required' });
        const changedFiles = r.ok ? changedFilesForAction(a.tool, a.args, r) : [];
        await inp.ctx.onToolEvent?.({
          callId,
          status: 'completed',
          stepId: inp.step.id,
          stepName: stepLabel,
          tool: a.tool,
          target: actionTargetPaths(a.tool, a.args).join(', ') || undefined,
          ok: r.ok,
          summary: r.summary,
          error: r.error,
          changedFiles: r.ok ? changedFiles : undefined,
        });
        const call = {
          callId,
          tool: a.tool,
          args: a.args,
          ok: r.ok,
          summary: r.summary,
          error: r.error,
          code: r.code,
          data: r.data,
        };
        calls.push(call);
        const receipt = { ...r, tool: a.tool };
        history.observe(receipt, call, successfulMutation
          ? [...changedFiles, ...(isPlainRecord(r.data) && typeof r.data.path === 'string' ? [r.data.path] : []),
            ...(a.tool === 'add_dependency' ? [profile.manifestFile] : [])]
          : []);
        turnResults.push(receipt);
        // A path Runtime owns leads outside the project: no action of this Step can change that and
        // the access cannot be authorised, so the attempt stops as permission blocked rather than
        // reading the refusal as a failing suite or retrying it.
        if (r.code === 'runtime_path_outside_project') {
          permissionBlockedReason = `permission_blocked: ${r.error ?? a.tool}`;
          return permissionFailure(round, (await verifyOutputs(inp)).missing.length, permissionBlockedReason);
        }
        const isFailedVerificationAction = a.tool === 'run_tests';
        if (
          isFailedVerificationAction &&
          !r.ok &&
          r.code !== 'manifest_missing' &&
          // A run that reached no verdict is the Step's invocation to correct, not a product defect.
          !isTestRunWithoutVerdict(r.code) &&
          // Nor is a failure confined to this Step's own supplements: only it can repair them, and
          // stopping here first means it never does. A live INTEGRATION_TEST Step read its failing
          // supplement and reran the suite in one turn, six attempts running, and was stopped each
          // time before it could edit the expectation it had already diagnosed as wrong.
          !failuresConfinedToOwnSupplements(r, ownedSupplementRoots(inp.ctx)) &&
          (V_MODEL_TEST_PHASES as readonly string[]).includes(inp.step.phase) &&
          !advisoryFailureTools.has(a.tool)
        ) {
          testGateFailure = { ...r, tool: a.tool };
          break;
        }
      }
      basisRefusedLastRound = turnResults.some((result) => result.code === 'contract_basis_refused');
      if (deferredPreVerificationActions.length > 0 && !testGateFailure) {
        turnResults.push({
          tool: 'verification_order',
          ok: true,
          summary:
            `deferred ${deferredPreVerificationActions.length} action(s): consume the current ` +
            'run_tests result first, then derive diagnostics, reports, or changes in the next round',
        });
      }
      if (actions.length > 0 || normalizedActions.invalid.length > 0) {
        lastToolActionRound = round;
      }
      if (testGateFailure) {
        const verify = await verifyOutputs(inp);
        const assertedValidationDefect = extractValidationDefect(turn);
        const validationDefect = assertedValidationDefect ??
          validationDefectFromTestFailure(inp.step.phase, testGateFailure, inp.ctx.testGateArgs ?? []);
        const metrics = computeMetrics({
          rounds: actualRounds,
          parseFailures,
          repeatedTurns,
          calls,
          initialMissing,
          currentMissing: verify.missing.length,
          providers: [...providers],
        });
        await inp.ctx.audit?.event(
          'note',
          `${inp.step.id} stopped after its executable test gate failed`,
          {
            messageId: 'audit.executor_test_failure_ticket_handoff',
            stepId: inp.step.id,
            phase: inp.step.phase,
            round,
            validationDefect,
          },
        );
        return {
          success: false,
          rounds: round,
          toolCalls: calls,
          finalThought,
          bugResolutionPlan,
          validationDefect,
          changeRequestDisposition: validationDefectFromChangeRequestDisposition(inp, changeRequestDisposition)?.disposition,
          diagnosisResponse,
          validationDefectSource: assertedValidationDefect ? 'role-asserted' : 'gate-rendered',
          error: `validation defect reported: ${validationDefect}`,
          metrics,
        };
      }
      const verify = await verifyOutputs(inp);
      const mutationSucceededThisRound = actions.some((action, index) =>
        didPerformSuccessfulMutation(action, turnResults[normalizedActions.invalid.length + index]!)
      );
      if (verify.missing.length < lastMissingCount) {
        lastMissingCount = verify.missing.length;
        missingOutputStallRounds = 0;
      } else if (
        !verify.ok &&
        initialMissing > 0 &&
        mutationSucceededThisRound &&
        !readOnlyRound &&
        unresolvedToolFailures.size === 0
      ) {
        missingOutputStallRounds++;
      }
      // The limit hands the paired source phase a repair; a run with no verdict gives it none to make.
      if (
        turnResults.some((r) => r.tool === 'run_tests' && !r.ok && !isTestRunWithoutVerdict(r.code) &&
          !failuresConfinedToOwnSupplements(r, ownedSupplementRoots(inp.ctx))) &&
        !advisoryFailureTools.has('run_tests')
      ) {
        failedTestRunRounds++;
      }
      if (repeatedMutationFailure) {
        const metrics = computeMetrics({
          rounds: actualRounds,
          parseFailures,
          repeatedTurns,
          calls,
          initialMissing,
          currentMissing: verify.missing.length,
          providers: [...providers],
        });
        await inp.ctx.audit?.event('note', repeatedMutationFailure, {
          messageId: 'audit.executor_repeated_mutation_without_progress',
          stepId: inp.step.id,
          phase: inp.step.phase,
          round,
          mutationGeneration,
        });
        return {
          success: false,
          rounds: round,
          toolCalls: calls,
          finalThought,
          bugResolutionPlan,
          qualityAssessment,
          error: repeatedMutationFailure,
          metrics,
        };
      }
      const reportedValidationDefect = extractValidationDefect(turn);
      const contradictedChangeRequest = validationDefectFromChangeRequestDisposition(inp, changeRequestDisposition);
      const validationDefect = reportedValidationDefect ?? contradictedChangeRequest?.message;
      const currentExecutableFailure = calls.some((call) => !call.ok && call.tool === 'run_tests');
      const supportedValidationDefect = validationDefect && (
        ((V_MODEL_TEST_PHASES as readonly string[]).includes(inp.step.phase) &&
          (currentExecutableFailure ||
            (!!reportedValidationDefect && hasSuccessfulCompletionVerification(calls)))) ||
        (inp.changeRequest?.originFailures.length ?? 0) > 0
      );
      const unsupportedValidationDefect = validationDefect && !supportedValidationDefect
        ? validationDefect
        : undefined;
      // A malformed assessment is not an absent one: name what is wrong with it, not every field.
      const qualityAssessmentMissing = !qualityAssessment && qualityAssessmentShapeProblems.length > 0
        ? qualityAssessmentShapeProblems
        : missingQualityAssessmentFields(
          inp.step,
          qualityAssessment,
          qualityAssessmentRound > lastToolActionRound,
          { baselineExecutionDeferred: inp.baselineTestExecution === 'defer' },
        );
      // Only a final post-tool diagnosis of this candidate can accompany the failed gate to PM.
      const diagnosedGate = failedGate && turn.done && actions.length === 0 && actorRequestedNoActions &&
        qualityAssessmentRound === round && qualityAssessmentRound > lastToolActionRound &&
        qualityAssessmentMissing.length === 0 && qualityAssessment?.findings?.length && verify.ok &&
        (V_MODEL_TEST_PHASES as readonly string[]).includes(inp.step.phase) &&
        unresolvedToolFailures.size === 1 && unresolvedToolFailures.has(failedGate.key) ? failedGate : undefined;
      if (supportedValidationDefect || diagnosedGate) {
        const metrics = computeMetrics({
          rounds: actualRounds,
          parseFailures,
          repeatedTurns,
          calls,
          initialMissing,
          currentMissing: verify.missing.length,
          providers: [...providers],
        });
        await inp.ctx.audit?.event(
          'note',
          `${inp.step.id} reported an evidence-backed defect that requires PM routing`,
          {
            messageId: 'audit.executor_validation_defect',
            stepId: inp.step.id,
            phase: inp.step.phase,
            round,
            validationDefect,
            ...(diagnosedGate ? { diagnosedTestCallId: diagnosedGate.callId, findings: qualityAssessment?.findings } : {}),
          },
        );
        return {
          success: false,
          rounds: round,
          toolCalls: calls,
          finalThought,
          bugResolutionPlan,
          changeRequestDisposition: contradictedChangeRequest?.disposition ?? (diagnosedGate ? disposition : undefined),
          diagnosisResponse,
          ...(supportedValidationDefect ? { validationDefect, validationDefectSource: 'role-asserted' as const } : {}),
          ...(diagnosedGate ? { diagnosedTestCallId: diagnosedGate.callId, qualityAssessment } : {}),
          error: diagnosedGate?.reason ?? `validation defect reported: ${validationDefect}`,
          metrics,
        };
      }
      if (unsupportedValidationDefect) {
        await inp.ctx.audit?.event(
          'note',
          `${inp.step.id} rejected a validation defect without failed executable evidence`,
          {
            messageId: 'audit.executor_validation_defect_evidence_required',
            stepId: inp.step.id,
            phase: inp.step.phase,
            round,
            validationDefect: unsupportedValidationDefect,
          },
        );
      }
      let repairGateOk = !repairRequired ||
        repairEvidence ||
        canAcceptOutputCompletionRecovery(inp, initialMissing);
      const bugResolutionPlanOk = !bugResolutionPlanRequired || !!bugResolutionPlan?.trim();
      const verifiedCompletion = !turn.done && hasSuccessfulCompletionVerification(calls);
      const outputCompletionRecovery = verify.ok && canAcceptOutputCompletionRecovery(inp, initialMissing);
      const declarativeOutputCompletion =
        !turn.done &&
        verify.ok &&
        isDeclarativeOutputPhase(inp.step.phase) &&
        turnResults.some((result) => result.ok && isOutputMutationTool(result.tool));
      const invalidCompletionRound =
        turn.done === true &&
        actions.length === 0 &&
        verify.ok &&
        qualityAssessmentMissing.length > 0;
      if (invalidCompletionRound) {
        consecutiveInvalidCompletionRounds++;
      } else {
        consecutiveInvalidCompletionRounds = 0;
      }
      const supersededContractFailures =
        repairEvidence &&
        hasSuccessfulCompletionVerification(calls) &&
        hasOnlySupersededToolContractFailures(unresolvedToolFailures);
      const nonBlockingPhaseVerificationFailures =
        verify.ok &&
        (V_MODEL_DEVELOPMENT_PHASES as readonly string[]).includes(inp.step.phase) &&
        qualityAssessmentMissing.length === 0 &&
        hasOnlyUnauthorizedVerificationFailures(unresolvedToolFailures);
      const reportedQualityGateFailure =
        turn.done === true &&
        actions.length === 0 &&
        verify.ok &&
        (V_MODEL_TEST_PHASES as readonly string[]).includes(inp.step.phase) &&
        qualityAssessment !== undefined &&
        qualityAssessment.gaps.length > 0 &&
        unresolvedToolFailures.size > 0 &&
        qualityAssessmentMissing.length === 0;
      const deferredVerificationCompletion =
        turn.done === true &&
        verify.ok &&
        repairEvidence &&
        qualityAssessmentMissing.length === 0 &&
        canAcceptDeferredVerificationFailure(
          inp,
          unresolvedToolFailures,
          qualityAssessment,
        );
      const deferredNoopHandoff =
        turn.done === true &&
        actions.length === 0 &&
        verify.ok &&
        qualityAssessmentMissing.length === 0 &&
        unresolvedToolFailures.size === 0 &&
        canAcceptDeferredNoopHandoff(
          inp,
          initialMissing,
          calls,
          qualityAssessment,
          bugResolutionDisposition,
        );
      const invalidChangeRequestDisposition = classifyInvalidChangeRequestDisposition(
        inp,
        ownedChangeRequestArtifacts,
        calls,
        changeRequestDisposition,
      );
      const explicitChangeRequestNoop =
        turn.done === true &&
        actorRequestedNoActions &&
        verify.ok &&
        qualityAssessmentMissing.length === 0 &&
        !invalidChangeRequestDisposition &&
        canAcceptExplicitChangeRequestNoop(
          inp,
          ownedChangeRequestArtifacts,
          calls,
          qualityAssessment,
          changeRequestDisposition,
        );
      const appliedChangeRequestDisposition =
        changeRequestDisposition?.outcome === 'applied' &&
        (repairEvidence || hasSuccessfulCompletionVerification(calls));
      const changeRequestDispositionOk =
        !inp.changeRequest || explicitChangeRequestNoop || appliedChangeRequestDisposition;
      repairGateOk = repairGateOk || deferredNoopHandoff || explicitChangeRequestNoop;
      const missingOwnedCrMutation =
        changeRequestMutationRequired &&
        turn.done === true &&
        actions.length === 0 &&
        verify.ok &&
        !repairEvidence &&
        !explicitChangeRequestNoop;
      consecutiveMissingCrMutationRounds = missingOwnedCrMutation
        ? consecutiveMissingCrMutationRounds + 1
        : 0;
      const unresolvedFailuresOk =
        unresolvedToolFailures.size === 0 ||
        hasOnlyPermissionControlFailures(unresolvedToolFailures) ||
        (outputCompletionRecovery && hasOnlyUntargetedToolContractFailures(unresolvedToolFailures)) ||
        supersededContractFailures ||
        nonBlockingPhaseVerificationFailures ||
        reportedQualityGateFailure ||
        deferredVerificationCompletion ||
        (explicitChangeRequestNoop &&
          hasOnlyExplicitNoopSupersededFailures(unresolvedToolFailures));
      const completionSignal =
        turn.done ||
        verifiedCompletion ||
        outputCompletionRecovery ||
        declarativeOutputCompletion;
      completionSignaled = completionSignaled || completionSignal;
      if (
        completionSignal &&
        verify.ok &&
        unresolvedFailuresOk &&
        repairGateOk &&
        bugResolutionPlanOk &&
        changeRequestDispositionOk &&
        qualityAssessmentMissing.length === 0
      ) {
        const acceptedQualityAssessment = deferredVerificationCompletion || deferredNoopHandoff
          ? normalizeDeferredVerificationAssessment(
              qualityAssessment!,
              inp.debugContext!.deferredVerificationScope!,
            )
          : qualityAssessment;
        if (deferredVerificationCompletion) {
          await inp.ctx.audit?.event(
            'note',
            `accepted ${inp.step.id} with paired verification deferred to downstream Change Requests`,
            {
              messageId: 'audit.executor_deferred_verification_completion',
              stepId: inp.step.id,
              phase: inp.step.phase,
              verificationStepId: inp.debugContext!.deferredVerificationScope!.stepId,
              verificationPhase: inp.debugContext!.deferredVerificationScope!.phase,
              blockedBy: acceptedQualityAssessment?.blockedBy,
            },
          );
        }
        if (deferredNoopHandoff) {
          await inp.ctx.audit?.event(
            'note',
            `accepted ${inp.step.id} as an aligned upstream no-op and handed the correction downstream`,
            {
              messageId: 'audit.executor_deferred_noop_handoff',
              stepId: inp.step.id,
              phase: inp.step.phase,
              verificationStepId: inp.debugContext!.deferredVerificationScope!.stepId,
              verificationPhase: inp.debugContext!.deferredVerificationScope!.phase,
              blockedBy: acceptedQualityAssessment?.blockedBy,
            },
          );
        }
        if (explicitChangeRequestNoop) {
          await inp.ctx.audit?.event(
            'note',
            `accepted ${inp.step.id} as an explicit not-applicable Change Request application`,
            {
              messageId: 'audit.executor_change_request_not_applicable',
              stepId: inp.step.id,
              phase: inp.step.phase,
              ticketId: inp.changeRequest?.id,
              affectedArtifacts: inp.changeRequest?.contractDelta.affectedArtifacts,
              ownedAffectedArtifacts: ownedChangeRequestArtifacts,
              rationale: changeRequestDisposition?.rationale,
              reasonCategory: changeRequestDisposition?.reasonCategory,
              evidence: changeRequestDisposition?.evidence,
            },
          );
        }
        if (declarativeOutputCompletion) {
          await inp.ctx.audit?.event(
            'note',
            `accepted ${inp.step.phase} completion after successful output mutation and output verification`,
            {
              messageId: 'audit.executor_declarative_output_completion',
              stepId: inp.step.id,
              round,
              phase: inp.step.phase,
              outputs: inp.step.outputs,
            },
          );
        }
        const metrics = computeMetrics({
          rounds: actualRounds,
          parseFailures,
          repeatedTurns,
          calls,
          initialMissing,
          currentMissing: verify.missing.length,
          providers: [...providers],
        });
        return {
          success: true,
          rounds: round,
          toolCalls: calls,
          finalThought,
          bugResolutionPlan,
          bugResolutionDisposition,
          changeRequestDisposition,
          qualityAssessment: acceptedQualityAssessment,
          metrics,
        };
      }
      if (
        permissionAdaptationRound !== undefined &&
        round > permissionAdaptationRound &&
        actions.length === 0
      ) {
        permissionBlockedReason ??=
          `permission_blocked: no permitted alternative was produced for ${[...deniedCapabilities].join(', ')}`;
      }
      if (permissionBlockedReason) {
        return permissionFailure(round, verify.missing.length, permissionBlockedReason);
      }
      if (consecutiveMissingCrMutationRounds >= 2) {
        const error =
          `change-request completion rejected for ${inp.step.id}: the Step owns affected artifacts ` +
          `${ownedChangeRequestArtifacts.join(', ')}, but two completion rounds supplied only existence/read evidence ` +
          'and no incremental mutation; the accepted contract delta remains unapplied.';
        const metrics = computeMetrics({
          rounds: actualRounds,
          parseFailures,
          repeatedTurns: repeatedTurns + 1,
          calls,
          initialMissing,
          currentMissing: verify.missing.length,
          providers: [...providers],
        });
        await inp.ctx.audit?.event('note', error, {
          messageId: 'audit.executor_change_request_mutation_missing',
          stepId: inp.step.id,
          phase: inp.step.phase,
          ticketId: inp.changeRequest?.id,
          affectedArtifacts: ownedChangeRequestArtifacts,
        });
        return {
          success: false,
          rounds: round,
          toolCalls: calls,
          finalThought,
          qualityAssessment,
          error,
          metrics,
        };
      }
      if (consecutiveInvalidCompletionRounds >= INVALID_COMPLETION_ROUND_LIMIT) {
        repeatedTurns++;
        const metrics = computeMetrics({
          rounds: actualRounds,
          parseFailures,
          repeatedTurns,
          calls,
          initialMissing,
          currentMissing: verify.missing.length,
          providers: [...providers],
        });
        const error =
          `model returned done=true with actions=[] but an incomplete qualityAssessment for ` +
          `${consecutiveInvalidCompletionRounds} consecutive rounds; ` +
          'this is an invalid completion loop, so the attempt is stopping before it consumes more tokens. ' +
          `Missing: ${qualityAssessmentMissing.join(', ')}.`;
        await inp.ctx.audit?.event('note', error, {
          messageId: 'audit.executor_invalid_completion_guard',
          stepId: inp.step.id,
          round,
          consecutiveInvalidCompletionRounds,
          qualityAssessmentMissing,
        });
        return {
          success: false,
          rounds: round,
          toolCalls: calls,
          finalThought,
          bugResolutionPlan,
          qualityAssessment,
          error,
          failure: agentExecutionStallFailure('invalid-completion-loop', error,
            { consecutiveInvalidCompletionRounds, qualityAssessmentMissing }),
          metrics,
        };
      }
      if (this.opts.maxFailedTestRuns && failedTestRunRounds >= this.opts.maxFailedTestRuns) {
        const metrics = computeMetrics({
          rounds: actualRounds,
          parseFailures,
          repeatedTurns,
          calls,
          initialMissing,
          currentMissing: verify.missing.length,
          providers: [...providers],
        });
        const error =
          `run_tests failed ${failedTestRunRounds} time(s) in this step; ` +
          'stopping the test step so the V-model rollback can repair the paired source phase.';
        await inp.ctx.audit?.event('note', error, {
          messageId: 'audit.executor_test_gate_limit',
          stepId: inp.step.id,
          round,
          failedTestRunRounds,
          maxFailedTestRuns: this.opts.maxFailedTestRuns,
        });
        return { success: false, rounds: round, toolCalls: calls, finalThought, bugResolutionPlan, error, metrics };
      }
      if (repeatedVerificationFailure) {
        const metrics = computeMetrics({
          rounds: actualRounds,
          parseFailures,
          repeatedTurns,
          calls,
          initialMissing,
          currentMissing: verify.missing.length,
          providers: [...providers],
        });
        await inp.ctx.audit?.event('note', repeatedVerificationFailure, {
          messageId: 'audit.executor_repeated_verification_without_mutation',
          stepId: inp.step.id,
          phase: inp.step.phase,
          round,
          mutationGeneration,
        });
        return {
          success: false,
          rounds: round,
          toolCalls: calls,
          finalThought,
          bugResolutionPlan,
          qualityAssessment,
          error: repeatedVerificationFailure,
          metrics,
        };
      }
      if (missingOutputStallRounds >= MISSING_OUTPUT_STALL_ROUND_LIMIT) {
        repeatedTurns++;
        const metrics = computeMetrics({
          rounds: actualRounds,
          parseFailures,
          repeatedTurns,
          calls,
          initialMissing,
          currentMissing: verify.missing.length,
          providers: [...providers],
        });
        const error =
          `write/progress actions did not reduce missing outputs for ${missingOutputStallRounds} rounds; ` +
          `missing outputs: ${verify.missing.join(', ')}. ` +
          'Next attempt must create those exact outputs before rewriting already-existing files.';
        await inp.ctx.audit?.event('note', error, {
          messageId: 'audit.executor_missing_output_stall',
          stepId: inp.step.id,
          round,
          missingOutputStallRounds,
          missingOutputs: verify.missing,
        });
        return { success: false, rounds: round, toolCalls: calls, finalThought, bugResolutionPlan, error, metrics,
          failure: missingOutputsFailure(error, verify.missing) };
      }
      const readOnlyRecoveryViolation = readOnlyRecoveryMode && readOnlyRecoveryRounds >= 2;
      const readOnlyRoundLimit = directRepairMode ? 2 : 3;
      if (consecutiveReadOnlyRounds >= readOnlyRoundLimit || readOnlyRecoveryViolation) {
        repeatedTurns++;
        const metrics = computeMetrics({
          rounds: actualRounds,
          parseFailures,
          repeatedTurns,
          calls,
          initialMissing,
          currentMissing: verify.missing.length,
          providers: [...providers],
        });
        const targets = actions.flatMap((action) => actionTargetPaths(action.tool, action.args)).join(', ');
        const changeRequestRecovery = (inp.changeRequest?.originFailures.length ?? 0) > 0
          ? ' If inspection disproves the original CR diagnosis, stop with actions=[], done=true and ' +
            'changeRequestDisposition reasonCategory="diagnosis-contradicted" so PM can route the retained evidence.'
          : '';
        const error =
          (readOnlyRecoveryViolation
            ? `read-only recovery mode repeated probe actions for ${readOnlyRecoveryRounds} rounds`
            : `repeated read-only/probe actions without progress for ${consecutiveReadOnlyRounds} rounds`) +
          (targets ? ` (last target: ${targets})` : '') +
          '; next attempt must patch/write an allowed file, run verification, or stop with a concrete blocker.' +
          changeRequestRecovery;
        await inp.ctx.audit?.event('note', error, {
          messageId: 'audit.executor_loop_guard',
          stepId: inp.step.id,
          round,
          consecutiveReadOnlyRounds,
          actions,
        });
        return {
          success: false, rounds: round, toolCalls: calls, finalThought, bugResolutionPlan, error, metrics,
          failure: agentExecutionStallFailure(readOnlyRecoveryViolation ? 'read-only-recovery-loop' : 'read-only-loop',
            error, { consecutiveReadOnlyRounds, readOnlyRecoveryRounds }),
        };
      }
      if (consecutiveNoProgressRounds >= 2) {
        repeatedTurns++;
        const metrics = computeMetrics({
          rounds: actualRounds,
          parseFailures,
          repeatedTurns,
          calls,
          initialMissing,
          currentMissing: verify.missing.length,
          providers: [...providers],
        });
        const blockers = [
          verify.missing.length > 0
            ? `missing outputs: ${verify.missing.join(', ')}`
            : '',
          unresolvedToolFailures.size > 0
            ? `unresolved tool failures: ${unresolvedFailureTexts(unresolvedToolFailures).join('; ')}`
            : '',
        ].filter(Boolean);
        const error =
          `model returned actions=[] and done=false for ${consecutiveNoProgressRounds} consecutive rounds; ` +
          'this is invalid no-progress output, so the attempt is stopping before it becomes a token-consuming loop.' +
          (blockers.length > 0 ? ` Current blockers: ${blockers.join('. ')}.` : '');
        await inp.ctx.audit?.event('note', error, {
          messageId: 'audit.executor_no_progress_guard',
          stepId: inp.step.id,
          round,
          consecutiveNoProgressRounds,
          missingOutputs: verify.missing,
          unresolvedToolFailures: unresolvedFailureTexts(unresolvedToolFailures),
        });
        return {
          success: false, rounds: round, toolCalls: calls, finalThought, bugResolutionPlan, error, metrics,
          failure: agentExecutionStallFailure('no-progress', error,
            { consecutiveNoProgressRounds, missingOutputs: verify.missing }),
        };
      }
      const needsQualityHandshake =
        completionSignal &&
        verify.ok &&
        qualityAssessmentMissing.length > 0;
      const postMutationVerificationRequired =
        mutationGeneration > verifiedMutationGeneration &&
        !deferredVerificationCompletion;
      const successfulVerificationThisRound = turnResults.some(
        (result) => result.ok && COMPLETION_VERIFICATION_TOOLS.has(result.tool),
      );
      const productiveExtensionAtLimit =
        mutationSucceededThisRound ||
        (
          repeatedTurns === 0 &&
          needsQualityHandshake &&
          successfulVerificationThisRound
        );
      const productiveHandshakeAtLimit =
        needsQualityHandshake &&
        productiveExtensionAtLimit &&
        !mutationSucceededThisRound;
      if (
        round >= roundLimit &&
        roundLimit < hardRoundLimit &&
        (
          productiveExtensionAtLimit ||
          (
            roundLimit < hardRoundLimit &&
            (
              novelDiagnosticProbeRound ||
              shouldExtendProductiveRun({
                parseFailures,
                repeatedTurns,
                calls,
                initialMissing,
                currentMissing: verify.missing.length,
                consecutiveReadOnlyRounds,
                unresolvedFailures: unresolvedToolFailures.size,
                pendingMutation: postMutationVerificationRequired,
              })
            )
          )
        )
      ) {
        const nextLimit = Math.min(hardRoundLimit, roundLimit + 2);
        await inp.ctx.audit?.event('note', mutationSucceededThisRound
          ? `successful mutation needs verification; extending round budget ${roundLimit}→${nextLimit}`
          : productiveHandshakeAtLimit
            ? `verified outputs need quality evidence; extending round budget ${roundLimit}→${nextLimit}`
            : `productive step progress detected; extending round budget ${roundLimit}→${nextLimit}`, {
          messageId: mutationSucceededThisRound
            ? 'audit.executor_post_mutation_verification_extension'
            : productiveHandshakeAtLimit
              ? 'audit.executor_quality_handshake_extension'
              : 'audit.executor_productive_round_extension',
          stepId: inp.step.id,
          round,
          previousLimit: roundLimit,
          nextLimit,
          initialMissing,
          currentMissing: verify.missing.length,
          qualityAssessmentMissing: needsQualityHandshake
            ? qualityAssessmentMissing
            : undefined,
        });
        roundLimit = nextLimit;
      }
      messages.push({ role: 'assistant', content: compactTurnForHistory(turn, toolMap) });
      const feedback = buildExecutionFeedback(turnResults, verify, {
          declaredDone: turn.done === true,
          actionCount: actions.length,
          unresolvedFailures: [...unresolvedToolFailures.values()],
          readOnlyLoopWarning: consecutiveReadOnlyRounds >= 2
            ? {
                rounds: consecutiveReadOnlyRounds,
                targets: actions.flatMap((action) => actionTargetPaths(action.tool, action.args)).join(', '),
              }
            : undefined,
          changeRequestContradictionRecovery:
            (inp.changeRequest?.originFailures.length ?? 0) > 0 && consecutiveReadOnlyRounds >= 2,
          missingOutputStallWarning: missingOutputStallRounds >= 1 && !verify.ok
            ? {
                rounds: missingOutputStallRounds,
                missing: verify.missing.join(', '),
              }
            : undefined,
          readOnlyRecoveryWarning:
            (readOnlyRecoveryMode || directRepairMode) &&
            readOnlyRound,
          diagnosticProbeAllowance:
            directRepairMode &&
            readOnlyRound &&
            (!strictReadOnlyRecoveryMode || mutationGeneration > 0) &&
            (directRepairProbeRoundsByGeneration.get(mutationGeneration) ?? 0) <
              directRepairProbeRoundBudget
              ? {
                  remainingRounds:
                    directRepairProbeRoundBudget -
                    (directRepairProbeRoundsByGeneration.get(mutationGeneration) ?? 0),
                  maxActionsPerRound: RECOVERY_PROBE_ACTIONS_PER_ROUND,
                }
              : undefined,
          noProgressWarning: noProgressRound
            ? { rounds: consecutiveNoProgressRounds }
            : undefined,
          repairEvidenceMissing:
            repairRequired &&
            turn.done === true &&
            verify.ok &&
            unresolvedToolFailures.size === 0 &&
            !repairEvidence,
          validationContractRepairRequired:
            isValidationContractDefect(inp) &&
            turn.done === true &&
            verify.ok &&
            !repairEvidence,
          bugDeferredDispositionProblem:
            inp.ticket?.type === 'bug' &&
            !isValidationContractDefect(inp) &&
            turn.done === true &&
            actions.length === 0 &&
            verify.ok &&
            !repairEvidence
              ? classifyDeferredBugNoopProblem(inp, calls, bugResolutionDisposition)
              : undefined,
          ownedChangeRequestArtifacts,
          bugResolutionPlanMissing:
            bugResolutionPlanRequired &&
            turn.done === true &&
            verify.ok &&
            unresolvedToolFailures.size === 0 &&
            !bugResolutionPlanOk,
          changeRequestDispositionMissing:
            !!inp.changeRequest &&
            turn.done === true &&
            verify.ok &&
            !changeRequestDispositionOk,
          invalidChangeRequestDisposition,
          postMutationVerificationRequired,
          qualityAssessmentMissing:
            completionSignal && verify.ok && qualityAssessmentMissing.length > 0
              ? qualityAssessmentMissing
              : undefined,
          deferredVerification: inp.debugContext?.deferredVerificationScope,
          unsupportedValidationDefect,
          permissionAdaptation: permissionAdaptationRound === round
            ? { deniedCapabilities: [...deniedCapabilities] }
            : undefined,
        }, {
          feedbackCharBudget: inp.ctx.feedbackCharBudget,
          readChunkBytes: inp.ctx.readChunkBytes,
        });
      const feedbackMessage = { role: 'user' as const, content: formatExecutionFeedback(feedback) };
      history.remember(feedbackMessage, feedback);
      messages.push(feedbackMessage);
    }

    const finalVerify = await verifyOutputs(inp);
    const metrics = computeMetrics({
      rounds: actualRounds || roundLimit,
      parseFailures,
      repeatedTurns,
      calls,
      initialMissing,
      currentMissing: finalVerify.missing.length,
      providers: [...providers],
    });
    const assessmentFreshAfterTools = qualityAssessmentRound > lastToolActionRound;
    const finalQualityAssessmentMissing = missingQualityAssessmentFields(
      inp.step,
      qualityAssessment,
      assessmentFreshAfterTools,
      { baselineExecutionDeferred: inp.baselineTestExecution === 'defer' },
    );
    const unresolvedFailureDetails = unresolvedFailureTexts(unresolvedToolFailures);
    // Model-side round-budget failures stay with the same Ticket. Actual test failures are
    // still routed from their recorded outcomes by the attempt runner.
    let maxRoundsError: string | undefined;
    let error: string;
    if (finalVerify.missing.length > 0) {
      error = maxRoundsError =
        `max rounds exceeded without satisfying outputs; missing outputs: ${finalVerify.missing.join(', ')}`;
    } else if (unresolvedFailureDetails.length > 0) {
      error = maxRoundsError =
        `max rounds exceeded; unresolved tool failures remain: ${unresolvedFailureDetails.join('; ')}`;
    } else if (debugWork && !!inp.debugContext?.bugTicketId && !bugResolutionPlan?.trim()) {
      error = 'DEBUG bug-ticket completion missing bugResolutionPlan; provide a concrete handling plan before closing the ticket.';
    } else if (
      repairRequired &&
      finalVerify.ok &&
      unresolvedToolFailures.size === 0 &&
      !repairEvidence &&
      !canAcceptOutputCompletionRecovery(inp, initialMissing)
    ) {
      error = 'DEBUG retry ended without repair evidence; run a successful patch/write/dependency change or verification command before done=true.';
    } else if (completionSignaled && finalQualityAssessmentMissing.length > 0) {
      error = `qualityAssessment is incomplete; missing: ${finalQualityAssessmentMissing.join(', ')}`;
      // The model used its last round without reassessing the tool result. Keep the original
      // work (including a pre-CODE CR's deferred test gate) for its next attempt.
      if (qualityAssessment && !assessmentFreshAfterTools) maxRoundsError = error;
    } else {
      error = maxRoundsError = mutationGeneration > verifiedMutationGeneration
        ? 'max rounds exceeded before completion; the latest successful repair has not been followed by a successful verification.'
        : 'max rounds exceeded before completion';
    }
    return {
      success: false,
      rounds: actualRounds || roundLimit,
      toolCalls: calls,
      finalThought,
      bugResolutionPlan,
      qualityAssessment,
      error,
      ...(maxRoundsError ? {
        failure: agentExecutionStallFailure('max-rounds', maxRoundsError, {
          missingOutputs: finalVerify.missing,
          unresolvedToolFailures: unresolvedFailureDetails,
        }),
      } : {}),
      metrics,
    };
  }
}

/** The typed hint of a refused reply, whether it arrives directly or after every provider refused it. */
function rejectedResponseRepairHint(err: unknown): ResponseRepairHint | undefined {
  if (err instanceof ResponseValidationRejection) return err.repairHint;
  return isContentRejectionExhausted(err) && err.cause instanceof ResponseValidationRejection ? err.cause.repairHint : undefined;
}

function isReadOnlyOrProbeAction(action: LLMAction): boolean {
  if (action.tool === 'read_file' || action.tool === 'list_dir' || action.tool === 'code_search') return true;
  if (action.tool === 'analyze_error') return true;
  return action.tool === 'http_fetch' && typeof action.args.saveAs !== 'string';
}

function isPreVerificationInspectionAction(action: LLMAction): boolean {
  return action.tool === 'read_file' ||
    action.tool === 'list_dir' ||
    action.tool === 'code_search' ||
    action.tool === 'analyze_error';
}

/**
 * The supplements a verification Step answers for: its own, and those its level inherited from
 * earlier Phases. Routing keeps a failure confined to either with this Step, so stopping on it here
 * would leave nobody able to repair it.
 */
function ownedSupplementRoots(ctx: ToolContext): string[] {
  return ctx.supplementalTestRoot ? [ctx.supplementalTestRoot, ...(ctx.inheritedTestAssets ?? [])] : [];
}

function isVerificationSupplementAction(action: LLMAction, ctx: ToolContext): boolean {
  if (!ctx.supplementalTestRoot) return false;
  if (!isOutputMutationTool(action.tool) && action.tool !== 'http_fetch') return false;
  const roots = [...ownedSupplementRoots(ctx), `${RECORDED_FIXTURE_DIR}/`].map(normalizeRelPath);
  const targets = actionTargetPaths(action.tool, action.args).map(normalizeRelPath);
  return targets.length > 0 && targets.every((target) =>
    roots.some((root) => target === root || target.startsWith(`${root.replace(/\/$/u, '')}/`))
  );
}

function boundRecoveryProbeActions(
  actions: LLMAction[],
  maxReadOnlyActions = RECOVERY_PROBE_ACTIONS_PER_ROUND,
): { actions: LLMAction[]; kept: number; omitted: number } {
  let kept = 0;
  let omitted = 0;
  const bounded = actions.filter((action) => {
    if (!isReadOnlyOrProbeAction(action)) return true;
    if (kept < maxReadOnlyActions) {
      kept++;
      return true;
    }
    omitted++;
    return false;
  });
  return { actions: bounded, kept, omitted };
}

function recoveryProbeActionFingerprints(action: LLMAction): string[] {
  if (!isReadOnlyOrProbeAction(action)) return [];
  const targets = actionTargetPaths(action.tool, action.args)
    .map(normalizeRelPath)
    .filter((target) => target && target !== '.');
  if (targets.length === 0) return [];
  const qualifier =
    action.tool === 'read_file'
      ? `offset=${typeof action.args.offset === 'number' ? action.args.offset : 0}`
      : action.tool === 'code_search'
        ? `query=${typeof action.args.query === 'string' ? action.args.query : ''}`
        : '';
  return targets.map((target) => `${action.tool}:${target}:${qualifier}`);
}


function hasActionableDebuggerFailure(debugContext: ExecutorRunInput['debugContext']): boolean {
  if (!debugContext) return false;
  if ((debugContext.missingOutputs?.length ?? 0) > 0) return true;
  const text = [
    debugContext.reason,
    debugContext.failureLog,
    debugContext.suggestions ?? '',
  ].join('\n');
  return /content must be a string/i.test(text) ||
    /invalid (?:write_file|append_file|replace_in_file|apply_patch) args/i.test(text) ||
    /\berror\s+TS\d{4}\b/i.test(text) ||
    /\b(?:SyntaxError|TypeError|ReferenceError|AssertionError)\b/u.test(text) ||
    /\b(?:pytest|vitest|npm test|tsc|typecheck|build)\b[^\n]*(?:exit[=\s]\d+|failed)/i.test(text) ||
    /\b(?:tests?|test suites?)\s+failed\b/i.test(text);
}

function resolveDirectRepairProbeRoundBudget(
  debugContext: ExecutorRunInput['debugContext'],
): number {
  if (!debugContext) return 1;
  const text = [
    debugContext.reason,
    debugContext.failureLog,
    debugContext.suggestions ?? '',
  ].join('\n');
  const paths = new Set<string>();
  const pathPattern =
    /(?:^|[\s"'`(])((?:\.{1,2}\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})(?=[(:\s"'`\]])/gmu;
  for (const match of text.matchAll(pathPattern)) {
    const candidate = normalizeRelPath(match[1] ?? '');
    if (
      candidate &&
      candidate !== '.' &&
      !candidate.startsWith('node_modules/') &&
      !candidate.startsWith('.xcompiler/')
    ) {
      paths.add(candidate);
    }
  }
  return Math.max(
    1,
    Math.min(
      MAX_DIRECT_REPAIR_PROBE_ROUNDS,
      Math.ceil(Math.max(1, paths.size) / RECOVERY_PROBE_ACTIONS_PER_ROUND),
    ),
  );
}

function canAcceptOutputCompletionRecovery(inp: ExecutorRunInput, initialMissing: number): boolean {
  if ((inp.work ?? stepWork(inp.step.phase)) !== 'repair.debug') return false;
  if (inp.debugContext?.repairRequired !== true) return false;
  if (initialMissing !== 0) return false;
  return (inp.debugContext.missingOutputs?.length ?? 0) > 0;
}

function currentStepAffectedArtifacts(input: ExecutorRunInput): string[] {
  if (!input.changeRequest) return [];
  const outputs = input.step.outputs.map(normalizeRelPath);
  // An earlier Phase's test this Step inherited is its own as surely as an output: judged by outputs
  // alone, a Change Request naming only such a test read as not this Step's, while the allowlist
  // let it write the file.
  const inherited = input.ctx.inheritedTestAssets ?? [];
  return input.changeRequest.contractDelta.affectedArtifacts.filter((artifact) => {
    const affected = normalizeRelPath(artifact);
    return outputs.some((output) =>
      output === affected || output.startsWith(`${affected}/`) || affected.startsWith(`${output}/`),
    ) || isAllowedWrite(affected, inherited);
  });
}

function classifyInvalidChangeRequestDisposition(
  input: ExecutorRunInput,
  ownedArtifacts: readonly string[],
  calls: readonly ToolCallRecord[],
  disposition: ChangeRequestDisposition | undefined,
): {
  reasonCategory: string;
  reason: 'all-artifacts-owned' | 'owned-artifact-in-scope' | 'verification-required';
  artifacts: string[];
} | undefined {
  if (!input.changeRequest || disposition?.outcome !== 'not-applicable') return undefined;
  const affectedArtifacts = [...new Set(
    input.changeRequest.contractDelta.affectedArtifacts.map(normalizeComparablePath),
  )];
  const owned = new Set(ownedArtifacts.map(normalizeComparablePath));
  const ownedAffectedArtifacts = affectedArtifacts.filter((artifact) => owned.has(artifact));
  const allArtifactsOwned =
    affectedArtifacts.length > 0 && ownedAffectedArtifacts.length === affectedArtifacts.length;

  if (disposition.reasonCategory === 'downstream-owned' && allArtifactsOwned) {
    return {
      reasonCategory: disposition.reasonCategory,
      reason: 'all-artifacts-owned',
      artifacts: ownedAffectedArtifacts,
    };
  }
  if (disposition.reasonCategory === 'outside-step-scope' && ownedAffectedArtifacts.length > 0) {
    return {
      reasonCategory: disposition.reasonCategory,
      reason: 'owned-artifact-in-scope',
      artifacts: ownedAffectedArtifacts,
    };
  }
  if (
    disposition.reasonCategory === 'already-aligned' &&
    input.changeRequest.originFailures.length > 0 &&
    allArtifactsOwned &&
    !hasSuccessfulCompletionVerification(calls)
  ) {
    return {
      reasonCategory: disposition.reasonCategory,
      reason: 'verification-required',
      artifacts: ownedAffectedArtifacts,
    };
  }
  return undefined;
}

function canAcceptExplicitChangeRequestNoop(
  input: ExecutorRunInput,
  ownedArtifacts: readonly string[],
  calls: readonly ToolCallRecord[],
  assessment: StageQualityAssessment | undefined,
  disposition: ChangeRequestDisposition | undefined,
): boolean {
  if (!input.changeRequest) return false;
  if (disposition?.outcome !== 'not-applicable') return false;
  if (!assessment || assessment.gaps.length > 0) return false;
  const delegatesWork = disposition.reasonCategory === 'downstream-owned' ||
    disposition.reasonCategory === 'outside-step-scope';
  if (delegatesWork && assessment.blockedBy.length === 0) return false;
  const inspected = new Set(disposition.inspectedArtifacts.map(normalizeComparablePath));
  const successfullyRead = new Set([
    ...(input.contextSnippets ?? []).filter((snippet) => snippet.source !== 'runtime')
      .map((snippet) => normalizeComparablePath(snippet.path)),
    ...calls
      .filter((call) =>
        call.tool === 'read_file' &&
        typeof call.args?.path === 'string' &&
        // A read that returns "no such file" inspected the artifact as surely as one that returns
        // its text — and it is the stronger evidence for not-applicable, because an artifact that
        // does not exist cannot be this Step's to change. Requiring content deadlocked a live
        // Change Request whose affected artifact was a dated runtime output from the day before:
        // the Step had to read it to say it was out of scope, and could not, so every one of its
        // 37 completed turns was discarded and the Ticket died on the non-convergence guard.
        (call.ok || isMissingArtifactRead(call)))
      .map((call) => normalizeComparablePath(String(call.args!.path))),
  ]);
  if (ownedArtifacts.length > 0) {
    return ownedArtifacts.every((artifact) => {
      const normalized = normalizeComparablePath(artifact);
      return inspected.has(normalized) && successfullyRead.has(normalized);
    });
  }

  // A CR still traverses stages that do not own its concrete affected files. Those stages must be
  // able to record an auditable pass-through instead of manufacturing a phase rewrite. Require at
  // least one declared affected artifact to have been inspected through a successful workspace read.
  const affected = input.changeRequest.contractDelta.affectedArtifacts
    .map(normalizeComparablePath);
  return affected.some((artifact) => inspected.has(artifact) && successfullyRead.has(artifact));
}

/** Whether a failed read is the workspace saying the file is not there, rather than a tool misuse. */
function isMissingArtifactRead(call: ToolCallRecord): boolean {
  return call.code === 'path_not_found';
}

function normalizeComparablePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//u, '');
}

function hasOnlyUntargetedToolContractFailures(unresolved: Map<string, UnresolvedToolFailure>): boolean {
  if (unresolved.size === 0) return true;
  return [...unresolved.entries()].every(([key, { tool, code }]) =>
    key.startsWith('tool:') && PATH_TOOLS.has(tool) && code === 'path_argument_missing',
  );
}

function hasOnlyPermissionControlFailures(unresolved: Map<string, UnresolvedToolFailure>): boolean {
  return unresolved.size > 0 && [...unresolved.values()].every((failure) =>
    failure.executionStatus === 'permission-blocked',
  );
}

function hasOnlySupersededToolContractFailures(unresolved: Map<string, UnresolvedToolFailure>): boolean {
  if (unresolved.size === 0) return true;
  return [...unresolved.values()].every(({ tool, executionStatus, code }) =>
    code === 'path_argument_missing' ||
    ((PATH_TOOLS.has(tool) || tool === 'apply_patch') &&
      (code === 'invalid_args' || code === 'content_argument_invalid')) ||
    (tool === 'add_dependency' && executionStatus === 'tool-not-allowed'),
  );
}

/** The file tools whose single target is `args.path`. */
const PATH_TOOLS: ReadonlySet<string> = new Set(['read_file', 'write_file', 'append_file', 'replace_in_file']);

function hasOnlyUnauthorizedVerificationFailures(unresolved: Map<string, UnresolvedToolFailure>): boolean {
  if (unresolved.size === 0) return false;
  return [...unresolved.entries()].every(([key, failure]) => isUnauthorizedVerification(key, failure));
}

function hasOnlyExplicitNoopSupersededFailures(unresolved: Map<string, UnresolvedToolFailure>): boolean {
  if (unresolved.size === 0) return true;
  return [...unresolved.entries()].every(([key, failure]) =>
    isUnauthorizedVerification(key, failure) ||
    (key.startsWith('path:') &&
      failure.executionStatus === 'permission-blocked' &&
      failure.permissionOperation === 'file_write'),
  );
}

/** A run_tests/run_program call Runtime refused because this Step's tool list does not grant it. */
function isUnauthorizedVerification(key: string, failure: UnresolvedToolFailure): boolean {
  return (key.startsWith('verification:run_tests:') || key.startsWith('verification:run_program:')) &&
    failure.executionStatus === 'tool-not-allowed';
}

function canAcceptDeferredVerificationFailure(
  input: ExecutorRunInput,
  unresolved: Map<string, UnresolvedToolFailure>,
  assessment: StageQualityAssessment | undefined,
): boolean {
  if (!input.debugContext?.deferredVerificationScope || unresolved.size === 0) return false;
  if (!assessment || assessment.blockedBy.length === 0) return false;
  // Only failures still unresolved now are deferred, and each must be a suite that ran to a verdict.
  // A refused or unpermitted run_tests never reached the suite, whichever permission outcome refused
  // it; a run with no verdict is this Step's invocation or unwritten files to fix. Reading the
  // attempt's history instead let an earlier failure — even one a later pass resolved — carry a
  // current no-verdict run downstream.
  return [...unresolved.entries()].every(([key, failure]) =>
    key.startsWith('verification:run_tests:') &&
    failure.executionStatus === undefined &&
    !isTestRunWithoutVerdict(failure.code),
  );
}

function canAcceptDeferredNoopHandoff(
  input: ExecutorRunInput,
  initialMissing: number,
  calls: ExecutorRunResult['toolCalls'],
  assessment: StageQualityAssessment | undefined,
  disposition: BugResolutionDisposition | undefined,
): boolean {
  if (!input.debugContext?.deferredVerificationScope || initialMissing !== 0) return false;
  if (isValidationContractDefect(input)) return false;
  if (!assessment || assessment.gaps.length > 0 || assessment.blockedBy.length === 0) return false;
  if (classifyDeferredBugNoopProblem(input, calls, disposition)) return false;
  if (input.step.outputs.length === 0) return false;
  const available = new Set([
    ...(input.contextSnippets ?? []).filter((snippet) => snippet.source !== 'runtime')
      .map((snippet) => normalizeRelPath(snippet.path)),
    ...calls
      .filter((call) => call.tool === 'read_file' && call.ok && typeof call.args?.path === 'string')
      .map((call) => normalizeRelPath(call.args!.path as string)),
  ]);
  return input.step.outputs.every((output) => available.has(normalizeRelPath(output)));
}

function classifyDeferredBugNoopProblem(
  input: ExecutorRunInput,
  calls: readonly ToolCallRecord[],
  disposition: BugResolutionDisposition | undefined,
): {
  reason: 'missing' | 'owned-artifact' | 'uninspected-artifact';
  artifacts: string[];
} | undefined {
  if (input.ticket?.type !== 'bug' || !disposition) {
    return { reason: 'missing', artifacts: [] };
  }
  const affectedArtifacts = [...new Set(disposition.affectedArtifacts.map(normalizeComparablePath))];
  const ownedArtifacts = affectedArtifacts.filter((artifact) =>
    input.step.outputs.some((output) => pathsOverlap(output, artifact)),
  );
  if (ownedArtifacts.length > 0) {
    return { reason: 'owned-artifact', artifacts: ownedArtifacts };
  }
  const available = new Set([
    ...(input.contextSnippets ?? []).filter((snippet) => snippet.source !== 'runtime')
      .map((snippet) => normalizeComparablePath(snippet.path)),
    ...calls
      .filter((call) => call.ok && call.tool === 'read_file' && typeof call.args?.path === 'string')
      .map((call) => normalizeComparablePath(String(call.args!.path))),
  ]);
  const uninspected = affectedArtifacts.filter((artifact) => !available.has(artifact));
  return uninspected.length > 0
    ? { reason: 'uninspected-artifact', artifacts: uninspected }
    : undefined;
}

function pathsOverlap(left: string, right: string): boolean {
  const a = normalizeComparablePath(left);
  const b = normalizeComparablePath(right);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function isValidationContractDefect(input: ExecutorRunInput): boolean {
  return input.ticket?.type === 'bug' &&
    input.ticket.failure.code === VALIDATION_CONTRACT_DEFECT_CODE;
}

/**
 * What a verification level hands back when the suite it runs fails.
 *
 * Both halves are needed and only one used to travel. The error detail says what went wrong; the
 * case that produced it says what was being demanded — and a level that supplements the suite is
 * usually failing on the case it just added, which the receiving Step has no other way to see.
 */
export function validationDefectFromTestFailure(
  phase: Step['phase'],
  failure: ToolResult & { tool: string },
  executedTests: readonly string[] = [],
): string {
  const evidence = [failure.summary, failure.error].filter((value): value is string => !!value?.trim()).join('\n');
  // A supplement sits five directories down with a Step id in the middle, so the path back to the
  // product has to be counted by hand — and the count is what keeps being got wrong. Two separate
  // live runs burned every attempt a Ticket had on `../../../src/...` against a root needing
  // `../../../../../`, with every baseline case beside it passing. Naming the prefix in the entry
  // inspection was not enough: a Step that writes a supplement never sees that message, it sees
  // this one.
  const supplement = executedTests.find((candidate) => candidate.includes(`${VERIFICATION_SUPPLEMENT_DIR}/`));
  const prefix = supplement
    ? verificationSupplementUpwardPrefix(supplement.slice(0, supplement.lastIndexOf('/')))
    : undefined;
  return [
    `${phase} executable test gate failed:`,
    // Runner options (the unit-test gate's coverage flags) are how the cases run, not cases.
    executedTests.some((arg) => !arg.startsWith('-'))
      ? `Cases under test: ${executedTests.filter((arg) => !arg.startsWith('-')).join(', ')}`
      : '',
    prefix
      ? `Supplements under ${VERIFICATION_SUPPLEMENT_DIR}/ reach the product with exactly ` +
        `${prefix}src/… — use that prefix rather than counting the directories.`
      : '',
    truncate(evidence || 'run_tests failed without details', 4000),
  ].filter(Boolean).join('\n');
}

function validationDefectFromChangeRequestDisposition(
  input: ExecutorRunInput,
  disposition: ChangeRequestDisposition | undefined,
): { disposition: ChangeRequestDisposition; message: string } | undefined {
  if (
    !input.changeRequest?.originFailures.length ||
    disposition?.outcome !== 'not-applicable' ||
    disposition.reasonCategory !== 'diagnosis-contradicted'
  ) return undefined;
  return {
    disposition,
    message: [
      `Change Request ${input.changeRequest.name} diagnosis was contradicted at ${input.step.id}.`,
      disposition.rationale,
      ...disposition.evidence.map((item) => `Evidence: ${item}`),
    ].join('\n'),
  };
}

function normalizeDeferredVerificationAssessment(
  assessment: StageQualityAssessment,
  scope: NonNullable<NonNullable<ExecutorRunInput['debugContext']>['deferredVerificationScope']>,
): StageQualityAssessment {
  const note =
    `Paired ${scope.phase} Step ${scope.stepId} remains deferred; its failed tests are recorded in ` +
    'tool evidence and blockedBy, not counted as failures of the current upstream Step.';
  return {
    ...assessment,
    tolerance: {
      ...assessment.tolerance,
      failedTests: 0,
      skippedTests: 0,
    },
    evidence: [...new Set([...assessment.evidence, note])],
  };
}

/** Rechecks the original model-output contract without executing or resolving current Tools. */
export function validateExecutionTurnResponse(text: string, payload: ExecutionTurnPayload): LLMTurn {
  const turn = parseTurn(text);
  const toolMap = new Map(payload.tools.map(tool => [tool.name, tool]));
  const flags = payload.validation;
  if (flags.completionQuality) {
    validateExecutionTurnContract(text, payload.promptContext.step, toolMap, flags.baselineExecutionDeferred);
  }
  if (flags.debuggerRecovery) {
    validateDebuggerRecoveryTurn(text, toolMap, {
      enforceRecoveryContract: flags.enforceRecoveryContract,
      requireBugResolutionPlanBeforeAction: flags.requireBugResolutionPlanBeforeAction,
      allowNovelReadOnlyProbes: flags.allowNovelReadOnlyProbes,
      seenProbeFingerprints: new Set(flags.seenProbeFingerprints),
      basisDocumentReads: new Set(flags.basisDocumentReads),
    });
  }
  return turn;
}

function validateExecutionTurnContract(
  text: string,
  step: Step,
  toolMap: ReadonlyMap<string, Pick<Tool, 'name' | 'argsSchema'>>,
  baselineExecutionDeferred = false,
): void {
  if (!isCompleteTurnJson(text)) {
    throw new ExecutionTurnContractViolation('turn-shape', 'low-quality Executor response: incomplete or invalid JSON turn');
  }
  const turn = parseTurn(text);
  const actions = normalizeActions(turn.actions, toolMap).actions;
  if (turn.done !== true || actions.length > 0 || !step.qualityGate) return;

  const rawAssessment = turn.qualityAssessment ?? turn.quality_assessment;
  const shapeIssues = qualityAssessmentShapeIssues(rawAssessment);
  if (shapeIssues.length > 0) {
    throw new ExecutionTurnContractViolation('quality-assessment-shape',
      `low-quality Executor response: invalid qualityAssessment shape; ${shapeIssues.join('; ')}`,
    );
  }
  const assessment = normalizeQualityAssessment(rawAssessment);
  const missing = missingQualityAssessmentFields(step, assessment, true, {
    baselineExecutionDeferred,
  });
  if (missing.length === 0) return;
  throw new ExecutionTurnContractViolation('quality-assessment-missing',
    'low-quality Executor response: done=true with actions=[] requires a complete qualityAssessment; ' +
    `missing: ${missing.join(', ')}; return the existing artifact or command evidence without rewriting outputs`,
  );
}

function validateDebuggerRecoveryTurn(
  text: string,
  toolMap: ReadonlyMap<string, Pick<Tool, 'name' | 'argsSchema'>>,
  options: {
    enforceRecoveryContract?: boolean;
    requireBugResolutionPlanBeforeAction?: boolean;
    allowNovelReadOnlyProbes?: boolean;
    seenProbeFingerprints?: ReadonlySet<string>;
    basisDocumentReads?: ReadonlySet<string>;
  } = {},
): void {
  const turn = parseTurn(text);
  const normalized = normalizeActions(turn.actions, toolMap);
  const actions = normalized.actions;
  const allowedActions = actions.filter((action) => toolMap.has(action.tool));
  const emptyOrUnparsed =
    turn.thoughts === undefined &&
    actions.length === 0 &&
    normalized.invalid.length === 0 &&
    turn.done === undefined;
  if (emptyOrUnparsed) {
    throw new ExecutionTurnContractViolation('debugger-empty-turn',
      'low-quality Debugger response: empty or unparseable JSON turn in read-only recovery mode; ' +
      'produce valid JSON with a repair action, verification action, or concrete blocker',
    );
  }
  if (normalized.invalid.length > 0 && actions.length === 0) {
    throw new ExecutionTurnContractViolation('debugger-invalid-actions',
      'low-quality Debugger response: invalid tool actions in read-only recovery mode; ' +
      'produce valid tool arguments for a repair action, verification action, or concrete blocker',
    );
  }
  if (
    options.requireBugResolutionPlanBeforeAction &&
    !extractBugResolutionPlan(turn)?.trim() &&
    (allowedActions.some((action) => isRepairEvidenceTool(action.tool)) || turn.done === true)
  ) {
    throw new ExecutionTurnContractViolation('debugger-plan-required',
      'low-quality Debugger response: bugResolutionPlan is required before repair or verification actions; ' +
      'include the root-cause hypothesis, repair target, and validation command in the same JSON response',
    );
  }
  if (!options.enforceRecoveryContract) return;
  if (actions.length === 0 && turn.done === true) return;
  if (actions.length === 0) {
    throw new ExecutionTurnContractViolation('debugger-no-actions',
      'low-quality Debugger response: no valid tool actions in read-only recovery mode; ' +
      'produce a repair action, verification action, or concrete blocker instead',
    );
  }
  if (allowedActions.length === 0) {
    const unknownTools = [...new Set(actions.map((action) => action.tool))].join(', ');
    throw new ExecutionTurnContractViolation('debugger-no-allowed-actions',
      'low-quality Debugger response: no allowed tool actions in read-only recovery mode; ' +
      `unknown or unavailable tools: ${unknownTools || 'none'}; ` +
      'produce an allowed repair action, verification action, or concrete blocker instead',
    );
  }
  if (allowedActions.every(isReadOnlyOrProbeAction)) {
    if (allowedActions.every((action) => action.tool === 'read_file' && typeof action.args.path === 'string' &&
      options.basisDocumentReads?.has(normalizeRelPath(action.args.path)))) return;
    const fingerprints = allowedActions.flatMap(recoveryProbeActionFingerprints);
    if (
      options.allowNovelReadOnlyProbes &&
      fingerprints.some((fingerprint) => !options.seenProbeFingerprints?.has(fingerprint))
    ) {
      return;
    }
    throw new ExecutionTurnContractViolation('debugger-repeated-probe',
      'low-quality Debugger response: read-only/probe actions in read-only recovery mode; ' +
      'read a new concrete error-related path/window, produce a repair action, run verification, or provide a concrete blocker instead',
    );
  }
}

const REPAIR_EVIDENCE_TOOLS = new Set([
  'add_dependency',
  'append_file',
  'apply_patch',
  'replace_in_file',
  'run_program',
  'run_tests',
  'write_file',
]);

const OUTPUT_MUTATION_TOOLS = new Set([
  'add_dependency',
  'append_file',
  'apply_patch',
  'replace_in_file',
  'write_file',
  'http_fetch',
]);

function isRepairEvidenceTool(tool: string): boolean {
  return REPAIR_EVIDENCE_TOOLS.has(tool);
}

export function isOutputMutationTool(tool: string): boolean {
  return OUTPUT_MUTATION_TOOLS.has(tool);
}

async function automaticDevelopmentVerificationActions(input: {
  actions: LLMAction[];
  phase: Step['phase'];
  baselineTestExecution: 'execute' | 'defer';
  baselineTestVerified: boolean;
  missingRequiredOutputs: string[];
  allowVerifiedChangeRequestNoop: boolean;
  language: LanguageProfile['id'];
  toolMap: Map<string, Tool>;
  ctx: ToolContext;
}): Promise<LLMAction[]> {
  if (!(V_MODEL_DEVELOPMENT_PHASES as readonly string[]).includes(input.phase)) return [];
  const automatic: LLMAction[] = [];
  const requestedTools = new Set(input.actions.map((action) => action.tool));
  const hasOutputMutation = input.actions.some((action) => isOutputMutationTool(action.tool));
  const currentMutationsCoverMissingOutputs = input.missingRequiredOutputs.every((missing) =>
    input.actions.some((action) =>
      isOutputMutationTool(action.tool) &&
      actionTargetPaths(action.tool, action.args).some(
        (target) => normalizeRelPath(target) === normalizeRelPath(missing),
      )),
  );
  const codeMutationTargeted = input.actions.some((action) =>
    actionTargetPaths(action.tool, action.args).some((target) =>
      normalizeRelPath(target).startsWith('src/')),
  );
  const hasStaticPrerequisites =
    input.language === 'typescript' || codeMutationTargeted || await input.ctx.ws.exists('src');
  if (
    hasOutputMutation &&
    input.phase === 'CODE' &&
    hasStaticPrerequisites &&
    input.toolMap.has('run_program') &&
    !requestedTools.has('run_program')
  ) {
    automatic.push({
      tool: 'run_program',
      args: input.language === 'typescript'
        ? { args: ['npx', 'tsc', '--noEmit'] }
        : { args: ['-m', 'compileall', '-q', 'src'] },
    });
  }
  if (
    input.baselineTestExecution === 'execute' &&
    !input.baselineTestVerified &&
    // The Runtime owns this safety-net gate, but it must follow a proposed mutation rather than an
    // inspection. Otherwise every Debugger read reruns the still-failing suite before the repair can
    // be written. A verified CR no-op is the one mutation-free delivery path and receives one gate
    // only after its structured disposition and inspection evidence are complete.
    ((hasOutputMutation && currentMutationsCoverMissingOutputs) ||
      input.allowVerifiedChangeRequestNoop) &&
    (input.ctx.testGateArgs?.length ?? 0) > 0 &&
    input.toolMap.has('run_tests') &&
    !requestedTools.has('run_tests')
  ) {
    automatic.push({ tool: 'run_tests', args: {} });
  }
  return automatic;
}

function automaticTestPhaseVerificationActions(input: {
  actions: LLMAction[];
  phase: Step['phase'];
  toolMap: Map<string, Tool>;
  calls: ToolCallRecord[];
}): LLMAction[] {
  if (!(V_MODEL_TEST_PHASES as readonly string[]).includes(input.phase)) return [];
  if (!input.toolMap.has('run_tests')) return [];
  if (input.actions.some((action) => action.tool === 'run_tests')) return [];
  const mutatesFrozenInput = input.actions.some((action) =>
    isOutputMutationTool(action.tool) &&
    (action.tool !== 'http_fetch' || typeof action.args.saveAs === 'string')
  );
  if (input.calls.some((call) => call.tool === 'run_tests') && !mutatesFrozenInput) return [];
  return [{ tool: 'run_tests', args: {} }];
}

function didPerformSuccessfulMutation(action: LLMAction, result: ToolResult): boolean {
  if (!result.ok || !isOutputMutationTool(action.tool)) return false;
  if (action.tool === 'http_fetch') return typeof action.args.saveAs === 'string';
  if (action.tool === 'write_file') {
    if (!isPlainRecord(result.data)) return true;
    return result.data.changed !== false;
  }
  if (action.tool === 'append_file') {
    return typeof action.args.content === 'string' && action.args.content.length > 0;
  }
  if (action.tool !== 'add_dependency') return true;
  if (!isPlainRecord(result.data)) return false;
  return (Array.isArray(result.data.added) && result.data.added.length > 0) ||
    (Array.isArray(result.data.updated) && result.data.updated.length > 0);
}

/** Every failing case lies in a supplement root this Step owns, so the repair is this Step's. */
function failuresConfinedToOwnSupplements(result: ToolResult, supplementRoots: readonly string[]): boolean {
  if (supplementRoots.length === 0) return false;
  const data = isPlainRecord(result.data) ? result.data : {};
  const failed = Array.isArray(data.failedTests)
    ? data.failedTests.filter((test): test is string => typeof test === 'string')
    : [];
  const roots = supplementRoots.map((root) => normalizeRelPath(root).replace(/\/?$/u, '/'));
  return failed.length > 0 && failed.every((test) => roots.some((root) => normalizeRelPath(test).startsWith(root)));
}

/**
 * An allowlist denial is excluded: it aborts the attempt, and a Step that legitimately needs a path
 * it was not granted should surface as a scope problem rather than burn one of its few attempts.
 */
function shouldTrackRepeatedMutationFailure(result: ToolResult): boolean {
  return result.code !== 'write_denied';
}

function isDeclarativeOutputPhase(phase: Step['phase']): boolean {
  return isDeclarativeOutputWork(stepWork(phase));
}

const COMPLETION_VERIFICATION_TOOLS = new Set([
  'run_program',
  'run_tests',
]);

const RETAINED_HISTORY_TOOL_DATA = new Set(['read_file', 'list_dir', 'code_search', ...COMPLETION_VERIFICATION_TOOLS]);

function hasSuccessfulCompletionVerification(calls: readonly ToolCallRecord[]): boolean {
  return calls.some((call) => call.ok && COMPLETION_VERIFICATION_TOOLS.has(call.tool));
}

function shouldExtendProductiveRun(p: {
  parseFailures: number;
  repeatedTurns: number;
  calls: ExecutorRunResult['toolCalls'];
  initialMissing: number;
  currentMissing: number;
  consecutiveReadOnlyRounds: number;
  unresolvedFailures: number;
  pendingMutation: boolean;
}): boolean {
  if (p.parseFailures > 0 || p.repeatedTurns > 0 || p.consecutiveReadOnlyRounds >= 2) return false;
  const totalCalls = p.calls.length;
  const failedCalls = p.calls.filter((call) => !call.ok).length;
  const toolFailRatio = totalCalls > 0 ? failedCalls / totalCalls : 0;
  // A successful repair after a failed verification needs one more round to
  // prove the fix. The next successful verification clears the unresolved test failure.
  if (p.pendingMutation && toolFailRatio <= 0.5) return true;
  if (p.consecutiveReadOnlyRounds > 0) return false;
  if (toolFailRatio > 0.25 || p.unresolvedFailures > 0) return false;
  if (p.initialMissing > 0 && p.currentMissing < p.initialMissing) return true;
  return p.pendingMutation;
}

function compactTurnForHistory(turn: LLMTurn, toolMap?: Map<string, Tool>): string {
  const normalized = normalizeActions(turn.actions, toolMap);
  const safeActions = normalized.actions.filter((action) => !hasReplayUnsafePayload(action));
  return JSON.stringify({
    thoughts: truncate(turn.thoughts ?? '', 900),
    bugResolutionPlan: truncate(extractBugResolutionPlan(turn) ?? '', 900),
    bugResolutionDisposition: extractBugResolutionDisposition(turn),
    actions: safeActions.map((action) => ({
      tool: action.tool,
      args: compactActionArgs(action.tool, action.args),
    })),
    done: turn.done === true,
  });
}

function hasReplayUnsafePayload(action: LLMAction): boolean {
  if (!isPlainRecord(action.args)) return false;
  return ['content', 'patch', 'body'].some((key) => typeof action.args[key] === 'string');
}

function compactActionArgs(tool: string, args: unknown): Record<string, unknown> {
  if (!isPlainRecord(args)) {
    return { invalidArgs: args ?? null };
  }
  const compact: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    // A completed replacement carries its target and outcome in the receipt. Its search text can
    // be an obsolete source revision, and its replacement text is available from the current file.
    if (tool === 'replace_in_file' && (key === 'find' || key === 'replace')) continue;
    if (typeof value === 'string') {
      compact[key] = truncate(value, 500);
    } else if (Array.isArray(value)) {
      compact[key] = value.map((item) => typeof item === 'string' ? truncate(item, 200) : item);
    } else if (value && typeof value === 'object') {
      const encoded = JSON.stringify(value);
      compact[key] = encoded.length > 800 ? `${encoded.slice(0, 800)}... [truncated ${encoded.length - 800} chars]` : value;
    } else {
      compact[key] = value;
    }
  }
  if (!('path' in compact)) {
    const targets = actionTargetPaths(tool, args);
    if (targets.length > 0) compact.targets = targets;
  }
  return compact;
}

/**
 * A failure still held against the Step, keyed by what a later call must resolve.
 *
 * Completion decides on the structured fields. `detail` is what prompts and audit show.
 */
interface UnresolvedToolFailure {
  tool: string;
  /** Set when Runtime refused the call before the Tool ran. */
  executionStatus?: ToolCallRecord['executionStatus'];
  /** The capability a permission-blocked call asked for. */
  permissionOperation?: ToolPermissionRequest['operationType'];
  code?: ToolFailureCode;
  detail: string;
}

/** Why Runtime refused a call before running it, as the call site knows it. */
type ToolCallRejection = Pick<UnresolvedToolFailure, 'executionStatus' | 'permissionOperation'>;

function unresolvedFailureTexts(unresolved: Map<string, UnresolvedToolFailure>): string[] {
  return [...unresolved.values()].map((failure) => failure.detail);
}

function updateUnresolvedToolFailures(
  unresolved: Map<string, UnresolvedToolFailure>,
  action: LLMAction,
  result: ToolResult,
  advisoryFailureTools: Set<string>,
  advisoryFailureRules: AdvisoryFailureRule[] = [],
  rejection?: ToolCallRejection,
): void {
  const ran = ranSelectorsKey(action, result);
  const keys = ran ? [ran.key] : actionResolutionKeys(action);
  if (result.ok) {
    for (const key of keys) unresolved.delete(key);
    // Correcting a refused invocation resolves its misuse, never a test failure or its evidence.
    if (action.tool === 'run_tests') {
      for (const [key, failure] of unresolved) {
        if (failure.code === 'test_scope_not_allowed') unresolved.delete(key);
      }
    }
    // A passing gated run settles every earlier run of tests it covers, however that run was asked for.
    if (ran) {
      for (const key of [...unresolved.keys()]) {
        const earlier = parseRanSelectorsKey(key);
        if (earlier && earlier.cwd === ran.cwd && earlier.selectors.every((selector) => ran.selectors.includes(selector))) {
          unresolved.delete(key);
        }
      }
    }
    const capability = canonicalToolCapability(action.tool);
    if (capability) {
      const aliasPrefix = `alias-capability:${capability}:`;
      for (const key of unresolved.keys()) {
        if (key.startsWith(aliasPrefix)) unresolved.delete(key);
      }
    }
    if (!COMPLETION_VERIFICATION_TOOLS.has(action.tool)) {
      unresolved.delete(`tool:${action.tool}`);
    }
    return;
  }
  if (advisoryFailureTools.has(action.tool)) return;
  if (matchesAdvisoryFailureRule(action, result, advisoryFailureRules)) return;
  if (isIgnorableReadOnlyToolFailure(action, result, rejection)) return;
  // A missing manifest is another Step's declared output. Holding it against this Step blocks a
  // completion no role here can earn, which is how REQUIREMENT_ANALYSIS spent its debug rounds
  // repairing tests that were never collected.
  if (isUnownedStepFailure(result.code)) return;
  const detail = truncate(
    `${action.tool} FAIL ${result.error ?? result.summary ?? 'unknown error'}`,
    1500,
  );
  for (const key of keys) {
    unresolved.set(key, { tool: action.tool, ...rejection, ...(result.code ? { code: result.code } : {}), detail });
  }
}

function matchesAdvisoryFailureRule(
  action: LLMAction,
  result: ToolResult,
  rules: AdvisoryFailureRule[],
): boolean {
  if (rules.length === 0) return false;
  const detail = `${result.error ?? ''}\n${result.summary ?? ''}`.toLowerCase();
  const targets = actionTargetPaths(action.tool, action.args);
  return rules.some((rule) => {
    if (rule.tool && rule.tool !== action.tool) return false;
    if (rule.errorIncludes && !detail.includes(rule.errorIncludes.toLowerCase())) return false;
    if (rule.pathPrefix) {
      const prefix = normalizeRelPath(rule.pathPrefix);
      if (!targets.some((target) => normalizeRelPath(target).startsWith(prefix))) return false;
    }
    return true;
  });
}

function isIgnorableReadOnlyToolFailure(
  action: LLMAction,
  result: ToolResult,
  rejection: ToolCallRejection | undefined,
): boolean {
  const readOnly = action.tool === 'read_file' || action.tool === 'list_dir' || action.tool === 'code_search';
  if (!readOnly) return false;
  return rejection?.executionStatus === 'tool-not-allowed' || result.code === 'path_not_found';
}

const RAN_SELECTORS_PREFIX = 'verification:run_tests:ran:';

/** The identity of a gated test run: the tests Runtime ran for it, in the directory it ran them. */
function ranSelectorsKey(
  action: LLMAction,
  result: ToolResult,
): { key: string; cwd: string; selectors: string[] } | undefined {
  if (action.tool !== 'run_tests' || !isPlainRecord(result.data) || !Array.isArray(result.data.selectors)) return undefined;
  const selectors = [...new Set(result.data.selectors.filter((value): value is string => typeof value === 'string'))].sort();
  const cwd = isPlainRecord(action.args) && typeof action.args.cwd === 'string' && action.args.cwd.trim()
    ? action.args.cwd
    : '.';
  return { key: `${RAN_SELECTORS_PREFIX}${JSON.stringify([cwd, selectors])}`, cwd, selectors };
}

function parseRanSelectorsKey(key: string): { cwd: string; selectors: string[] } | undefined {
  if (!key.startsWith(RAN_SELECTORS_PREFIX)) return undefined;
  const [cwd, selectors] = JSON.parse(key.slice(RAN_SELECTORS_PREFIX.length)) as [string, string[]];
  return { cwd, selectors };
}

function actionResolutionKeys(action: LLMAction): string[] {
  const aliasCapability = aliasedCommandCapability(action);
  if (aliasCapability) {
    return [`alias-capability:${aliasCapability}:${action.tool}`];
  }
  if (COMPLETION_VERIFICATION_TOOLS.has(action.tool)) {
    return [`verification:${verificationActionKey(action)}`];
  }
  const targets = actionTargetPaths(action.tool, action.args);
  if (targets.length > 0) return targets.map((target) => `path:${target}`);
  return [`tool:${action.tool}`];
}

type ToolCapability = 'inspection' | 'program' | 'test';

function canonicalToolCapability(tool: string): ToolCapability | undefined {
  if (tool === 'read_file' || tool === 'list_dir' || tool === 'code_search') return 'inspection';
  if (tool === 'run_tests') return 'test';
  if (tool === 'run_program') return 'program';
  return undefined;
}

function aliasedCommandCapability(action: LLMAction): ToolCapability | undefined {
  if (!['execute_command', 'run_command', 'run_shell'].includes(action.tool)) return undefined;
  if (!isPlainRecord(action.args) || typeof action.args.command !== 'string') return undefined;
  const command = action.args.command.trim().toLowerCase();
  if (/^(?:npm\s+(?:run\s+)?test|npx\s+(?:vitest|jest)|pytest|python\s+-m\s+pytest)\b/u.test(command)) {
    return 'test';
  }
  if (/^(?:cat|find|grep|head|ls|rg|sed|tail|wc)\b/u.test(command)) return 'inspection';
  if (/^(?:node|npm\s+run\s+(?:build|start)|npx\s+(?:tsc|tsx)|python(?:3)?\b)/u.test(command)) {
    return 'program';
  }
  return undefined;
}

function verificationActionKey(action: LLMAction): string {
  return `${action.tool}:${stableActionValue(verificationIdentityArgs(action.args))}`;
}

function verificationIdentityArgs(args: unknown): unknown {
  if (!isPlainRecord(args)) return args;
  // How long to wait and which exit code the caller expects do not change which command ran.
  const { timeoutMs: _timeoutMs, expectExitCode: _expectExitCode, ...identity } = args;
  return {
    ...identity,
    cwd: typeof identity.cwd === 'string' && identity.cwd.trim()
      ? identity.cwd
      : '.',
  };
}

function verificationActionLabel(action: LLMAction): string {
  if (!isPlainRecord(action.args)) return verificationActionKey(action);
  const command = typeof action.args.command === 'string'
    ? action.args.command
    : Array.isArray(action.args.args)
      ? action.args.args.map(String).join(' ')
      : undefined;
  const cwd = typeof action.args.cwd === 'string' ? action.args.cwd : '.';
  return command ? `${action.tool} ${command} (cwd=${cwd})` : verificationActionKey(action);
}

function stableActionValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableActionValue).join(',')}]`;
  }
  if (isPlainRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableActionValue(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? String(value);
}

/**
 * Rebuilds the environment as soon as a tool writes the dependency manifest.
 *
 * `add_dependency` rebuilds, and delivering the manifest as a Step output rebuilds. Writing the file
 * directly did not — and that is the path a design Step actually takes, because it authors the whole
 * manifest rather than appending one package. So HIGH_LEVEL_DESIGN wrote `package.json`, ran its
 * module tests, and got `vitest: command not found` for a toolchain it had just declared.
 *
 * The diagnosis that failure carries is a fallback, not the answer: it asks the Step to install what
 * it declared, and a Debugger answered by inventing `npx tsx install`. A Step should not have to ask
 * for an environment that matches the manifest it just wrote.
 *
 * Failures are left to the next command to report. The build is cached by manifest signature, so a
 * write that changes nothing costs nothing.
 */
export async function syncSandboxIfManifestWritten(
  action: { tool: string; args?: unknown },
  result: ToolResult,
  ctx: ToolContext,
): Promise<void> {
  if (!result.ok || action.tool === 'add_dependency') return;
  const manifest = getLanguageProfile(ctx.language ?? 'python').manifestFile;
  const changed = changedFilesForAction(action.tool, action.args, result);
  if (!changed.some((file) => file.replace(/^\.\//, '') === manifest)) return;
  if (ctx.requestPermission) {
    const decision = await ctx.requestPermission({
      id: randomUUID(),
      operationType: 'install_dependency',
      target: manifest,
      reason: t().permissionRequest.sandboxSync.reason(action.tool, manifest),
      risk: t().permissionRequest.sandboxSync.risk,
      scope: 'current workspace sandbox',
      skippable: true,
      denyBehavior: t().permissionRequest.sandboxSync.denyBehavior,
      stepId: ctx.stepId,
      tool: 'sandbox_sync',
      metadata: { triggerTool: action.tool, manifest },
    });
    if (!decision.approved) {
      await ctx.audit?.event('note', `sandbox sync skipped after ${action.tool} wrote ${manifest}`, {
        messageId: 'execute.sandbox_sync_after_manifest_write_denied',
        manifest,
        reason: decision.reason,
      });
      return;
    }
  }
  try {
    await ctx.sandbox.build(manifest);
    await ctx.audit?.event('note', `sandbox synced after ${action.tool} wrote ${manifest}`, {
      messageId: 'execute.sandbox_synced_after_manifest_write',
    });
  } catch (error) {
    await ctx.audit?.event('note', `sandbox sync failed after ${action.tool} wrote ${manifest}: ${(error as Error).message}`, {
      messageId: 'execute.sandbox_sync_after_manifest_write_failed',
    });
  }
}

function changedFilesForAction(tool: string, args: unknown, result: ToolResult): string[] {
  if (tool === 'apply_patch' && result.data && typeof result.data === 'object') {
    const changed = (result.data as { changedFiles?: unknown }).changedFiles;
    if (Array.isArray(changed)) return changed.filter((x): x is string => typeof x === 'string');
  }
  if (
    tool !== 'write_file' &&
    tool !== 'append_file' &&
    tool !== 'replace_in_file' &&
    tool !== 'http_fetch' &&
    tool !== 'add_dependency'
  ) {
    return [];
  }
  return actionTargetPaths(tool, args);
}

function mutationRequiresExecutionVerification(
  action: LLMAction,
  result: ToolResult,
  baselineExecutionDeferred = false,
): boolean {
  if (baselineExecutionDeferred) return false;
  if (action.tool === 'add_dependency') return true;
  const changedFiles = changedFilesForAction(action.tool, action.args, result);
  if (changedFiles.length === 0) return true;
  return changedFiles.some((file) => {
    const normalized = normalizeRelPath(file).toLowerCase();
    return !(
      normalized.startsWith('docs/') &&
      /\.(?:adoc|md|mdx|rst|txt)$/u.test(normalized)
    );
  });
}

function computeMetrics(p: {
  rounds: number;
  parseFailures: number;
  repeatedTurns: number;
  calls: ExecutorRunResult['toolCalls'];
  initialMissing: number;
  currentMissing: number;
  providers: string[];
}): ExecutorRunMetrics {
  const rounds = Math.max(1, p.rounds);
  const totalCalls = p.calls.length;
  const failedCalls = p.calls.filter((c) => !c.ok).length;
  const toolFailRatio = totalCalls > 0 ? failedCalls / totalCalls : 0;
  const progressRatio =
    p.initialMissing > 0
      ? Math.max(0, Math.min(1, 1 - p.currentMissing / p.initialMissing))
      : 1;
  // 健康度：解析失败 / 重复 / 工具失败率 / 反向进度都是扣分项。
  const badRoundsRatio = Math.min(1, (p.parseFailures + p.repeatedTurns) / rounds);
  let score = 1 - badRoundsRatio * 0.6 - toolFailRatio * 0.2 - (1 - progressRatio) * 0.2;
  score = Math.max(0, Math.min(1, score));
  return {
    rounds,
    parseFailures: p.parseFailures,
    repeatedTurns: p.repeatedTurns,
    toolFailRatio,
    progressRatio,
    healthScore: score,
    providers: [...new Set(p.providers)],
  };
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + `\n... [truncated ${s.length - n} chars]` : s;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
