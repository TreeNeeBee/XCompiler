import { z } from 'zod';

/** What a delivery gate protects. */
export const DELIVERY_GATE_KINDS = [
  'baseline-test',
  'verification-acceptance',
  'phase-delivery',
] as const;

/** The three validation classes a Step delivery gate can compose. */
export const DELIVERY_GATE_VALIDATION_TYPES = [
  'deliverable-validation',
  'baseline-test',
  'supplemental-functional-test',
] as const;

export const BASELINE_EXECUTION_POLICIES = [
  'defer-until-code',
  'required',
  'freeze-then-required',
  'phase-aggregate',
] as const;

export const TEST_ASSET_POLICIES = [
  'generate-baseline',
  'inspect-supplement-freeze-execute',
  'phase-aggregate',
] as const;

export const EXTERNAL_DATA_POLICIES = [
  'controlled',
  'record-replay',
  'live',
] as const;

export const DeliveryGateScenarioSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  operation: z.string().min(1),
  environment: z.enum(['controlled', 'record-replay', 'live']),
  expected: z.string().min(1),
  /**
   * Workspace files the scenario reads. Each is a declared output of a Step that runs before CODE or
   * of the functional-test Step, so the gate can check they exist and say who owes a missing one.
   */
  inputs: z.array(z.string().min(1)).optional(),
  execution: z.object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    /** The exit code the expectation requires, when it is not 0 (for example a partial-failure code). */
    expectExitCode: z.number().int().min(0).max(255).optional(),
  }).strict().optional(),
  /**
   * Commands run after the scenario that print what the expectation checks, when the result itself
   * cannot be read as text (a spreadsheet, an image, an archive). Their output is the judge's evidence.
   */
  inspect: z.array(z.object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
  }).strict()).optional(),
}).strict();

export type DeliveryGateScenario = z.infer<typeof DeliveryGateScenarioSchema>;

/** A directly invoked project script. Its arguments may be data files or options. */
export function inspectorSourcePath(command: { command: string; args: readonly string[] }): string | undefined {
  const file = (['python', 'python3', 'node'].includes(command.command) ? command.args[0] :
    command.command.includes('/') ? command.command : undefined)?.replace(/^\.\//u, '');
  return file && !file.startsWith('-') && !file.includes('\\') && !file.includes(':') && !file.includes('\0') &&
    file.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git') ? file : undefined;
}

export const DeliveryGateSceneSchema = z.object({
  scenario: DeliveryGateScenarioSchema,
  capturedAt: z.string().datetime({ offset: true }),
  command: z.string().min(1),
  exitCode: z.number().int(),
  timedOut: z.boolean(),
  stdoutTail: z.string().optional(),
  stderrTail: z.string().optional(),
  /** What each declared inspect command printed after the scenario ran. */
  inspections: z.array(z.object({
    command: z.string().min(1),
    exitCode: z.number().int(),
    timedOut: z.boolean(),
    stdoutTail: z.string().optional(),
    stderrTail: z.string().optional(),
    /** Stable project files named in the inspector arguments or declared scenario inputs. */
    observedFiles: z.array(z.object({ path: z.string().min(1), digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u) }).strict()).optional(),
  }).strict()).optional(),
}).strict();

export type DeliveryGateScene = z.infer<typeof DeliveryGateSceneSchema>;

/**
 * Whether a live scenario met its expectation and, when it did not, who owns the correction.
 *
 * The process result is only evidence. A protocol status, exception, empty result, or timeout does
 * not identify a Ticket type by itself. Runtime asks an LLM to compare the accepted project framing
 * with the observed result, then persists the typed verdict so downstream control flow never has to
 * match that explanation as prose.
 */
export const SCENARIO_TICKET_TYPES = ['bug', 'change-request'] as const;
export type ScenarioTicketType = typeof SCENARIO_TICKET_TYPES[number];

export const SCENARIO_REPAIR_TARGETS = [
  'requirement-analysis',
  'high-level-design',
  'detailed-design',
  'code',
] as const;
export type ScenarioRepairTarget = typeof SCENARIO_REPAIR_TARGETS[number];

interface ScenarioOutcomeVerdictBase {
  /** Why the produced result does or does not meet `expected`, in the judge's words. */
  reason: string;
  /** What the judgement was made from: output excerpts, artifact paths, command output. */
  evidence: string[];
}

export type ScenarioOutcomeVerdict = ScenarioOutcomeVerdictBase & (
  | { ok: true; ticketType?: never; target?: never; unverifiable?: never; planConflict?: never }
  | {
      ok: false;
      /** Bug for an incorrect implementation; CR when an accepted capability/contract must change. */
      ticketType: ScenarioTicketType;
      /** V-model owner of the implementation repair or accepted contract change. */
      target: ScenarioRepairTarget;
      unverifiable?: never;
      planConflict?: never;
    }
  | {
      ok: false;
      /**
       * The evidence cannot show part of the expectation. That is the scenario's declaration to fix —
       * it gives the judge nothing to read — not a defect any Step could repair.
       */
      unverifiable: true;
      ticketType?: never;
      target?: never;
      planConflict?: never;
    }
  | {
      ok: false;
      /**
       * The Phase's frozen requirement fixes something differently from the confirmed plan. The plan
       * outranks it, so requirement analysis brings it back before anything else is judged: whatever
       * the run showed was built on the wrong contract. `reason` names the point, quoting both.
       */
      planConflict: true;
      ticketType: 'change-request';
      target: 'requirement-analysis';
      unverifiable?: never;
    }
);

/** One file as it stood before a scenario ran, so what that scenario produced can be told apart. */
export interface ScenarioArtifactSnapshot {
  path: string;
  mtimeMs: number;
}

export type ScenarioOutcomeJudge = (input: {
  scenario: DeliveryGateScenario;
  scene: DeliveryGateScene;
  /**
   * The workspace as it stood immediately before *this* scenario ran.
   *
   * Taken per scenario, not once per Phase: the audit runs its own test and entrypoint checks before
   * the first scenario, and each scenario changes files the next one would otherwise inherit. A
   * shared snapshot credits all of that to whichever scenario is being judged.
   */
  before: readonly ScenarioArtifactSnapshot[];
}) => Promise<ScenarioOutcomeVerdict>;

const DeliveryGateInputSchema = z.object({
  kind: z.enum(DELIVERY_GATE_KINDS),
  summary: z.string().min(1),
  checks: z.array(z.string().min(1)).min(1),
  validationTypes: z.array(z.enum(DELIVERY_GATE_VALIDATION_TYPES)).min(1).optional(),
  baselineExecutionPolicy: z.enum(BASELINE_EXECUTION_POLICIES).optional(),
  testAssetPolicy: z.enum(TEST_ASSET_POLICIES),
  externalDataPolicy: z.enum(EXTERNAL_DATA_POLICIES),
  /** Executable user journeys owned by this gate, rather than by an individual V-model Step. */
  scenarios: z.array(DeliveryGateScenarioSchema).default([]),
  /** A right-side supplement is immutable once the executable gate starts. */
  freezeBeforeExecution: z.boolean().default(false),
  /** Every independent finding becomes its own Ticket; findings are never flattened. */
  routeEachFinding: z.literal(true).default(true),
}).strict();

export const DeliveryGateSchema = DeliveryGateInputSchema.transform((gate) => ({
  ...gate,
  validationTypes: gate.validationTypes ?? defaultValidationTypes(gate.kind),
  baselineExecutionPolicy:
    gate.baselineExecutionPolicy ?? defaultBaselineExecutionPolicy(gate.kind),
}));

export type DeliveryGate = z.infer<typeof DeliveryGateSchema>;

export const DELIVERY_GATE_FINDING_CATEGORIES = [
  'test-defect',
  'product-defect',
  'change-request',
  'test-incomplete',
  'quality-shortfall',
  'deliverable-defect',
  'dependency',
] as const;

export const DELIVERY_GATE_FINDING_TARGETS = [
  'current-step',
  'paired-source',
  'requirement-analysis',
  'high-level-design',
  'detailed-design',
  'code',
  'unit-test',
  'integration-test',
  'module-test',
  'functional-test',
] as const;
export type DeliveryGateFindingTarget = typeof DELIVERY_GATE_FINDING_TARGETS[number];

/**
 * The Step type each absolute target names; `current-step` and `paired-source` are relative to the
 * reporting Step. Every router reads this one table: three routers each spelled the mapping as a
 * chain whose last branch was CODE, so a target added to the enum would have reached CODE silently.
 */
export const FINDING_TARGET_STEP_TYPE = {
  'requirement-analysis': 'REQUIREMENT_ANALYSIS',
  'high-level-design': 'HIGH_LEVEL_DESIGN',
  'detailed-design': 'DETAILED_DESIGN',
  code: 'CODE',
  'unit-test': 'UNIT_TEST',
  'integration-test': 'INTEGRATION_TEST',
  'module-test': 'MODULE_TEST',
  'functional-test': 'FUNCTIONAL_TEST',
} as const satisfies Record<Exclude<DeliveryGateFindingTarget, 'current-step' | 'paired-source'>, string>;

export type AbsoluteFindingTarget = keyof typeof FINDING_TARGET_STEP_TYPE;

/** The absolute target naming a Step type. */
export function findingTargetForStepType(type: (typeof FINDING_TARGET_STEP_TYPE)[AbsoluteFindingTarget]): AbsoluteFindingTarget {
  return (Object.keys(FINDING_TARGET_STEP_TYPE) as AbsoluteFindingTarget[])
    .find((target) => FINDING_TARGET_STEP_TYPE[target] === type)!;
}

/**
 * One independently actionable problem discovered by a gate.
 *
 * This is evidence awaiting PM intake, not a Ticket. Inside a Phase the discovering actor supplies
 * the context; at the Phase boundary Runtime supplies the captured scene. PM alone materializes and
 * routes a Phase-local Ticket without inventing or rewriting that context.
 */
export const DeliveryGateFindingSchema = z.object({
  category: z.enum(DELIVERY_GATE_FINDING_CATEGORIES),
  /** Stable machine code: reuse it for the same problem and change it for an independent problem. */
  code: z.string().min(1),
  summary: z.string().min(1),
  evidence: z.array(z.string().min(1)).min(1),
  target: z.enum(DELIVERY_GATE_FINDING_TARGETS),
  /** Case selectors cited by this finding from the current test gate. Runtime verifies them against its receipt. */
  testSelectors: z.array(z.string().trim().min(1)).optional(),
  /** Workspace artifacts the correction is allowed to modify. */
  affectedArtifacts: z.array(z.string().min(1)).default([]),
  dependencyPackages: z.array(z.string().min(1)).default([]),
  /** Immutable execution scene supplied to PM; this is evidence, not a Ticket. */
  scene: DeliveryGateSceneSchema.optional(),
}).strict().superRefine((finding, ctx) => {
  if (finding.category === 'dependency' && finding.dependencyPackages.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['dependencyPackages'],
      message: 'A dependency finding must name at least one package',
    });
  }
});

export type DeliveryGateFinding = z.infer<typeof DeliveryGateFindingSchema>;

export type DevelopmentDeliveryGateStage =
  | 'REQUIREMENT_ANALYSIS'
  | 'HIGH_LEVEL_DESIGN'
  | 'DETAILED_DESIGN'
  | 'CODE';

const DEVELOPMENT_DELIVERY_CHECKS: Record<DevelopmentDeliveryGateStage, string[]> = {
  REQUIREMENT_ANALYSIS: [
    'Validate the requirement deliverables for topic traceability, observable acceptance criteria, scope, constraints, and unresolved decisions.',
    'Validate the functional baseline test plan and cases against the accepted requirements without requiring product code to exist.',
  ],
  HIGH_LEVEL_DESIGN: [
    'Validate the architecture deliverables for system placement, module boundaries, external interfaces, APIs, dependencies, and ownership.',
    'Validate architecture feasibility and trace every planned module and contract to its module baseline tests.',
  ],
  DETAILED_DESIGN: [
    'Validate the detailed design for upstream architecture alignment, internal data/control flow, error handling, and implementation contracts.',
    'Validate the implementation solution and trace cross-module behavior to its integration baseline tests.',
  ],
  CODE: [
    'Validate the code deliverables against the detailed design, declared source ownership, build/static checks, and public contracts.',
    'Validate that the unit baseline tests exercise the implemented product behavior rather than duplicate it.',
  ],
};

export function baselineDeliveryGate(
  name: string,
  stage: DevelopmentDeliveryGateStage = 'CODE',
): DeliveryGate {
  return {
    kind: 'baseline-test',
    summary: `${name} validates its stage deliverables and paired baseline tests.`,
    checks: [
      ...DEVELOPMENT_DELIVERY_CHECKS[stage],
      'Validate that every declared deliverable and paired baseline test asset exists, is complete, and is reviewable.',
      stage === 'CODE'
        ? 'Execute the paired unit baseline tests and require them to pass before delivery.'
        : 'Follow the Runtime baseline execution policy. When execution is deferred, validate the paired test assets statically and record the deferral.',
    ],
    validationTypes: ['deliverable-validation', 'baseline-test'],
    baselineExecutionPolicy: stage === 'CODE' ? 'required' : 'defer-until-code',
    testAssetPolicy: 'generate-baseline',
    externalDataPolicy: 'controlled',
    scenarios: [],
    freezeBeforeExecution: false,
    routeEachFinding: true,
  };
}

export function verificationDeliveryGate(name: string): DeliveryGate {
  return {
    kind: 'verification-acceptance',
    summary: `${name} independently accepts the paired behavior against its quality thresholds.`,
    checks: [
      'Inspect the paired baseline tests for completeness and contract alignment.',
      'Add only risk-driven supplemental tests under this verification Step ownership.',
      'Freeze the resulting baseline plus supplemental suite before execution.',
      'Execute the frozen suite and evaluate the Step KPI and tolerance thresholds.',
    ],
    validationTypes: ['baseline-test', 'supplemental-functional-test'],
    baselineExecutionPolicy: 'freeze-then-required',
    testAssetPolicy: 'inspect-supplement-freeze-execute',
    externalDataPolicy: 'record-replay',
    scenarios: [],
    freezeBeforeExecution: true,
    routeEachFinding: true,
  };
}

export function phaseDeliveryGate(name: string, plannedChecks: readonly string[] = []): DeliveryGate {
  return {
    kind: 'phase-delivery',
    summary: `${name} passes complete deliverable and real-scenario acceptance.`,
    checks: [
      'Every V-model Step is closed and every corrective Ticket is closed or cancelled as a recorded duplicate.',
      'All declared deliverables exist and satisfy their acceptance contracts.',
      'The integrated project passes build, test, and entrypoint checks.',
      'The real user scenario passes against live external dependencies.',
      ...plannedChecks,
    ],
    validationTypes: [
      'deliverable-validation',
      'baseline-test',
      'supplemental-functional-test',
    ],
    baselineExecutionPolicy: 'phase-aggregate',
    testAssetPolicy: 'phase-aggregate',
    externalDataPolicy: 'live',
    scenarios: [{
      name: 'real-user-entrypoint',
      description: 'Exercise the delivered product as a user would, through its public entrypoint.',
      operation: 'Launch the documented primary user flow with live external dependencies.',
      environment: 'live',
      expected: 'The documented user flow completes successfully and returns usable output.',
    }],
    freezeBeforeExecution: true,
    routeEachFinding: true,
  };
}

function defaultValidationTypes(kind: (typeof DELIVERY_GATE_KINDS)[number]) {
  if (kind === 'baseline-test') {
    return ['deliverable-validation', 'baseline-test'] as const;
  }
  if (kind === 'verification-acceptance') {
    return ['baseline-test', 'supplemental-functional-test'] as const;
  }
  return [
    'deliverable-validation',
    'baseline-test',
    'supplemental-functional-test',
  ] as const;
}

function defaultBaselineExecutionPolicy(kind: (typeof DELIVERY_GATE_KINDS)[number]) {
  if (kind === 'baseline-test') return 'defer-until-code' as const;
  if (kind === 'verification-acceptance') return 'freeze-then-required' as const;
  return 'phase-aggregate' as const;
}
