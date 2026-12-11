import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AuditLogger } from '../src/audit/audit.js';
import type { AttemptResult } from '../src/application/execution/attempt_runner.js';
import { QualityAssessmentService } from '../src/application/execution/quality_assessment_service.js';
import { materializeProjectGraph, ProjectGraphPersistenceService } from '../src/application/planning/project_graph_persistence_service.js';
import {
  AttemptResultProcessor,
  correctiveAffectedArtifacts,
  isAgentExecutionStall,
  renderFindingMessage,
} from '../src/application/project_management/attempt_result_processor.js';
import { ProjectController } from '../src/application/project_management/project_controller.js';
import { TicketLifecycleService } from '../src/application/project_management/ticket_lifecycle_service.js';
import { TicketRegistrationService } from '../src/application/project_management/ticket_registration_service.js';
import { TicketWorkflow } from '../src/application/project_management/ticket_workflow.js';
import { PLAN_VERSION, type Plan } from '../src/domain/planning/execution_plan.js';
import type { Step } from '../src/domain/steps/step.js';
import { sameFailureIdentity } from '../src/domain/tickets/failure_identity.js';
import { DomainObjectRepository } from '../src/infrastructure/repository/domain_object_repository.js';
import { Workspace } from '../src/workspace/workspace.js';
import { failedTestOutcome } from './helpers/ticket_fixtures.js';
import { asTicket, objectsOf } from './support/domain_objects.js';

describe('development failures stay on the original work', () => {
  it.each(['REQUIREMENT_ANALYSIS', 'HIGH_LEVEL_DESIGN', 'DETAILED_DESIGN', 'CODE'] as const)(
    '%s does not manufacture a child Bug for a failed test or entrypoint', async (type) => {
      const routed: string[] = [];
      const audit: unknown[] = [];
      // A processor boundary fixture: all unrelated controller operations are intentionally absent.
      const processor = new AttemptResultProcessor({
        controller: {
          routeFailure: async () => { routed.push('bug'); throw new Error('unexpected Bug'); },
          routeQualityGap: async () => { routed.push('enhancement'); throw new Error('unexpected Enhancement'); },
        },
        audit: { event: async (_kind: string, _text: string, data: unknown) => { audit.push(data); } },
      } as unknown as ConstructorParameters<typeof AttemptResultProcessor>[0]);
      for (const ticketType of ['story', 'change-request', 'bug'] as const) {
        const failure = {
          kind: 'execution' as const, category: 'test' as const,
          code: type === 'CODE' ? 'entrypoint_launch_failed' : 'test_command_failed',
          message: 'captured failure', retryable: true, switchProvider: false,
          details: { exitCode: 1, originalEvidence: 'immutable evidence reference' },
        };
        const step = { id: 'step', type, projectId: 'project', name: type } as Step;
        const disposition = await processor.process({
          phase: { id: 'phase' },
          work: { step, ticket: { id: 'original', type: ticketType, name: 'original' } },
          steps: [step],
          result: { ok: false, failure, changedFiles: ['owned-output'], wikiEntryIds: [], testOutcomes: [] },
        } as unknown as Parameters<AttemptResultProcessor['process']>[0]);
        expect(disposition).toEqual({ action: 'continue' });
        expect(audit.at(-1)).toMatchObject({ ticketId: 'original', failure });
      }
      expect(routed).toEqual([]);
    },
  );
});

describe('correctiveAffectedArtifacts', () => {
  it('carries exact downstream outputs named by the Bug resolution into the CR', () => {
    const requirement = {
      type: 'REQUIREMENT_ANALYSIS',
      outputs: ['docs/01-requirement-analysis.md'],
    } as Step;
    const code = {
      type: 'CODE',
      outputs: ['src/cli.ts', 'src/reporter.ts'],
    } as Step;
    const result: AttemptResult = {
      ok: false, changedFiles: [], wikiEntryIds: [], testOutcomes: [],
      solutionPlan: 'The executable entry in src/cli.ts must be implemented by CODE.',
      bugResolutionDisposition: {
        outcome: 'deferred',
        reasonCategory: 'downstream-owned',
        rationale: 'The inspected executable entrypoint belongs to the downstream CODE Step.',
        affectedArtifacts: ['src/cli.ts'],
        evidence: ['src/cli.ts was inspected from the current workspace'],
      },
    };

    expect(correctiveAffectedArtifacts([requirement, code], requirement, result)).toEqual([
      'src/cli.ts',
    ]);
  });

  it('uses the current Step outputs when no downstream artifact was identified', () => {
    const requirement = {
      type: 'REQUIREMENT_ANALYSIS',
      outputs: ['docs/01-requirement-analysis.md'],
    } as Step;
    const result: AttemptResult = { ok: false, changedFiles: [], wikiEntryIds: [], testOutcomes: [] };

    expect(correctiveAffectedArtifacts([requirement], requirement, result)).toEqual([
      'docs/01-requirement-analysis.md',
    ]);
  });

  it.each(['created', 'closed'])('sends a baseline-only repair through the next Step when intermediate Steps are %s', async state => {
    const propagated: Array<Record<string, unknown>> = [];
    const requirement = {
      id: 'requirement-step',
      name: 'P1-S001',
      type: 'REQUIREMENT_ANALYSIS',
      projectId: 'project-id',
      phaseId: 'phase-id',
      outputs: ['docs/01-requirements.md', 'tests/functional/baseline.test.ts'],
      pairedStepId: 'functional-step',
    } as Step;
    const design = {
      id: 'design-step', name: 'P1-S002', type: 'HIGH_LEVEL_DESIGN', state,
      projectId: 'project-id', phaseId: 'phase-id', outputs: ['docs/02-design.md'],
    } as Step;
    const code = {
      id: 'code-step', name: 'P1-S004', type: 'CODE', state,
      projectId: 'project-id', phaseId: 'phase-id', outputs: ['src/main.ts'],
    } as Step;
    const functional = {
      id: 'functional-step', name: 'P1-S008', type: 'FUNCTIONAL_TEST',
      projectId: 'project-id', phaseId: 'phase-id', outputs: ['reports/functional.md'],
    } as Step;
    const processor = new AttemptResultProcessor({
      repository: {
        read: async () => undefined,
        list: async () => [],
        commit: async () => {},
      },
      controller: {
        propagateCorrectiveChange: async (input: Record<string, unknown>) => {
          propagated.push(input);
          return undefined;
        },
      },
      tickets: {},
      audit: { event: async () => {} },
      onTransition: async () => {},
    } as never);

    await processor.process({
      phase: { id: 'phase-id' } as never,
      work: {
        step: requirement,
        ticket: {
          id: 'bug-id',
          name: 'BUG-P1-001',
          type: 'bug',
          description: 'The functional baseline has a bad assertion.',
          acceptance: ['The paired baseline passes.'],
          source: { correlationId: 'correlation-id' },
        },
      } as never,
      steps: [requirement, design, code, functional],
      result: {
        ok: true,
        assessment: { id: 'assessment-id', evidence: ['baseline rewritten'] },
        changedFiles: ['tests/functional/baseline.test.ts'],
        changes: [],
        solutionPlan: 'Correct the functional baseline assertion.',
        wikiEntryIds: [],
        testOutcomes: [],
        gateFindings: [],
      } as never,
    });

    expect(propagated).toHaveLength(1);
    expect(propagated[0]?.affectedStepIds).toEqual(['design-step', 'code-step', 'functional-step']);
  });
});

describe('Change Request verification completion', () => {
  it('does not merge a passing target delivery rejected by its reporter', async () => {
    const auditEvents: Array<Record<string, unknown>> = [];
    const transitions: Array<Record<string, unknown>> = [];
    const recordedFailures: Array<Record<string, unknown>> = [];
    const processor = new AttemptResultProcessor({
      repository: { read: async () => undefined, list: async () => [], commit: async () => {} },
      controller: {
        completeChangeRequestStep: async () => ({
          status: 'rejected',
          closed: false,
          unprovenBugTicketIds: ['bug-id'],
        }),
        recordChangeRequestVerificationFailure: async (input: Record<string, unknown>) => {
          recordedFailures.push(input);
          return 'CR-P1-001 did not replay BUG-P1-001';
        },
      },
      tickets: {},
      audit: {
        event: async (_kind: string, _message: string, data: Record<string, unknown>) => {
          auditEvents.push(data);
        },
      },
      onTransition: async (event: unknown) => { transitions.push(event as Record<string, unknown>); },
    } as never);
    const step = {
      id: 'integration-step', name: 'P1-S006', type: 'INTEGRATION_TEST',
      projectId: 'project-id', phaseId: 'phase-id',
    } as Step;
    const disposition = await processor.process({
      phase: { id: 'phase-id' } as never,
      work: {
        step,
        ticket: {
          id: 'cr-id', name: 'CR-P1-001', type: 'change-request',
          source: { correlationId: 'correlation-id' },
        },
      } as never,
      steps: [step],
      result: {
        ok: true,
        assessment: { id: 'assessment-id', evidence: ['11 tests passed'] },
        changedFiles: [],
        changes: [],
        wikiEntryIds: [],
        testOutcomes: [],
        gateFindings: [],
      } as never,
    });

    expect(disposition).toEqual({ action: 'continue', integrate: false });
    expect(recordedFailures).toHaveLength(0);
    expect(auditEvents).toEqual([]);
    expect(transitions).toEqual([]);
  });
});

describe('renderFindingMessage', () => {
  it('does not repeat evidence that is already contained in the finding summary', () => {
    const detail = 'tests/functional/acceptance.test.ts directly awaits loadConfig without isolation';
    expect(renderFindingMessage(
      `Paired baseline test contract is incomplete: ${detail}`,
      [detail, 'Rewrite the invalid test against the declared product module.'],
    )).toBe([
      `Paired baseline test contract is incomplete: ${detail}`,
      'Rewrite the invalid test against the declared product module.',
    ].join('\n'));
  });

  it('keeps independent evidence in discovery order', () => {
    expect(renderFindingMessage('Module contract failed', ['exit=1', 'src/main.ts:42']))
      .toBe('Module contract failed\nexit=1\nsrc/main.ts:42');
  });
});

describe('corrective routing evidence', () => {
  it.each([
    ['product-defect', 'single'], ['test-defect', 'single'], ['product-defect', 'file'],
    ['product-defect', 'bound'], ['product-defect', 'unknown'], ['product-defect', 'unobserved'],
    ['product-defect', 'parameter-id'], ['product-defect', 'partial-group'],
  ] as const)('uses receipt-backed %s case verdicts for %s attribution', async (category, attribution) => {
    const root = await mkdtemp(path.join(tmpdir(), 'xcompiler-finding-replay-'));
    try {
      const repository = new DomainObjectRepository(new Workspace(root));
      await repository.load();
      const graph = materializeProjectGraph({ draft: replayPlan(), topic: 'Return the specified value.', projectName: 'replay' });
      await new ProjectGraphPersistenceService(repository).persistGraph(graph);
      const tickets = new TicketRegistrationService(repository);
      await tickets.registerProjectTickets(graph.project.id);
      const controller = new ProjectController(repository);
      const workflow = new TicketWorkflow(repository);
      const lifecycle = new TicketLifecycleService(repository);
      const processor = new AttemptResultProcessor({ repository, controller, tickets,
        audit: { event: async () => {} } as unknown as AuditLogger, onTransition: async () => {} });
      const phase = graph.phases[0]!;
      const source = graph.steps.find(step => step.type === 'CODE')!;
      const verifier = graph.steps.find(step => step.type === 'UNIT_TEST')!;
      const parametrized = attribution === 'parameter-id';
      const testFile = parametrized ? 'tests/unit/test_paths.py' : 'tests/unit/value.test.ts';
      const selector = parametrized ? `${testFile}::test_path[pytest-1]` : `${testFile} > returns the specified value`;
      const other = parametrized ? `${testFile}::test_path[pytest-2]` : `${testFile} > returns the current time`;
      const discoveryCall = 'original-test-receipt';
      const bound = attribution === 'bound' || parametrized;
      const multiple = bound || attribution === 'unknown' || attribution === 'unobserved' || attribution === 'partial-group';
      const originalScope = multiple ? [selector, other] : [attribution === 'file' ? testFile : selector];
      const receipt = { ...failedTestOutcome(verifier, originalScope), args: [testFile],
        caseEvidenceRequested: true, failedCaseSelectors: attribution === 'file' ? undefined : originalScope, callId: discoveryCall };
      const oldReceipt = failedTestOutcome(verifier, ['tests/unit/other.test.ts > earlier failure']);
      const failed: AttemptResult = { ok: false, changedFiles: [], wikiEntryIds: [], testOutcomes: [oldReceipt, receipt],
        failure: { kind: 'execution', category: 'test', code: 'test_command_failed', message: 'Expected a different value.',
          retryable: true, switchProvider: false, details: { diagnosedTestCallId: discoveryCall } } };
      const story = await workflow.storyForStep(verifier.id);
      const assignedStory = await tickets.routeAndAssign(story.id);
      const discovering = await lifecycle.transition(assignedStory.ticket, 'in_progress');
      const readBugs = async () => objectsOf(await repository.list({ objectType: 'ticket' }), 'ticket')
        .filter(ticket => ticket.type === 'bug');
      const finding = { category, code: 'incorrect_value', summary: 'The assertion failed.', evidence: [selector],
        target: 'paired-source' as const, affectedArtifacts: source.outputs, dependencyPackages: [],
        ...(bound || attribution === 'partial-group' ? { testSelectors: [selector] } : attribution === 'unobserved'
          ? { testSelectors: [selector, 'tests/unit/other.test.ts > earlier failure'] } : {}),
      };
      const gateFindings = [finding];
      if (attribution === 'partial-group') {
        gateFindings.push({ ...finding, evidence: ['Additional related assertion'], testSelectors: undefined });
      }
      if (multiple) {
        gateFindings.push({ ...finding, code: 'incorrect_timestamp', evidence: [other], testSelectors: [other] });
      }
      await processor.process({ phase, work: { phase, step: verifier, ticket: discovering }, steps: graph.steps,
        result: { ...failed, gateFindings } });
      const found = await readBugs();
      const bug = found.find(ticket => ticket.failure.code.endsWith('incorrect_value'));
      expect(bug?.failure.code).toContain('incorrect_value');
      expect(bug?.verificationContract.testSelectors).toEqual(bound ? [selector] : [...originalScope].sort());
      if (parametrized) {
        const identity = bug!.failure.identity;
        expect(sameFailureIdentity(identity, { ...identity, testSelectors: [other] })).toBe(false);
      }
      if (multiple) {
        expect(found.find(ticket => ticket.failure.code === 'incorrect_timestamp')?.verificationContract.testSelectors).toEqual([other]);
      }
      const repair = await tickets.routeAndAssign(bug!.id);
      await lifecycle.transition(repair.ticket, 'in_progress');
      await workflow.setSolution(bug!.id, { status: 'proposed', approach: 'Correct the returned value.',
        rationale: 'The discovered case checks the accepted value.', changes: ['src/main.ts'], verification: [],
        updatedAt: new Date().toISOString() });
      const kpis = await Promise.all(source.kpiIds.map(id => repository.read(id)));
      const assessment = await new QualityAssessmentService(repository).assessStep({ step: source,
        metrics: kpis.flatMap(item => item.objectType === 'kpi' ? [{ metric: item.metric, value: 1 }] : []) });
      await workflow.awaitVerification(bug!.id, { stepId: source.id, qualityAssessmentId: assessment.id });
      const reporter = await tickets.routeAndAssign(bug!.id);
      expect(reporter.assignment.assigneeActorId).toBe(bug!.reporterActorId);
      const replay = { ...failed, failure: { ...failed.failure!, details: undefined },
        testOutcomes: [{ ...receipt, callId: 'replay-test-receipt',
          failedCaseSelectors: multiple ? [other] : [selector], ...(multiple ? { passedCaseSelectors: [selector] } : {}) }] };
      const replayWork = { phase, work: { phase, step: verifier, ticket: reporter.ticket }, steps: graph.steps };
      expect(await processor.process({ ...replayWork, result: {
        ...replay, testOutcomes: [{ ...replay.testOutcomes[0]!, failedCaseSelectors: undefined }],
      } })).toMatchObject({ action: 'stop', stop: { code: 'gate_unjudged' } });
      if (attribution === 'file' || attribution === 'unknown' || attribution === 'unobserved' || attribution === 'partial-group') {
        expect(await processor.process({ ...replayWork, result: replay })).toMatchObject({ action: 'stop', stop: { code: 'gate_unjudged' } });
        return;
      }
      expect(await processor.process({ ...replayWork, result: replay })).toEqual({ action: 'continue', integrate: false });
      if (bound) {
        expect(asTicket(await repository.read(bug!.id), 'bug')).toMatchObject({ state: 'deliver',
          blockedByTicketIds: [expect.any(String)], verificationContract: { testSelectors: [selector] } });
        return;
      }
      expect(await readBugs()).toHaveLength(1);
      expect(asTicket(await repository.read(bug!.id), 'bug')).toMatchObject({
        state: 'reopened', failure: bug!.failure, verificationContract: bug!.verificationContract,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps an owned development quality gap on the original Ticket', async () => {
    const { AttemptResultProcessor } = await import(
      '../src/application/project_management/attempt_result_processor.js');
    const routed: Array<Record<string, unknown>> = [];
    const binding = {
      kind: 'ticket',
      relativePath: 'worktrees/tickets/source',
      branch: 'xcompiler/ticket/source',
      revision: 'a'.repeat(40),
      changeSetId: 'changeset-id',
      workspaceId: 'workspace-id',
      reason: 'change-set',
      boundAt: new Date(0).toISOString(),
    } as const;
    const processor = new AttemptResultProcessor({
      repository: {
        // The propagation scope is language-dependent, so the call site reads the Project.
        read: async (id: string) => id === 'project-id'
          ? { objectType: 'project', id, language: 'typescript' }
          : undefined,
        list: async () => [],
        commit: async () => {},
      },
      controller: {
        routeQualityGap: async (input: Record<string, unknown>) => {
          routed.push(input);
          return {
            id: 'enhancement-id',
            type: 'enhancement',
            source: { correlationId: 'correlation-id' },
          };
        },
      },
      tickets: {
        ownerActorId: async () => 'actor-id',
        registerGateBatch: async () => [],
      },
      audit: { event: async () => {} },
      onTransition: async () => {},
    } as never);
    const step = {
      id: 'step-id',
      name: 'P1-S002',
      type: 'HIGH_LEVEL_DESIGN',
      projectId: 'project-id',
    } as Step;
    const work = {
      step,
      ticket: {
        id: 'story-id',
        name: 'P1-S002-STORY',
        type: 'story',
        source: { correlationId: 'correlation-id' },
      },
    };
    await processor.process({
      phase: { id: 'phase-id' } as never,
      work: work as never,
      steps: [step],
      result: {
        ok: false,
        changedFiles: ['tests/modules/domain.test.ts'],
        workspaceBinding: binding as never,
        wikiEntryIds: [],
        testOutcomes: [],
        gateFindings: [{
          category: 'test-incomplete',
          code: 'module_baseline_source_missing',
          summary: 'The module baseline omits the declared source.',
          evidence: ['tests/modules/domain.test.ts exercises 0/1 sources'],
          target: 'current-step',
          affectedArtifacts: ['tests/modules/domain.test.ts'],
          dependencyPackages: [],
        }],
      },
    });

    expect(routed).toEqual([]);
  });

  it('keeps findings with different machine codes as independent routed Tickets', async () => {
    const routed: Array<Record<string, unknown>> = [];
    const registered: string[][] = [];
    const processor = new AttemptResultProcessor({
      repository: {
        // The propagation scope is language-dependent, so the call site reads the Project.
        read: async (id: string) => id === 'project-id'
          ? { objectType: 'project', id, language: 'typescript' }
          : undefined,
        list: async () => [],
        commit: async () => {},
      },
      controller: {
        routeFailure: async (input: Record<string, unknown>) => {
          routed.push(input);
          return {
            id: `bug-${routed.length}`,
            type: 'bug',
            source: { correlationId: 'correlation-id' },
          };
        },
      },
      tickets: {
        ownerActorId: async () => 'actor-id',
        registerGateBatch: async (ids: string[]) => {
          registered.push(ids);
          return [];
        },
      },
      audit: { event: async () => {} },
      onTransition: async () => {},
    } as never);
    const step = {
      id: 'step-id', name: 'P1-S005', type: 'UNIT_TEST', projectId: 'project-id', phaseId: 'phase-id',
    } as Step;
    const finding = {
      category: 'product-defect' as const,
      summary: 'The generated contract is incomplete.',
      evidence: ['The public result omits one required field.'],
      target: 'current-step' as const,
      affectedArtifacts: ['src/result.ts'],
      dependencyPackages: [],
    };

    await processor.process({
      phase: { id: 'phase-id' } as never,
      work: {
        step,
        ticket: {
          id: 'story-id', name: 'P1-S004-STORY', type: 'story',
          source: { correlationId: 'correlation-id' },
        },
      } as never,
      steps: [step],
      result: {
        ok: false,
        changedFiles: [],
        wikiEntryIds: [],
        testOutcomes: [],
        gateFindings: [
          { ...finding, code: 'result_source_missing' },
          {
            ...finding,
            code: 'result_source_missing',
            summary: 'A second rendering of the same source problem.',
            evidence: ['The serialized result also omits source.'],
          },
          { ...finding, code: 'result_timestamp_missing' },
        ],
      },
    });

    expect(routed.map((input) => (input.failure as { code: string }).code)).toEqual([
      'result_source_missing',
      'result_timestamp_missing',
    ]);
    expect(routed[0]?.message).toContain('The serialized result also omits source.');
    expect(registered).toEqual([['bug-1', 'bug-2']]);
  });

  // The table every router reads: a target naming a verification level used to fall through to CODE.
  it.each([
    ['unit-test', 'UNIT_TEST'],
    ['integration-test', 'INTEGRATION_TEST'],
  ] as const)('routes a %s finding to the %s Step', async (target, type) => {
    const { AttemptResultProcessor } = await import(
      '../src/application/project_management/attempt_result_processor.js');
    const routed: Array<Record<string, unknown>> = [];
    const processor = new AttemptResultProcessor({
      repository: { read: async () => undefined, list: async () => [], commit: async () => {} },
      controller: {
        routeWorkCorrection: async (input: Record<string, unknown>) => {
          routed.push(input);
          return { id: 'request-id', type: 'change-request', source: { correlationId: 'correlation-id' } };
        },
      },
      tickets: { ownerActorId: async () => 'actor-id', registerGateBatch: async () => [] },
      audit: { event: async () => {} },
      onTransition: async () => {},
    } as never);
    const code = { id: 'code-id', name: 'P2-S004', type: 'CODE', projectId: 'project-id' } as Step;
    const owner = { id: 'owner-id', name: 'P2-S00X', type, projectId: 'project-id' } as Step;
    await processor.process({
      phase: { id: 'phase-id' } as never,
      work: { step: code, ticket: { id: 'bug-id', name: 'BUG-P2-004', type: 'bug', source: { correlationId: 'correlation-id' } } } as never,
      steps: [code, owner],
      result: { ok: false, changedFiles: [], wikiEntryIds: [], testOutcomes: [], gateFindings: [{
        category: 'test-incomplete', code: 'p1_supplement_assertion_stale', summary: 'A P1 supplement still expects sixteen columns.',
        evidence: ['assert 19 == 16'], target, affectedArtifacts: [], dependencyPackages: [],
      }] },
    });
    expect(routed).toHaveLength(1);
    expect(routed[0]).toMatchObject({ targetStepId: owner.id });
  });

  it('routes an upstream manifest gap found during Bug repair and links it back to that Bug', async () => {
    const { AttemptResultProcessor } = await import(
      '../src/application/project_management/attempt_result_processor.js');
    const routed: Array<Record<string, unknown>> = [];
    const registered: string[][] = [];
    const processor = new AttemptResultProcessor({
      repository: { read: async () => undefined, list: async () => [], commit: async () => {} },
      controller: {
        routeWorkCorrection: async (input: Record<string, unknown>) => {
          routed.push(input);
          return {
            id: 'request-id',
            type: 'change-request',
            source: { correlationId: 'correlation-id' },
          };
        },
      },
      tickets: {
        ownerActorId: async () => 'actor-id',
        registerGateBatch: async (ids: string[]) => {
          registered.push(ids);
          return [];
        },
      },
      audit: { event: async () => {} },
      onTransition: async () => {},
    } as never);
    const requirement = {
      id: 'requirement-id', name: 'P1-S001', type: 'REQUIREMENT_ANALYSIS', projectId: 'project-id',
    } as Step;
    const design = {
      id: 'design-id', name: 'P1-S002', type: 'HIGH_LEVEL_DESIGN', projectId: 'project-id',
    } as Step;

    await processor.process({
      phase: { id: 'phase-id' } as never,
      work: {
        step: requirement,
        ticket: {
          id: 'bug-id', name: 'BUG-P1-001', type: 'bug',
          source: { correlationId: 'correlation-id' },
        },
      } as never,
      steps: [requirement, design],
      result: {
        ok: false,
        changedFiles: [],
        wikiEntryIds: [],
        testOutcomes: [],
        gateFindings: [{
          category: 'deliverable-defect',
          code: 'language_test_entrypoint_contract_invalid',
          summary: 'package.json does not expose the required test entrypoint.',
          evidence: ['Expected scripts.test="vitest run".'],
          target: 'high-level-design',
          affectedArtifacts: ['package.json'],
          dependencyPackages: [],
        }],
      },
    });

    expect(routed).toHaveLength(1);
    expect(routed[0]).toMatchObject({
      reportingStepId: requirement.id,
      targetStepId: design.id,
      requestingTicketId: 'bug-id',
      finding: { code: 'language_test_entrypoint_contract_invalid', affectedArtifacts: ['package.json'] },
    });
    expect(registered).toEqual([['request-id']]);
  });

  it('keeps a current-Step quality finding on its existing Change Request', async () => {
    const routed: Array<Record<string, unknown>> = [];
    const registered: string[][] = [];
    const processor = new AttemptResultProcessor({
      repository: { read: async () => undefined, list: async () => [], commit: async () => {} },
      controller: {
        routeQualityGap: async (input: Record<string, unknown>) => {
          routed.push(input);
          return {
            id: 'duplicate-enhancement-id', type: 'enhancement',
            source: { correlationId: 'correlation-id' },
          };
        },
      },
      tickets: {
        ownerActorId: async () => 'actor-id',
        registerGateBatch: async (ids: string[]) => {
          registered.push(ids);
          return [];
        },
      },
      audit: { event: async () => {} },
      onTransition: async () => {},
    } as never);
    const step = {
      id: 'design-id', name: 'P1-S002', type: 'HIGH_LEVEL_DESIGN',
      projectId: 'project-id', phaseId: 'phase-id',
    } as Step;

    const disposition = await processor.process({
      phase: { id: 'phase-id' } as never,
      work: {
        step,
        ticket: {
          id: 'cr-id', name: 'CR-P1-001', type: 'change-request',
          source: { correlationId: 'correlation-id' },
          originFailures: [],
        },
      } as never,
      steps: [step],
      result: {
        ok: false,
        changedFiles: [], workspaceBinding: undefined,
        wikiEntryIds: [], testOutcomes: [],
        gateFindings: [{
          category: 'deliverable-defect',
          code: 'language_test_entrypoint_contract_invalid',
          summary: 'The manifest correction is still incomplete.',
          evidence: ['Expected scripts.test="vitest run".'],
          target: 'current-step',
          affectedArtifacts: ['package.json'],
          dependencyPackages: [],
        }],
      } as never,
    });

    expect(disposition).toEqual({ action: 'continue' });
    expect(routed).toEqual([]);
    expect(registered).toEqual([]);
  });
});

function replayPlan(): Plan {
  const phases = ['REQUIREMENT_ANALYSIS', 'HIGH_LEVEL_DESIGN', 'DETAILED_DESIGN', 'CODE', 'UNIT_TEST',
    'INTEGRATION_TEST', 'MODULE_TEST', 'FUNCTIONAL_TEST'] as const;
  return { version: PLAN_VERSION, language: 'typescript', intent: 'greenfield', phaseId: 'P1', projectType: 'application',
    requirementDigest: 'Return the specified value.',
    complexityAssessment: { level: 'simple', rationale: 'Single value.', splitRecommended: false, userForcedPhaseSplit: false },
    implementationPhases: [{ id: 'P1', title: 'Value', objective: 'Return a value.', status: 'current',
      scope: ['Value'], deliverables: ['src/main.ts'], dependsOn: [] }],
    globalPrompt: '', baselineSummary: '', dependencies: [], userAddenda: '', createdAt: new Date(0).toISOString(),
    steps: phases.map((phase, index) => ({ id: `S00${index + 1}`, iterationId: 'P1', phase, title: phase,
      description: phase, systemPrompt: 'Keep the value contract.', tools: ['read_file'], inputs: [],
      outputs: phase === 'CODE' ? ['src/main.ts', 'tests/unit/value.test.ts'] : [`docs/${index + 1}.md`],
      dependsOn: index ? [`S00${index}`] : [], acceptance: 'The contract passes.', maxAttempts: 2 })),
  };
}

describe('isAgentExecutionStall', () => {
  it('distinguishes agent loops from generated-project test failures', () => {
    expect(isAgentExecutionStall({
      ok: false,
      changedFiles: [],
      wikiEntryIds: [],
      testOutcomes: [],
      failure: {
        kind: 'execution',
        category: 'internal',
        code: 'agent_execution_stalled',
        message: 'read-only loop',
        retryable: true,
        switchProvider: true,
      },
    })).toBe(true);
    expect(isAgentExecutionStall({
      ok: false,
      changedFiles: [],
      wikiEntryIds: [],
      testOutcomes: [],
      failure: {
        kind: 'execution',
        category: 'test',
        code: 'test_command_failed',
        message: '1 failed',
        retryable: true,
        switchProvider: false,
      },
    })).toBe(false);
  });
});

// A stall is a degenerate model turn, not a project defect — hence no Bug — and it is transient: a
// live Step returned an empty round, recovered on the next one with 12KB of real work, then stalled
// again and took the whole run down, with all three of its declared outputs already on disk.
describe('agent execution stall disposition', () => {
  const stall = {
    ok: false,
    reason: 'model returned actions=[] and done=false for 2 consecutive rounds',
    failure: { category: 'internal', code: 'agent_execution_stalled' },
  } as unknown as AttemptResult;

  it('fails the attempt without ending the run', async () => {
    const { AttemptResultProcessor } = await import(
      '../src/application/project_management/attempt_result_processor.js');
    const retained: string[] = [];
    const processor = new AttemptResultProcessor({
      repository: {
        // The propagation scope is language-dependent, so the call site reads the Project.
        read: async (id: string) => id === 'project-id'
          ? { objectType: 'project', id, language: 'typescript' }
          : undefined,
        list: async () => [],
        commit: async () => {},
      },
      controller: {
        retainAgentExecutionFailure: async (_work: unknown, reason: string) => {
          retained.push(reason);
        },
      },
      tickets: {},
      audit: { event: async () => {} },
    } as never);

    const work = {
      phase: { id: 'p' }, step: { id: 's', name: 'P1-S001', projectId: 'proj' },
      ticket: { id: 't', name: 'P1-S001-STORY', type: 'story' },
    };
    const outcome = await (processor as unknown as {
      process(input: unknown): Promise<{ action: string }>;
    }).process({ phase: work.phase, work, steps: [], result: stall });

    // The Ticket stays active and unrouted — a stall is not a defect to open a Bug for.
    expect(retained).toHaveLength(1);
    // But the run keeps going: retrying is bounded by the attempt budget and the progress guard,
    // while exiting turned a model hiccup into an operator action.
    expect(outcome.action).toBe('continue');
  });
});
