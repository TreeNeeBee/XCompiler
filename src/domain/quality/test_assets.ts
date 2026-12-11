import {
  V_MODEL_TEST_PHASES,
  V_MODEL_TEST_TO_SOURCE_PHASE,
  type Language,
  type Plan,
  type Phase,
  type Step,
  type VModelTestPhase,
} from '../planning/execution_plan.js';
import { phaseDocForIteration } from '../planning/document_contract.js';
import { getLanguageContract } from '../planning/language_contract.js';
import { inspectorSourcePath, type DeliveryGate } from './delivery_gate.js';

export type TestAssetKind = 'case' | 'setup' | 'helper' | 'data' | 'config' | 'scenario';

export interface TestAssetContext {
  readonly cases: ReadonlySet<string>;
  readonly scenarios: ReadonlySet<string>;
}

const PATH_WILDCARD = /[*?]/u;

/** Explicit test selectors and direct scenario invocations describe independent uses of a file. */
export function testAssetContext(gate?: DeliveryGate, declaredTests: readonly string[] = []): TestAssetContext {
  const scenarios = new Set<string>();
  const cases = new Set(declaredTests.map(normalizePath));
  for (const scenario of gate?.scenarios ?? []) {
    const commands = [...(scenario.inspect ?? []), ...(scenario.execution ? [scenario.execution] : [])];
    for (const command of commands) {
      const args = testRunnerArgs(command);
      if (args) {
        for (const arg of testSelectors(args)) {
          const path = normalizePath(arg.split('::')[0]!);
          if (path.startsWith('tests/')) cases.add(path);
        }
      } else {
        const file = inspectorSourcePath(command);
        if (file?.startsWith('tests/')) scenarios.add(file);
      }
    }
  }
  return { cases, scenarios };
}

export function planTestAssetContext(plan: Pick<Plan, 'implementationPhases' | 'phaseId' | 'architectureModules'>): TestAssetContext {
  const phase = plan.implementationPhases?.find(item => item.id === plan.phaseId);
  return testAssetContext(phase?.deliveryGate, plan.architectureModules?.flatMap(module => module.testPaths));
}

function testRunnerArgs({ command, args }: { command: string; args: readonly string[] }): readonly string[] | undefined {
  if (command === 'pytest' || command === 'vitest') return args;
  if (['python', 'python3'].includes(command) && args[0] === '-m' && args[1] === 'pytest') return args.slice(2);
  if (command === 'npx' && args[0] === 'vitest') return args.slice(1);
  if (command === 'npm' && (args[0] === 'test' || args[0] === 'run' && args[1] === 'test')) {
    const runnerArgs = args.slice(args[0] === 'test' ? 1 : 2);
    return runnerArgs[0] === '--' ? runnerArgs.slice(1) : runnerArgs;
  }
  return undefined;
}

const TEST_OPTIONS_WITHOUT_VALUE: ReadonlySet<string> = new Set([
  '-v', '-q', '-s', '-l', '-x', '--exitfirst', '--run', '--verbose', '--quiet', '--no-header', '--no-summary', '--disable-warnings',
  '--showlocals', '--strict-markers', '--strict-config', '--runxfail', '--cache-clear', '--setup-show', '--ff',
  '--failed-first', '--nf', '--new-first', '--silent', '--coverage', '--cov', '--cov-branch', '--no-cov',
]);

/** Distinguish boolean flags and short flag groups from options with a separate argument. */
export function testOptionMayTakeSeparateValue(option: string): boolean {
  if (option.includes('=') || TEST_OPTIONS_WITHOUT_VALUE.has(option)) return false;
  return !/^-[A-Za-z]+$/u.test(option) ||
    !Array.from(option.slice(1)).every(flag => TEST_OPTIONS_WITHOUT_VALUE.has(`-${flag}`));
}

/** Positional runner arguments, before resolving selectors against the workspace. */
export function testSelectors(args: readonly string[]): string[] {
  const selectors: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === '--') {
      selectors.push(...args.slice(index + 1));
      break;
    }
    if (!arg.startsWith('-')) {
      selectors.push(arg);
      continue;
    }
    const next = args[index + 1];
    if (testOptionMayTakeSeparateValue(arg) && next !== undefined && !next.startsWith('-')) index += 1;
  }
  return selectors;
}

export function classifyTestAsset(path: string, language: Language, context?: TestAssetContext): TestAssetKind | undefined {
  const file = normalizePath(path);
  if (PATH_WILDCARD.test(file) || file.split('/').some(part => part === '.' || part === '..' || part === '')) return undefined;
  const name = file.split('/').at(-1)!;
  const inTests = file.startsWith('tests/');
  const testConfig = language === 'python'
    ? name === 'pytest.ini' || name === '.pytest.ini'
    : /^vitest\.(?:config|workspace)\.[cm]?[jt]s$/u.test(name);
  if (testConfig && (inTests || name === file)) return 'config';
  if (!inTests) return undefined;
  const code = getLanguageContract(language).codeExtensions.some(extension => file.endsWith(extension));
  if (language === 'python' && name === 'conftest.py') return 'setup';
  if (/^tests\/(?:fixtures|data)\//u.test(file)) return context?.scenarios.has(file) ? 'scenario' : 'data';
  if (code && file.startsWith('tests/setup/')) return 'setup';
  const namedCase = language === 'python'
    ? /^(?:test_.*|.*_test)\.py$/u.test(name)
    : /\.(?:test|spec)\.tsx?$/u.test(name);
  if (code && (namedCase || context?.cases.has(file))) return 'case';
  if (context?.scenarios.has(file)) return 'scenario';
  return code ? 'helper' : 'data';
}

export function isExecutableTestPath(path: string, language: Language, context?: TestAssetContext): boolean {
  return classifyTestAsset(path, language, context) === 'case';
}

/** An owned test code file has write/provenance scope independent of its execution role. */
export function isTestCodeAssetPath(path: string, language: Language, context?: TestAssetContext): boolean {
  const file = normalizePath(path);
  if (!file.startsWith('tests/')) return false;
  // Write patterns may describe test code ownership. A runner selector identifies a concrete file.
  if (PATH_WILDCARD.test(file)) return getLanguageContract(language).codeExtensions.some(extension => file.endsWith(extension));
  const kind = classifyTestAsset(file, language, context);
  return kind === 'case' || kind === 'setup' || kind === 'helper' || kind === 'config' ||
    kind === 'data' && getLanguageContract(language).codeExtensions.some(extension => file.endsWith(extension));
}

/**
 * Paths reserved for risk tests created by a verification Step at runtime.
 *
 * A Planner must never assign these paths to a left-side baseline owner or list them as a
 * right-side planned input/output. Runtime derives the canonical `tests/verification/...` root
 * from the executing Step. Common `supplement*` spellings are reserved as well so an LLM cannot
 * accidentally turn a verification-owned test into an upstream baseline merely by choosing a
 * different directory name.
 */
export function isRuntimeOwnedVerificationTestPath(path: string): boolean {
  const normalized = normalizePath(path).toLowerCase();
  if (!normalized.startsWith('tests/')) return false;
  if (normalized.startsWith('tests/verification/')) return true;
  return /(?:^|\/)(?:supplement|supplements|supplemental)(?:\/|[._-])/u.test(
    normalized.slice('tests/'.length),
  );
}

export function pairedSourceSteps(steps: Step[], testStep: Step): Step[] {
  const sourcePhase =
    V_MODEL_TEST_TO_SOURCE_PHASE[testStep.phase as VModelTestPhase];
  if (!sourcePhase) return [];
  const iterationId = testStep.iterationId ?? 'P1';
  return steps.filter(
    (step) =>
      (step.iterationId ?? 'P1') === iterationId &&
      step.phase === sourcePhase,
  );
}

/** Executable baseline tests authored and owned by a left-side V-model Step. */
export function developmentBaselineTestAssetPaths(
  sourceStep: { readonly outputs: readonly string[] },
  language: Language,
  context?: TestAssetContext,
): string[] {
  return [...new Set(
    sourceStep.outputs
      .map(normalizePath)
      .filter((path) => isExecutableTestPath(path, language, context)),
  )];
}

/** Declared support may affect the baseline even though it never becomes a runner selector. */
export function developmentTestSupportPaths(
  sourceStep: { readonly outputs: readonly string[] },
  language: Language,
  context?: TestAssetContext,
): string[] {
  return [...new Set(sourceStep.outputs.map(normalizePath).filter((file) => {
    const kind = classifyTestAsset(file, language, context);
    return kind === 'setup' || kind === 'helper' || kind === 'data' || kind === 'config';
  }))];
}

/**
 * Resolve the executable tests consumed by a right-side V-model phase.
 *
 * Source outputs and explicit test-step inputs are canonical. Right-side
 * outputs are deliberately excluded because validation phases cannot own tests.
 */
export function pairedTestAssetPaths(
  steps: Step[],
  testStep: Step,
  language: Language,
  context?: TestAssetContext,
): string[] {
  const paths = [
    ...pairedSourceSteps(steps, testStep).flatMap((step) => step.outputs),
    ...testStep.inputs,
  ];
  return [...new Set(
    paths
      .map(normalizePath)
      .filter((path) => isExecutableTestPath(path, language, context)),
  )];
}

/**
 * Verification-owned test namespace.
 *
 * Keeping supplements outside the paired source suite makes ownership and defect routing
 * unambiguous: a defect here returns to the verification Step; a baseline/product defect returns
 * to the paired source Step.
 */
export function verificationSupplementRoot(step: Pick<Step, 'id' | 'iterationId' | 'phase'>): string {
  const id = step.id.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-');
  return `${supplementLevelRoot(step.iterationId ?? 'P1', step.phase)}${id}/`;
}

/** The one place the supplement namespace is spelled. */
export const VERIFICATION_SUPPLEMENT_DIR = 'tests/verification';

/**
 * The relative prefix a file in the supplement root needs to reach the repository root.
 *
 * The root nests an iteration, a phase, and a Step id, so a supplement sits five directories down
 * and one of those segments is a UUID. A Step asked to import the product from there has to count
 * that depth by hand, and a live UNIT_TEST spent all seven of its attempts on the same off-by-one
 * prefix — `../../../../src/...` instead of `../../../../../src/...` — while every baseline case
 * around it passed.
 */
export function verificationSupplementUpwardPrefix(root: string): string {
  return '../'.repeat(root.replace(/\/+$/u, '').split('/').length);
}

/** A Step of some Phase, as far as test ownership needs it. */
export interface TestAssetOwnerStep {
  /** The Phase's iteration name, such as `P1`. */
  readonly iteration: string;
  readonly phase: Phase;
  readonly outputs: readonly string[];
  readonly testAssets?: TestAssetContext;
}

/**
 * Test assets an earlier Phase left that the Step of the same level in this Phase now owns.
 *
 * Each Phase's tests stay in the suite as regression, so a later Phase that deliberately changes a
 * contract leaves earlier assertions stale. They used to belong to nobody in the later Phase: every
 * Step of a live P2 declined the change as not its file, and the run stopped on the same failure.
 * A development Step inherits its earlier counterparts' baseline and support code for ownership
 * checks. A verification Step inherits its level's earlier supplement roots.
 */
export function inheritedTestAssets(
  phase: Phase,
  earlier: readonly TestAssetOwnerStep[],
  language: Language,
): string[] {
  if ((V_MODEL_TEST_PHASES as readonly string[]).includes(phase)) return inheritedSupplementRoots(phase, earlier);
  const { codeExtensions } = getLanguageContract(language);
  return [...new Set(earlier.filter((step) => step.phase === phase)
    .flatMap((step) => step.outputs.map(normalizePath).filter((file) =>
      codeExtensions.some(extension => file.endsWith(extension)) && isTestCodeAssetPath(file, language, step.testAssets))))];
}

export function inheritedBaselineTestAssets(
  phase: Phase,
  earlier: readonly TestAssetOwnerStep[],
  language: Language,
): string[] {
  return [...new Set(earlier.filter((step) => step.phase === phase)
    .flatMap((step) => developmentBaselineTestAssetPaths(step, language, step.testAssets)))];
}

const CONTRACT_LEVELS = ['REQUIREMENT_ANALYSIS', 'HIGH_LEVEL_DESIGN', 'DETAILED_DESIGN'] as const satisfies readonly Phase[];

/**
 * The documents that may justify changing a test at this level: its paired level and those above.
 *
 * A test may only be moved by a contract at least as close to the user as itself. What a user can
 * observe is asserted at the functional level, and only a requirement may change that; a design
 * written in the same Phase cannot talk its way out of a behaviour the requirement still demands.
 */
export function contractBasisDocuments(phase: Phase, iterationId: string): string[] {
  const source = (V_MODEL_TEST_PHASES as readonly Phase[]).includes(phase)
    ? V_MODEL_TEST_TO_SOURCE_PHASE[phase as VModelTestPhase]
    : phase;
  const depth = CONTRACT_LEVELS.indexOf(source as (typeof CONTRACT_LEVELS)[number]);
  const levels = depth < 0 ? CONTRACT_LEVELS : CONTRACT_LEVELS.slice(0, depth + 1);
  return levels.flatMap((level) => phaseDocForIteration(level, iterationId) ?? []);
}

/**
 * Whether a change to an inherited test at this level also needs a judge to confirm the citation.
 * A check of the citation proves it is real, not that it applies, and the functional level is what
 * a user observes: a true sentence about columns must not relax an assertion about warnings.
 */
export function requiresContractBasisJudgement(phase: Phase): boolean {
  return phase === 'REQUIREMENT_ANALYSIS' || phase === 'FUNCTIONAL_TEST';
}

/** The supplement roots a verification level's earlier Phases left, one per earlier iteration. */
export function inheritedSupplementRoots(phase: Phase, earlier: readonly TestAssetOwnerStep[]): string[] {
  return [...new Set(earlier.filter((step) => step.phase === phase)
    .map((step) => supplementLevelRoot(step.iteration, phase)))];
}

/**
 * The Step type that owns a test file in this Phase: a supplement's level from its path, otherwise
 * the Step whose outputs declare it, in this Phase or inherited from an earlier one. Undefined when
 * no Step declares it.
 */
export function testAssetOwnerPhase(
  path: string,
  current: readonly Pick<TestAssetOwnerStep, 'phase' | 'outputs'>[],
  earlier: readonly TestAssetOwnerStep[],
): Phase | undefined {
  const normalized = normalizePath(path);
  const supplement = new RegExp(`^${VERIFICATION_SUPPLEMENT_DIR}/[^/]+/([^/]+)/`, 'u').exec(normalized);
  if (supplement) {
    return (V_MODEL_TEST_PHASES as readonly Phase[]).find((phase) => phaseSegment(phase) === supplement[1]);
  }
  const declares = (step: Pick<TestAssetOwnerStep, 'outputs'>) => step.outputs.some((output) => normalizePath(output) === normalized);
  return current.find(declares)?.phase ?? earlier.find(declares)?.phase;
}

function supplementLevelRoot(iteration: string, phase: Phase): string {
  return `${VERIFICATION_SUPPLEMENT_DIR}/${iterationSegment(iteration)}/${phaseSegment(phase)}/`;
}

function iterationSegment(iteration: string): string {
  return iteration.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-');
}

function phaseSegment(phase: string): string {
  return phase.toLowerCase().replaceAll('_', '-');
}

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\/+/u, '');
}
