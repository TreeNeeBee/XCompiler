import { DeliveryGateSceneSchema, type DeliveryGateFinding } from '../../domain/quality/delivery_gate.js';
import { failureIdentityKey, normalizeTestSelector, testSelectorPath } from '../../domain/tickets/failure_identity.js';
import type { BugTicket } from '../../domain/tickets/ticket.js';
import type { TestRunResult } from '../../sandbox/types.js';

export function docCheckName(file: string): string {
  switch (file) {
    case 'README.md': return 'readme';
    case 'docs/quickstart.md': return 'quickstart';
    case 'docs/api-guide.md': return 'api-guide';
    case 'docs/08-functional-test.md': return 'functional-test-doc';
    default: return `doc:${file}`;
  }
}

/** Only Runtime's check codes and the original Ticket's frozen scope select a replay. */
export function phaseBugCheckName(bug: BugTicket): string | undefined {
  const { code, identity } = bug.failure;
  if (code === 'required_delivery_document_missing' && identity.artifactTargets.length === 1) return docCheckName(identity.artifactTargets[0]!);
  if (code === 'executable_test_assets_missing') return 'test-files';
  if (code === 'entrypoint_smoke_failed') return 'entrypoint';
  if (code === 'typescript_package_manifest_missing') return 'package-json';
  const recordedScene = DeliveryGateSceneSchema.safeParse(bug.failure.details?.scene);
  if (recordedScene.success) return `scenario:${recordedScene.data.scenario.name}`;
  if (code.startsWith('delivery_check_failed:')) return code.slice('delivery_check_failed:'.length);
  for (const prefix of ['scenario_execution_failed:', 'scenario_expectation_failed:', 'scenario_plan_conflict:']) {
    if (code.startsWith(prefix)) return `scenario:${code.slice(prefix.length)}`;
  }
  return undefined;
}

export function matchesPhaseBugFinding(bug: BugTicket, finding: DeliveryGateFinding): boolean {
  const identity = bug.failure.identity;
  const category = bug.failure.details?.findingCategory;
  return (category === undefined || category === finding.category) && finding.target === bug.failure.details?.findingTarget &&
    failureIdentityKey({ ...identity, code: finding.code,
      category: finding.category === 'test-defect' ? 'contract' : 'test',
      operation: finding.scene?.scenario.operation, artifactTargets: finding.affectedArtifacts,
      testSelectors: finding.testSelectors ?? [] }) === failureIdentityKey(identity);
}

export function phaseBugTestVerdict(bug: BugTicket, result: TestRunResult): {
  status: 'passed' | 'recurring' | 'unverified'; evidence: string[];
} {
  const cases = result.caseResults;
  const required = bug.failure.identity.testSelectors.map(normalizeTestSelector);
  const files = bug.failure.identity.artifactTargets.filter(file => file.endsWith('.py'));
  const evidence: string[] = [];
  if (!cases || result.timedOut || ![0, 1].includes(result.exitCode)) return { status: 'unverified', evidence };
  // Historical owner findings only froze files. Every currently collected case in each of
  // those files needs a verdict. A deleted file, skip or incomplete teardown cannot pass.
  if (!required.length) {
    for (const file of files) {
      const collected = cases.collected?.filter(id => testSelectorPath(id) === file);
      if (!collected?.length) return { status: 'unverified', evidence: [`No collected cases for ${file}`] };
      required.push(...collected);
    }
  }
  if (!required.length) return { status: 'unverified', evidence };
  const passedCases = new Set(cases.passed);
  const failedCases = new Set(cases.failed);
  let missing = false;
  let failed = false;
  for (const id of required) {
    if (failedCases.has(id)) { failed = true; evidence.push(`FAIL ${id}`); }
    else if (passedCases.has(id)) evidence.push(`PASS ${id}`);
    else { missing = true; evidence.push(`UNVERIFIED ${id}`); }
  }
  // Historical file-only contracts cannot distinguish a new failure in the same file.
  if (failed) return { status: bug.failure.identity.testSelectors.length ? 'recurring' : 'unverified', evidence };
  return { status: missing ? 'unverified' : 'passed', evidence };
}
