import { LocaleSchema } from '../../domain/locale.js';
import { z } from 'zod';
import { AcceptedContractChangeSchema } from './accepted_contract_changes.js';
import { PriorAttemptFailureSchema } from './execution_stall.js';
import { ObjectIdSchema } from '../../domain/identity/object_id.js';
import { LANGUAGES, PLAN_INTENTS, PROJECT_TYPES, StepSchema } from '../../domain/planning/execution_plan.js';
import { DEBUG_FAILURE_CATEGORIES } from '../../domain/quality/failure_category.js';
import {
  ChangeRequestTicketSchema, EnhancementTicketSchema, TicketSchema,
} from '../../domain/tickets/ticket.js';
import { RoleIdSchema, type RoleId } from '../../domain/workflow/role.js';
import { WorkIdSchema, type WorkId } from '../../domain/workflow/work.js';
import type { JsonOutputProtocol } from '../../llm/protocol_json.js';
import type { RuleBusinessChatOptions } from '../../llm/rule_business_request.js';
import { ModelPoolBindingSchema, type ChatMessage } from '../../llm/types.js';
import type { SkillOperationWindow } from '../../llm/window.js';

export const EXECUTION_TURN_TEMPLATE_VERSION = 'execution-turn/1' as const;
// Version 2 permits one model escape-insertion correction (D-3).
const TRANSFORMATIONS: JsonOutputProtocol['transformations'] = ['json-fence', 'trailing-comma', 'raw-string-control', 'escape-insertion'];
Object.freeze(TRANSFORMATIONS);
export const EXECUTION_TURN_PROTOCOL: JsonOutputProtocol = Object.freeze({
  id: 'execution-turn', version: '2', root: 'object', transformations: TRANSFORMATIONS,
});

const ObjectId = ObjectIdSchema.transform(value => ObjectIdSchema.parse(value.toLowerCase()));
const Text = z.string().refine(value => value.trim().length > 0);
const PositiveInteger = z.number().int().positive();

export { ModelPoolBindingSchema } from '../../llm/types.js';

/** Already registered by PM; ports retain this identity without selecting or creating an Actor. */
export const OperationActorBindingSchema = z.object({
  actorId: ObjectId, role: RoleIdSchema, roleVersion: Text, modelPool: Text.optional(),
}).strict();
export type OperationActorBinding = z.infer<typeof OperationActorBindingSchema>;

/**
 * Runtime pins the work, the actor's role and its model pool once per attempt, independently of
 * model output. The role says who is speaking; the work says what is being done.
 */
export const ExecutionRequestScopeSchema = ModelPoolBindingSchema.extend({
  projectId: ObjectId, phaseId: ObjectId, stepId: ObjectId, ticketId: ObjectId,
  executionId: z.uuid().transform(value => value.toLowerCase()), role: RoleIdSchema, work: WorkIdSchema,
  roleVersion: Text, actorId: ObjectId.optional(), assignmentId: ObjectId.optional(),
}).strict();
export type ExecutionRequestScope = z.infer<typeof ExecutionRequestScopeSchema>;

const DebugContextSchema = z.object({
  bugTicketId: z.string().optional(), reason: z.string(), failureLog: z.string(),
  /** The Debug brief's typed category; Rule applicability reads it, never the rendered brief. */
  failureCategory: z.enum(DEBUG_FAILURE_CATEGORIES).optional(),
  debugBrief: z.string().optional(), suggestions: z.string().optional(), repairRequired: z.boolean().optional(),
  verificationScope: z.object({
    stepId: z.string(), phase: StepSchema.shape.phase, testArgs: z.array(z.string()),
  }).strict().optional(),
  deferredVerificationScope: z.object({ stepId: z.string(), phase: StepSchema.shape.phase }).strict().optional(),
  phaseDeliveryVerification: z.object({ phaseId: z.string(), findingCode: z.string() }).strict().optional(),
  previousFailure: PriorAttemptFailureSchema.optional(),
  missingOutputs: z.array(z.string()).readonly().optional(),
}).strict();

// Domain projection replaces the draft display ID before the production attempt is executed.
export const ExecutionPromptStepSchema = StepSchema.extend({ id: z.union([ObjectId, StepSchema.shape.id]) });

/** Original framework inputs support only the existing deterministic per-provider window rendering. */
export const ExecutionPromptContextSchema = z.object({
  step: ExecutionPromptStepSchema, work: WorkIdSchema, role: RoleIdSchema.optional(),
  /** The plan's mode and project type, for Rule applicability (revision 11.4); not rendered. */
  project: z.object({ intent: z.enum(PLAN_INTENTS), projectType: z.enum(PROJECT_TYPES) }).strict().optional(),
  baselineTestExecution: z.enum(['execute', 'defer']).optional(),
  baselineTestExecutionReason: z.enum([
    'initial-pre-code', 'pre-code-correction', 'contract-change', 'source-delivery', 'code-step', 'post-code-correction', 'verification-step',
  ]).optional(),
  acceptedContractChanges: z.array(AcceptedContractChangeSchema).readonly().optional(),
  /** Captured opt-in keeps the renderer of earlier retained requests stable. */
  runtimeEvidence: z.literal('adaptive-v1').optional(),
  contextSnippets: z.array(z.object({
    path: z.string(), content: z.string(),
    /** Absent in retained requests captured before snippet provenance was recorded. */
    source: z.enum(['workspace', 'runtime']).optional(),
    priority: z.enum(['required', 'supporting']).optional(),
  }).strict()).optional(),
  ticket: TicketSchema.optional(), changeRequest: ChangeRequestTicketSchema.optional(),
  enhancement: EnhancementTicketSchema.optional(), debugContext: DebugContextSchema.optional(),
  ctx: z.object({
    allowedWrites: z.array(z.string()), inheritedTestAssets: z.array(z.string()).optional(),
    contractBasisDocuments: z.array(z.string()).optional(), preserveExistingFiles: z.boolean().optional(),
    rewriteExistingFiles: z.array(z.string()).optional(),
    contextWindowTokens: PositiveInteger.optional(), responseTokenBudget: PositiveInteger.optional(),
    feedbackCharBudget: PositiveInteger.optional(), readChunkBytes: PositiveInteger.optional(), writeChunkBytes: PositiveInteger.optional(),
  }).strict(),
}).strict();
export type ExecutionPromptContext = z.infer<typeof ExecutionPromptContextSchema>;

export const ExecutionTurnPayloadSchema = z.object({
  schemaVersion: z.literal(1), kind: z.literal('step-execution-turn'),
  templateVersion: z.literal(EXECUTION_TURN_TEMPLATE_VERSION), locale: LocaleSchema,
  /** The user's language, which deliverables are written in; absent, the prompt locale. */
  outputLocale: LocaleSchema.optional(),
  parseContext: z.object({ language: z.enum(LANGUAGES) }).strict(), round: PositiveInteger,
  promptContext: ExecutionPromptContextSchema, initialMissingOutputs: z.array(z.string()),
  tools: z.array(z.object({ name: Text, description: z.string(), argsSchema: z.record(z.string(), z.json()) }).strict())
    .refine(tools => new Set(tools.map(tool => tool.name)).size === tools.length, 'Tool names must be unique'),
  validation: z.object({
    completionQuality: z.boolean(), debuggerRecovery: z.boolean(), enforceRecoveryContract: z.boolean(),
    requireBugResolutionPlanBeforeAction: z.boolean(), allowNovelReadOnlyProbes: z.boolean(),
    seenProbeFingerprints: z.array(z.string()), baselineExecutionDeferred: z.boolean(),
    basisDocumentReads: z.array(z.string()).default([]),
  }).strict(),
}).strict();
export type ExecutionTurnPayload = z.infer<typeof ExecutionTurnPayloadSchema>;

const MessagesSchema = z.array(z.object({
  role: z.enum(['system', 'user', 'assistant']), content: z.string(),
}).strict()).min(1);

export class ExecutionTurnRequestInputError extends Error {
  readonly code = 'execution_turn_request_input_invalid';
  constructor(readonly reason: 'payload' | 'messages' | 'scope', options?: ErrorOptions) {
    super(`Execution turn request input failed: ${reason}`, options);
    this.name = 'ExecutionTurnRequestInputError';
  }
}

export class ExecutionTurnRequestConfigurationError extends Error {
  readonly code = 'execution_turn_request_not_configured';
  constructor() {
    super('Step execution requires a Runtime request port.');
    this.name = 'ExecutionTurnRequestConfigurationError';
  }
}

/** A local retained-request interruption, distinct from model refusal and product Tool failure. */
export class ExecutionTurnRequestFailure extends Error {
  readonly code = 'execution_turn_request_failed';
  constructor(
    readonly details: Readonly<{ stepId: string; work: WorkId; role?: RoleId; round: number }>, options?: ErrorOptions,
  ) {
    super(`Execution turn request failed for ${details.stepId}/${details.work} round ${details.round}`, options);
    this.name = 'ExecutionTurnRequestFailure';
  }
}

export type ExecutionTurnContractViolationReason = 'turn-shape' | 'quality-assessment-shape' | 'quality-assessment-missing'
  | 'debugger-empty-turn' | 'debugger-invalid-actions' | 'debugger-plan-required' | 'debugger-no-actions'
  | 'debugger-no-allowed-actions' | 'debugger-repeated-probe';

export class ExecutionTurnContractViolation extends Error {
  readonly code = 'execution_turn_contract_violation';
  constructor(readonly reason: ExecutionTurnContractViolationReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExecutionTurnContractViolation';
  }
}

export class ExecutionTurnRoundRefusal extends Error {
  readonly code = 'execution_turn_round_refused';
  constructor(
    readonly stage: 'protocol' | 'completion', readonly output: string,
    readonly details: Readonly<Record<string, unknown>>, options?: ErrorOptions,
  ) {
    super(`Execution turn round refused: ${stage}`, options);
    this.name = 'ExecutionTurnRoundRefusal';
  }
}

export class ExecutionTurnEnvelopeError extends Error {
  readonly code = 'execution_turn_envelope_rejected';
  constructor(readonly key: string, readonly partialOutput: string) {
    super(`invalid Executor response envelope: unexpected top-level key "${key}"`);
    this.name = 'ExecutionTurnEnvelopeError';
  }
}

export interface ExecutionResponseIdentity {
  logicalRequestId: string; providerAttemptId: string; responseRecordId: string;
  provider: string; model: string; responseEvidenceDigest: string;
}

export interface ExecutionTurnRequestPort {
  readonly name: string;
  send(input: {
    payload: ExecutionTurnPayload; messages: readonly ChatMessage[]; options?: RuleBusinessChatOptions;
    validate: (text: string) => void | Promise<void>; onWindow?: (window: SkillOperationWindow) => void; signal?: AbortSignal;
  }): Promise<{ text: string; provider: string; responseIdentity?: ExecutionResponseIdentity }>;
}
export type ExecutionTurnRequestPortFactory = (scope: ExecutionRequestScope) => ExecutionTurnRequestPort;

export function validateExecutionRequestScope(input: unknown): ExecutionRequestScope {
  const parsed = ExecutionRequestScopeSchema.safeParse(input);
  if (!parsed.success) throw new ExecutionTurnRequestInputError('scope', { cause: parsed.error });
  return freeze(parsed.data);
}

export function validateExecutionTurnPayload(input: unknown): ExecutionTurnPayload {
  const parsed = ExecutionTurnPayloadSchema.safeParse(input);
  if (!parsed.success) throw new ExecutionTurnRequestInputError('payload', { cause: parsed.error });
  return freeze(parsed.data);
}

export function validateExecutionTurnRequestMessages(input: unknown): readonly ChatMessage[] {
  const parsed = MessagesSchema.safeParse(input);
  if (!parsed.success) throw new ExecutionTurnRequestInputError('messages', { cause: parsed.error });
  return freeze(parsed.data);
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
