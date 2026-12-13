import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PLAN_VERSION, type Plan } from '../src/domain/planning/execution_plan.js';
import type { ObjectId } from '../src/domain/identity/object_id.js';
import { asObject, asTicket, objectsOf, type TicketOf } from './support/domain_objects.js';
import { ChangelistSchema } from '../src/domain/evidence/evidence.js';
import { ProjectOrchestrator, type ProjectOrchestratorOptions } from '../src/application/project_management/orchestrator.js';
import type { AttemptInput, AttemptResult } from '../src/application/execution/attempt_runner.js';
import { materializeProjectGraph } from '../src/application/planning/project_graph_persistence_service.js';
import { QualityAssessmentService } from '../src/application/execution/quality_assessment_service.js';
import { generateProjectDevelopmentReport } from '../src/application/reporting/project_report.js';
import { ProjectGraphPersistenceService } from '../src/application/planning/project_graph_persistence_service.js';
import type { Step } from '../src/domain/steps/step.js';
import { DomainObjectRepository } from '../src/infrastructure/repository/domain_object_repository.js';
import { FileProjectProjectionWriter } from '../src/infrastructure/projections/file_project_projection.js';
import { PluginHost } from '../src/plugins/host.js';
import { Workspace } from '../src/workspace/workspace.js';
import { reviseActor } from '../src/domain/project_management/index.js';
import { failureIdentityKey, TicketSchema, VALIDATION_CONTRACT_DEFECT_CODE, bindTicketWorkspace, type BugTicket, type ChangeRequestTicket } from '../src/domain/tickets/ticket.js';
import { failedTestOutcome, passedTestOutcome } from './helpers/ticket_fixtures.js';
import { AuditPersistenceError } from '../src/audit/errors.js';
import { classifyFailure } from '../src/application/execution/failure_classification.js';
import { reviseObjectEnvelope } from '../src/domain/objects/object_envelope.js';
import { setLocale } from '../src/i18n/index.js';
import { TicketWorkflow } from '../src/application/project_management/ticket_workflow.js';
import { TicketBlockerService } from '../src/application/project_management/ticket_blocker_service.js';
import { TicketTraceService } from '../src/application/project_management/ticket_trace_service.js';
import { TicketRegistrationService } from '../src/application/project_management/ticket_registration_service.js';
import { ProjectStateService } from '../src/application/project_management/project_state_service.js';
import { DomainAuditTrail } from '../src/application/observability/domain_audit_trail.js';
import { stepContextFingerprint, xcompilerBuildId } from '../src/application/identity/build_identity.js';

const build = vi.hoisted(() => ({ id: undefined as string | undefined }));
vi.mock('../src/application/identity/build_identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/application/identity/build_identity.js')>();
  return { ...actual, xcompilerBuildId: () => build.id ?? actual.xcompilerBuildId() };
});

describe('ProjectOrchestrator', () => {
  it('runs the upstream Enhancement before retrying a functional gate that still needs its repair', async () => {
    const { workspace, repository, plan, graph } = await fixture();
    const attempts: string[] = [];
    const engine = new ProjectOrchestrator(options(workspace, repository, {
      initialize: async () => undefined,
      run: async (input) => {
        const current = `${input.domainStep.type}:${input.mode}`;
        attempts.push(current);
        if (current === 'FUNCTIONAL_TEST:normal' && !attempts.includes('REQUIREMENT_ANALYSIS:enhancement')) {
          return {
            ok: false, reason: 'The paired baseline is incomplete.',
            gateFindings: [{ category: 'test-incomplete', code: 'baseline_asset_invalid',
              target: 'paired-source', summary: 'The baseline lacks a test case.', evidence: ['The baseline file has no test declaration.'],
              affectedArtifacts: [], dependencyPackages: [] }],
            changedFiles: [], wikiEntryIds: [], testOutcomes: [],
          };
        }
        return passingAttempt(repository, input.domainStep);
      },
    }), plan);
    const result = await engine.run(graph.phases[0]!.id);
    const firstFailure = attempts.indexOf('FUNCTIONAL_TEST:normal');
    expect(firstFailure).toBeGreaterThanOrEqual(0);
    expect(attempts[firstFailure + 1]).toBe('REQUIREMENT_ANALYSIS:enhancement');
    expect(result.projectDelivered, JSON.stringify(result)).toBe(true);
  });

  it('parks a storage interruption without a Bug, merge or provider retry', async () => {
    const setup = await fixture();
    const projectionWriter = new FileProjectProjectionWriter(setup.workspace);
    const storageError = new AuditPersistenceError({
      operation: 'append-jsonl', target: setup.workspace.abs('audit/audit.jsonl'),
      eventKind: 'llm.error', messageId: 'llm.provider_validation_failed',
    }, { cause: new Error('fixture write failure') });
    let attempts = 0;
    let merges = 0;
    let auditAvailable = true;
    const runner = {
      initialize: async () => undefined,
      run: async (): Promise<AttemptResult> => {
        attempts++;
        auditAvailable = false;
        const failure = classifyFailure(storageError);
        return {
          ok: false, failure, failureKind: failure.kind,
          reason: failure.message, failureLog: failure.message,
          changedFiles: [], wikiEntryIds: [], testOutcomes: [], gateFindings: [],
        };
      },
    };
    const engine = new ProjectOrchestrator({
      ...options(setup.workspace, setup.repository, runner),
      projectionWriter,
      audit: { event: async () => {
        if (!auditAvailable) throw new Error('failed sink must not replace the interruption');
      } } as unknown as ProjectOrchestratorOptions['audit'],
      integrateTicket: async () => { merges++; throw new Error('unexpected merge'); },
    }, setup.plan);

    const result = await engine.run(setup.graph.phases[0]!.id);
    expect(result.failureReason).toContain('Required evidence storage failed');
    expect(result.stop?.code).toBe('evidence_storage_failed');
    expect(attempts).toBe(1);
    expect(merges).toBe(0);
    const firstStep = await setup.repository.read(setup.graph.steps[0]!.id);
    const tickets = await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id });
    const story = tickets.find((ticket) => ticket.objectType === 'ticket' && ticket.stepId === firstStep.id);
    expect(firstStep).toMatchObject({ state: 'pending', pendingReason: 'interrupted', attempts: 0 });
    expect(story).toMatchObject({ state: 'pending', pendingReason: 'interrupted', attempts: 0 });
    expect(tickets.some((ticket) => ticket.objectType === 'ticket' && ticket.type === 'bug')).toBe(false);
    const projection = await projectionWriter.read(setup.graph.project.id);
    expect(projection?.activeTickets.find((ticket) => ticket.id === story?.id)?.state).toBe('pending');
  });

  it('returns cancelled attempt capacity to PM without opening a project defect', async () => {
    const setup = await fixture();
    const cancelled = new Error('CLI task cancelled by SIGINT');
    cancelled.name = 'AbortError';
    const runner = {
      initialize: async () => undefined,
      run: async (): Promise<AttemptResult> => { throw cancelled; },
    };
    const engine = new ProjectOrchestrator(options(setup.workspace, setup.repository, runner), setup.plan);

    await expect(engine.run(setup.graph.phases[0]!.id)).rejects.toBe(cancelled);

    const firstStep = await setup.repository.read(setup.graph.steps[0]!.id);
    const tickets = await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id });
    const story = tickets.find((ticket) => ticket.objectType === 'ticket' && ticket.stepId === firstStep.id);
    expect(firstStep.objectType === 'step' && firstStep.state).toBe('pending');
    expect(firstStep.objectType === 'step' && firstStep.attempts).toBe(0);
    expect(story?.objectType === 'ticket' && story.state).toBe('pending');
    expect(story?.objectType === 'ticket' && story.attempts).toBe(0);
    expect(tickets.some((ticket) => ticket.objectType === 'ticket' && ticket.type === 'bug')).toBe(false);
  });

  it('keeps infrastructure failures on the same Ticket without opening a Bug', async () => {
    const setup = await fixture();
    const projectionWriter = new FileProjectProjectionWriter(setup.workspace);
    let first = true;
    const runner = {
      initialize: async () => undefined,
      run: async (input: AttemptInput): Promise<AttemptResult> => {
        if (first) {
          first = false;
          return {
            ok: false,
            failureKind: 'infrastructure',
            reason: 'all LLM providers failed for role Planner: status=429',
            failureLog: 'OpenAI-compatible provider request failed status=429',
            changedFiles: [],
            wikiEntryIds: [],
            testOutcomes: [],
          };
        }
        return passingAttempt(setup.repository, input.domainStep);
      },
    };
    const engine = new ProjectOrchestrator({
      ...options(setup.workspace, setup.repository, runner),
      projectionWriter,
    }, setup.plan);
    const failed = await engine.run(setup.graph.phases[0]!.id);

    expect(failed.failureReason).toContain('is pending for retry');
    expect(failed.stop?.code).toBe('infrastructure_failure');
    const firstStep = await setup.repository.read(setup.graph.steps[0]!.id);
    const tickets = await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id });
    const story = tickets.find((ticket) => ticket.objectType === 'ticket' && ticket.stepId === firstStep.id);
    expect(firstStep.objectType === 'step' && firstStep.state).toBe('pending');
    expect(firstStep.objectType === 'step' && firstStep.attempts).toBe(0);
    expect(story?.objectType === 'ticket' && story.state).toBe('pending');
    expect(story?.objectType === 'ticket' && story.attempts).toBe(0);
    expect(tickets.some((ticket) => ticket.objectType === 'ticket' && ticket.type === 'bug')).toBe(false);
    const projection = await projectionWriter.read(setup.graph.project.id);
    expect(projection?.activeTickets.find((ticket) => ticket.id === story?.id)?.state).toBe('pending');

    const resumed = await engine.run(setup.graph.phases[0]!.id);
    expect(resumed.failedStepId, JSON.stringify(resumed)).toBeUndefined();
  });

  it('hands each attempt the model pool of the actor that was assigned the work', async () => {
    const setup = await fixture();
    const developer = setup.graph.actors.find((actor) => actor.roleId.endsWith('-developer'))!;
    await setup.repository.update(reviseActor(developer, {
      modelPool: 'bound_pool',
    }));
    const seen = new Map<string, string | undefined>();
    const runner = {
      initialize: async () => undefined,
      run: async (input: AttemptInput): Promise<AttemptResult> => {
        seen.set(input.domainStep.name, input.assignee?.actor.modelPool);
        return passingAttempt(setup.repository, input.domainStep);
      },
    };
    const engine = new ProjectOrchestrator(options(setup.workspace, setup.repository, runner), setup.plan);
    await engine.run(setup.graph.phases[0]!.id);

    const steps = await Promise.all(setup.graph.steps.map((step) => setup.repository.read(step.id)));
    const developerSteps = steps.filter((step) => step.objectType === 'step' && step.type === 'CODE');
    expect(developerSteps.length).toBeGreaterThan(0);
    for (const step of developerSteps) {
      expect(seen.get(step.name), step.name).toBe('bound_pool');
    }
    // Every other actor keeps its role's default pool, so nothing overrides it for their attempts.
    for (const step of steps) {
      if (step.objectType !== 'step' || step.type === 'CODE') continue;
      expect(seen.get(step.name), step.name).toBeUndefined();
    }
  });

  it('rolls back to HIGH_LEVEL_DESIGN when a Step reports a package it does not own', async () => {
    // A Step needing a dependency has not produced a defect. Opening a Bug would ask the wrong role
    // to repair the wrong artifact; the need belongs to the design that owns the whole set.
    const setup = await fixture();
    const design = setup.graph.steps.find((step) => step.type === 'HIGH_LEVEL_DESIGN')!;
    const coding = setup.graph.steps.find((step) => step.type === 'CODE')!;
    let asked = false;
    const runner = {
      initialize: async () => undefined,
      run: async (input: AttemptInput): Promise<AttemptResult> => {
        if (input.domainStep.id === coding.id && !asked) {
          asked = true;
          return {
            ok: false,
            reason: 'needs packages',
            failureLog: 'add_dependency is owned by HIGH_LEVEL_DESIGN',
            dependencyRequest: { packages: ['zod'], reason: 'schema validation' },
            changedFiles: [],
            wikiEntryIds: [],
            testOutcomes: [],
          };
        }
        return passingAttempt(setup.repository, input.domainStep);
      },
    };
    const engine = new ProjectOrchestrator(options(setup.workspace, setup.repository, runner), setup.plan);
    await engine.run(setup.graph.phases[0]!.id);

    expect(asked).toBe(true);
    const tickets = await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id });
    const dependency = tickets.find((ticket) =>
      ticket.objectType === 'ticket' && ticket.type === 'change-request' && ticket.name.startsWith('DEP-'));
    expect(dependency, tickets.map((t) => t.objectType === 'ticket' ? t.name : '').join(',')).toBeDefined();
    // It targets the design, not the Step that asked, and no Bug was opened for it.
    expect(dependency?.objectType === 'ticket' && dependency.type === 'change-request'
      && dependency.targetStepId).toBe(design.id);
    expect(tickets.some((t) => t.objectType === 'ticket' && t.type === 'bug')).toBe(false);
  });

  it('delivers an entire V-model from dependency-ready Tickets', async () => {
    const setup = await fixture();
    const calls: string[] = [];
    const runner = passingRunner(setup.repository, calls);
    const engine = new ProjectOrchestrator(options(setup.workspace, setup.repository, runner), setup.plan);
    const result = await engine.run(setup.graph.phases[0]!.id);

    expect(result.failedStepId, JSON.stringify({ result, calls })).toBeUndefined();
    expect(result.projectDelivered).toBe(true);
    expect(calls).toEqual(setup.graph.steps.map((step) => `${step.name}:normal`));
    const project = await setup.repository.read(setup.graph.project.id);
    expect(project.objectType === 'project' && project.state).toBe('closed');
  });

  describe('a delivery finding that comes back after its repair', () => {
    // A live Phase gate found the same product defect after the Bug for it had been repaired through
    // a Change Request. The Bug was reopened, but it still counted as that closed Change Request's
    // work, so nothing scheduled it; the gate reran every five seconds and parked a duplicate each lap.
    const finding = {
      category: 'product-defect' as const,
      code: 'scenario_expectation_failed:primary-flow',
      summary: 'The exported sheet does not have the required columns.',
      evidence: ['header has 17 columns, 16 required'],
      target: 'code' as const,
      affectedArtifacts: [],
      dependencyPackages: [],
    };

    it('repairs it again at its Step until the gate passes', async () => {
      const setup = await fixture();
      const calls: string[] = [];
      let gateRuns = 0;
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, calls)),
        finalGate: scriptedGate(async () => {
          gateRuns += 1;
          if (gateRuns > 6) throw new Error('the delivery gate is being rerun without a repair');
          return gateRuns <= 2
            ? { ok: false, reason: 'scenario failed', evidence: ['scenario failed'], findings: [finding] }
            : { ok: true, evidence: ['scenario passes'] };
        }),
      }, setup.plan);

      const result = await engine.run(setup.graph.phases[0]!.id);
      expect(result.failedStepId, JSON.stringify({ result, calls })).toBeUndefined();
      expect(gateRuns).toBe(4);
      const code = setup.graph.steps.find((step) => step.type === 'CODE')!;
      expect(calls.filter((call) => call === `${code.name}:debug`).length).toBeGreaterThanOrEqual(2);
    });

    // The live run reopened BUG-P1-003 six times: CODE followed the frozen requirement each time,
    // changed nothing, and the gate failed the same way again, raising the attempt limit each lap.
    it('stops when a repair that changed nothing meets the same finding again', async () => {
      const setup = await fixture();
      const calls: string[] = [];
      const code = setup.graph.steps.find((step) => step.type === 'CODE')!;
      const events: Array<Record<string, unknown>> = [];
      let gateRuns = 0;
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, {
          initialize: async () => undefined,
          run: async (input: AttemptInput): Promise<AttemptResult> => {
            calls.push(`${input.domainStep.name}:${input.mode}`);
            const attempt = await passingAttempt(setup.repository, input.domainStep);
            // The repair concludes the code already meets its contract and changes no file.
            return input.mode !== 'normal' ? { ...attempt, changedFiles: [] } : attempt;
          },
        }),
        audit: { event: async (_kind: string, _message: string, data: Record<string, unknown>) => { events.push(data); } } as never,
        finalGate: scriptedGate(async () => {
          gateRuns += 1;
          if (gateRuns > 3) throw new Error('the delivery gate is being rerun after an unchanged repair');
          return { ok: false, reason: 'scenario failed', evidence: ['scenario failed'], findings: [finding] };
        }),
      }, setup.plan);

      const result = await engine.run(setup.graph.phases[0]!.id);
      expect(gateRuns).toBe(2);
      expect(calls.filter((call) => call === `${code.name}:debug`)).toHaveLength(1);
      expect(result.failedStepId).toBeDefined();
      expect(result.failureReason).toContain(finding.code);
      expect(result.failureReason).toContain(code.name);
      expect(result.stop).toMatchObject({ code: 'unchanged_repair_recurred', failureCode: finding.code, targetStepName: code.name });
      expect(events).toContainEqual(expect.objectContaining({
        messageId: 'domain.repair_recurred_unchanged', failureCode: finding.code, targetStepName: code.name,
      }));
      // Refused before anything was written: the Bug still waits on the verdict it already has.
      const bugs = (await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }))
        .filter((ticket) => ticket.objectType === 'ticket' && ticket.type === 'bug');
      expect(bugs.map((bug) => bug.objectType === 'ticket' && bug.state)).toEqual(['deliver']);
    });

    // A live Bug stopped here because of a compiler defect. The defect was fixed, and the same record
    // stopped the fixed build too: the stop's own advice, correct it and run again, could not work.
    it.each([
      ['another build', () => { build.id = 'rebuilt'; }, async () => {}],
      ['no recorded build', () => {}, async (repository: DomainObjectRepository, projectId: ObjectId) => {
        for (const changelist of objectsOf(await repository.list({ objectType: 'changelist', projectId }), 'changelist')) {
          const { toolchainBuildId: _build, ...unattributed } = changelist;
          await repository.update(ChangelistSchema.parse({ ...unattributed, ...reviseObjectEnvelope(changelist) }));
        }
      }],
    ] as const)('does not hold an unchanged repair by %s against this build', async (_name, rebuild, age) => {
      const setup = await fixture();
      const code = setup.graph.steps.find((step) => step.type === 'CODE')!;
      const calls: string[] = [];
      const run = (changed: string[], gates: boolean[]) => new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, {
          initialize: async () => undefined,
          run: async (input: AttemptInput): Promise<AttemptResult> => {
            calls.push(`${input.domainStep.name}:${input.mode}`);
            const attempt = await passingAttempt(setup.repository, input.domainStep);
            return input.mode !== 'normal' ? { ...attempt, changedFiles: changed } : attempt;
          },
        }),
        finalGate: scriptedGate(async () => gates.shift()
          ? { ok: true, evidence: ['scenario passed'], findings: [] }
          : { ok: false, reason: 'scenario failed', evidence: ['scenario failed'], findings: [finding] }),
      }, setup.plan).run(setup.graph.phases[0]!.id);

      try {
        expect((await run([], [false, false])).stop).toMatchObject({ code: 'unchanged_repair_recurred' });
        rebuild();
        await age(setup.repository, setup.graph.project.id);
        const resumed = await run(['src/main.py'], [false, true, true]);
        expect(resumed.stop).toBeUndefined();
        expect(calls.filter((call) => call === `${code.name}:debug`)).toHaveLength(2);
      } finally {
        build.id = undefined;
      }
    });

    // A live repair chain for a delivery-gate Bug was contradicted and interrupted, so its solution was
    // never marked verified; the next gate passed and closing the Bug threw, ending the run on success.
    // Codex RR-02: what a Phase delivered was never recorded, so a later Phase judged changes to its
    // tests against whatever a later Ticket had made of them.
    it('records the revision a delivered Phase left on the Phase', async () => {
      const setup = await fixture();
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, [])),
        canonicalRevisionState: async () => ({ head: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', pending: [] }),
        finalGate: async () => ({ ok: true, evidence: ['scenario passes'] }),
      }, setup.plan);
      const result = await engine.run(setup.graph.phases[0]!.id);
      expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
      const phase = await setup.repository.read(setup.graph.phases[0]!.id);
      expect(phase.objectType === 'phase' && phase.deliveredRevision).toBe('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678');
    });

    // Projects tag each version they release; a delivered Phase is one.
    it.each([
      ['tags the delivery as a release of the Phase', false],
      ['still delivers, and records why, when the tag cannot be made', true],
    ] as const)('%s', async (_name, fails) => {
      const setup = await fixture();
      const head = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
      const tagged: unknown[] = [];
      const events: Array<Record<string, unknown>> = [];
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, [])),
        canonicalRevisionState: async () => ({ head, pending: [] }),
        tagDeliveredPhase: async (release) => {
          tagged.push(release);
          if (fails) throw new Error('tag already exists');
          return { name: 'v1.0.0', created: true };
        },
        audit: { event: async (_kind: string, _message: string, data: Record<string, unknown>) => { events.push(data); } } as never,
        finalGate: async () => ({ ok: true, evidence: ['scenario passes'] }),
      }, setup.plan);
      const result = await engine.run(setup.graph.phases[0]!.id);
      expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
      expect(tagged).toEqual([{ projectName: setup.graph.project.name, phaseName: setup.graph.phases[0]!.name, phaseNumber: 1, revision: head }]);
      expect(events).toContainEqual(expect.objectContaining(fails
        ? { messageId: 'domain.phase_release_tag_failed', revision: head, error: 'tag already exists' }
        : { messageId: 'domain.phase_release_tagged', tag: 'v1.0.0', revision: head, created: true }));
    });

    // a validation project: each Phase's development report was written after its release was tagged, so no release
    // held its own report. Delivery writes it first; the revision recorded and tagged is the one holding it.
    it('writes the development report into the revision it records on the Phase and tags', async () => {
      const setup = await fixture();
      const revisions = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
      let head = 0;
      let pending = false;
      const order: string[] = [];
      const tagged: string[] = [];
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, [])),
        canonicalRevisionState: async () => ({ head: revisions[head]!, pending: pending ? ['docs/project-development-report.md'] : [] }),
        writeDeliveryReport: async ({ finalDelivery }) => {
          order.push(`report:${finalDelivery}`);
          pending = true;
          return 'docs/project-development-report.md';
        },
        commitCanonicalArtifact: async (_stepId, summary) => {
          order.push(`commit:${summary}`);
          pending = false;
          head += 1;
          return revisions[head]!;
        },
        tagDeliveredPhase: async (release) => {
          tagged.push(release.revision);
          return { name: 'v1.0.0', created: true };
        },
        finalGate: async () => ({ ok: true, evidence: ['scenario passes'] }),
      }, setup.plan);
      const result = await engine.run(setup.graph.phases[0]!.id);

      expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
      expect(order).toEqual(['report:true', 'commit:publish delivery documents', 'commit:publish delivery file manifest']);
      const phase = await setup.repository.read(setup.graph.phases[0]!.id);
      expect(phase.objectType === 'phase' && phase.deliveredRevision).toBe(revisions[2]);
      expect(tagged).toEqual([revisions[2]]);
    });

    // a validation project P1: the report a non-final delivery writes links itself to the Phase, inside delivery.
    // completePhase then transitioned the copy it had read before, and the registry refused it.
    it('delivers the Phase its own report was linked to while delivery was assembled', async () => {
      const setup = await fixture();
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, [])),
        writeDeliveryReport: () => generateProjectDevelopmentReport({
          workspace: setup.workspace, plan: setup.plan, finalDelivery: false, delivering: true, repository: setup.repository,
        }),
        finalGate: async () => ({ ok: true, evidence: ['scenario passes'] }),
      }, setup.plan);
      const result = await engine.run(setup.graph.phases[0]!.id);

      expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
      const phase = await setup.repository.read(setup.graph.phases[0]!.id);
      expect(phase.objectType === 'phase' && phase.state).toBe('closed');
      expect(phase.objectType === 'phase' && phase.reportIds).toHaveLength(1);
    });

    // Codex XC-02: `delivered`, `closed` and the release tag are separate steps. A run that died between
    // them left a Phase no later run would finish, because delivery only began from `in_progress`.
    it.each([
      ['after the Phase was saved as delivered', 'delivered'],
      ['after the Phase was closed and before its release was tagged', 'closed'],
    ] as const)('finishes a delivery interrupted %s without delivering again', async (_case, reached) => {
      const setup = await fixture();
      const head = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
      const interrupted = new Error('process died');
      let gates = 0;
      const base = () => ({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, [])),
        canonicalRevisionState: async () => ({ head, pending: [] }),
        finalGate: async () => { gates += 1; return { ok: true, evidence: ['scenario passes'] }; },
      });
      // The first run dies at the chosen point: on the write that closes the Phase, or while tagging.
      const commit = setup.repository.commit.bind(setup.repository);
      if (reached === 'delivered') {
        setup.repository.commit = async (objects) => {
          if (objects.some((object) => object.objectType === 'phase' && object.state === 'closed')) throw interrupted;
          return commit(objects);
        };
      }
      const dying = new ProjectOrchestrator({ ...base(), tagDeliveredPhase: async () => { throw interrupted; } }, setup.plan);
      await dying.run(setup.graph.phases[0]!.id).catch(() => undefined);
      setup.repository.commit = commit;
      const stored = await setup.repository.read(setup.graph.phases[0]!.id);
      expect(stored.objectType === 'phase' && stored.state).toBe(reached);

      const tagged: string[] = [];
      const gatesBefore = gates;
      const resumed = new ProjectOrchestrator({
        ...base(),
        tagDeliveredPhase: async (release) => { tagged.push(release.revision); return { name: 'v1.0.0', created: true }; },
      }, setup.plan);
      const result = await resumed.run(setup.graph.phases[0]!.id);

      expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
      expect(result.projectDelivered).toBe(true);
      const phase = await setup.repository.read(setup.graph.phases[0]!.id);
      expect(phase.objectType === 'phase' && phase.state).toBe('closed');
      const project = await setup.repository.read(setup.graph.project.id);
      expect(project.objectType === 'project' && project.state).toBe('closed');
      expect(tagged).toEqual([head]);
      // Finished, not repeated: the gate that already passed is not run again.
      expect(gates).toBe(gatesBefore);
    });

    it('closes it on the passing gate even when nothing upstream marked its solution verified', async () => {
      const setup = await fixture();
      let gateRuns = 0;
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, [])),
        finalGate: scriptedGate(async () => {
          gateRuns += 1;
          if (gateRuns > 3) throw new Error('the delivery gate is being rerun');
          if (gateRuns === 1) return { ok: false, reason: 'scenario failed', evidence: ['scenario failed'], findings: [finding] };
          // The state the live chain left: repaired, proven at its Step, awaiting this gate, unverified.
          const bugs = objectsOf(await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }), 'ticket')
            .filter((ticket): ticket is TicketOf<'bug'> => ticket.type === 'bug');
          for (const bug of bugs) {
            if (bug.state === 'closed') continue;
            expect(bug.state).toBe('deliver');
            await setup.repository.commit([TicketSchema.parse({ ...bug, ...reviseObjectEnvelope(bug), solution: { ...bug.solution!, status: 'proposed' } })]);
          }
          return { ok: true, evidence: ['scenario passes'] };
        }),
      }, setup.plan);

      const result = await engine.run(setup.graph.phases[0]!.id);
      expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
      expect(gateRuns).toBe(3);
      const bugs = objectsOf(await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }), 'ticket')
        .filter((ticket): ticket is TicketOf<'bug'> => ticket.type === 'bug');
      expect(bugs.map((bug) => [bug.state, bug.solution?.status])).toEqual([['closed', 'verified']]);
      expect(bugs[0]!.verificationRecords[0]?.phaseGateAssessmentId).toBeDefined();
    });

    it('hands an S8 repair to its original Phase gate after the candidate is integrated', async () => {
      const setup = await fixture();
      const phase = setup.graph.phases[0]!;
      const functional = setup.graph.steps.find((step) => step.type === 'FUNCTIONAL_TEST')!;
      const s8Finding = {
        ...finding,
        category: 'test-defect' as const,
        code: 'functional_fixture_inconsistent',
        summary: 'The functional verification fixture disagrees with the accepted scenario.',
        evidence: ['Functional fixture omits the header row specified by the accepted scenario.'],
        target: 'functional-test' as const,
      };
      const trace: string[] = [];
      let gateRuns = 0;
      let repairLanded = false;
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, trace)),
        integrateTicket: async (id) => {
          const ticket = await setup.repository.read(id);
          if (ticket.objectType === 'ticket' && ticket.type === 'bug' && ticket.state === 'deliver' && !repairLanded) {
            repairLanded = true;
            trace.push('integrate S8 repair');
            return { status: 'merged' };
          }
          return { status: 'nothing-to-merge' };
        },
        finalGate: scriptedGate(async () => {
          gateRuns += 1;
          if (gateRuns === 1) return { ok: false, findings: [s8Finding], evidence: s8Finding.evidence };
          if (gateRuns === 2) {
            const bugs = objectsOf(await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }), 'ticket')
              .filter((ticket): ticket is TicketOf<'bug'> => ticket.type === 'bug');
            expect(bugs).toHaveLength(1);
            expect(bugs[0]).toMatchObject({ state: 'deliver', verificationContract: { verificationStepId: functional.id } });
            trace.push('replay original Phase gate');
          }
          return { ok: true, evidence: ['Functional verification fixture and scenario agree.'] };
        }),
      }, setup.plan);

      const result = await engine.run(phase.id);
      expect(result.projectDelivered, JSON.stringify({ result, trace })).toBe(true);
      expect(trace.slice(8)).toEqual([
        `${functional.name}:debug`, 'integrate S8 repair', `${functional.name}:verification`, 'replay original Phase gate',
      ]);
      expect(gateRuns).toBe(3);
      const bugs = objectsOf(await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }), 'ticket')
        .filter((ticket): ticket is TicketOf<'bug'> => ticket.type === 'bug');
      expect(bugs).toHaveLength(1);
      expect(bugs[0]).toMatchObject({ state: 'closed', creatorActorId: bugs[0]!.reporterActorId,
        verificationRecords: [expect.objectContaining({ verificationStepId: functional.id, phaseGateAssessmentId: expect.any(String) })],
      });
    });

    it.each([
      ['merged', true],
      ['awaiting-authorization', true],
      ['conflicted', true],
      ['failed', true],
      ['failed', false],
    ] as const)(
      'handles a delivered S8 repair before reporter dispatch: %s (after restart: %s)',
      async (mergeStatus, restart) => {
        const setup = await fixture();
        const phase = setup.graph.phases[0]!;
        let gateRuns = 0;
        let interruptedBug: TicketOf<'bug'> | undefined;
        let resumedIntegrations = 0;
        let integrated = false;
        const queuedVerifications: ObjectId[] = [];
        const startedVerifications: ObjectId[] = [];
        const runner = {
          initialize: async () => undefined,
          run: async (input: AttemptInput) => {
            if (input.mode === 'verification' && input.ticket.id === interruptedBug?.id) {
              startedVerifications.push(input.ticket.id);
              expect(integrated, 'S8 reporter must run after its repair has landed').toBe(true);
            }
            return passingAttempt(setup.repository, input.domainStep);
          },
        };
        const base = options(setup.workspace, setup.repository, runner);
        const makeEngine = () => new ProjectOrchestrator({
          ...base,
          onTransition: async (event) => {
            if (event.event === 'ticket_routed' && event.ticketId === interruptedBug?.id) {
              queuedVerifications.push(event.ticketId!);
            }
          },
          integrateTicket: async id => {
            const ticket = await setup.repository.read(id);
            if (ticket.objectType !== 'ticket' || ticket.type !== 'bug' || ticket.state !== 'deliver') {
              return { status: 'nothing-to-merge' };
            }
            if (!interruptedBug) {
              interruptedBug = ticket;
              if (restart) throw new Error('interrupted after Bug delivery and before integration');
            }
            if (ticket.id !== interruptedBug.id) return { status: 'nothing-to-merge' };
            if (++resumedIntegrations > 1) throw new Error('same delivery sent to integration twice');
            if (mergeStatus === 'conflicted') {
              return { status: 'conflicted', conflict: {
                changeSetId: ticket.id, changeSetName: 'Fixture repair', ownerTicketId: ticket.id,
                correctiveTicketIds: [ticket.id], sourceBranch: 'fixture/repair', files: ['tests/functional.py'],
              } };
            }
            if (mergeStatus === 'awaiting-authorization') return { status: mergeStatus, reason: 'Waiting for merge authorization' };
            if (mergeStatus === 'failed') return { status: mergeStatus, reason: 'Merge gate rejected repair', failureLog: 'Recorded merge-gate evidence' };
            integrated = true;
            return { status: 'merged' };
          },
          reviewTicket: async input => {
            const evidence = input.payload.evidence.find(item => item.ref === 'original-finding');
            if (input.payload.kind === 'problem-confirmation' && evidence && JSON.parse(evidence.content).code === 'merge_gate_failed') {
              return { kind: 'problem-confirmation', decision: 'dismissed', reason: 'No replacement work can be justified from this finding',
                evidenceRefs: [evidence.ref], ticketType: null, targetStepId: null };
            }
            return base.reviewTicket!(input);
          },
          finalGate: scriptedGate(async () => ++gateRuns === 1 ? {
            ok: false, findings: [{ ...finding, category: 'test-defect', code: 's8_fixture', target: 'functional-test' }],
          } : { ok: true }),
        }, setup.plan);

        if (restart) {
          await expect(makeEngine().run(phase.id)).rejects.toThrow('interrupted after Bug delivery and before integration');
          await setup.repository.load();
        }
        const result = await makeEngine().run(phase.id);
        const before = interruptedBug!;
        const after = await setup.repository.read(before.id);
        expect(resumedIntegrations).toBe(1);
        if (mergeStatus === 'merged') {
          expect(result.projectDelivered).toBe(true);
          expect(startedVerifications).toEqual([before.id]);
          expect(after).toMatchObject({ state: 'closed', attempts: before.attempts + 1, reporterActorId: before.reporterActorId });
          return;
        }
        expect(result.projectDelivered).not.toBe(true);
        expect(queuedVerifications).toEqual([]);
        expect(startedVerifications).toEqual([]);
        expect(after).toMatchObject({ state: 'deliver', attempts: before.attempts, verificationRecords: [] });
        if (mergeStatus === 'awaiting-authorization') expect(result.failureReason).toContain('Waiting for merge authorization');
        if (mergeStatus === 'conflicted') expect(result.stop).toMatchObject({ code: 'merge_conflict', files: ['tests/functional.py'] });
        if (mergeStatus === 'failed') {
          expect(result.failureReason).toContain('Merge gate rejected repair');
          const saved = await setup.repository.read(phase.id);
          expect(saved).toMatchObject({ problemReviews: expect.arrayContaining([expect.objectContaining({
            origin: 'merge-gate', sourceTicketId: before.id,
            report: expect.objectContaining({ evidence: ['Recorded merge-gate evidence'] }),
          })]) });
        }
      },
    );

    // A gate that could not judge returns no findings, and a Bug's finding missing from it was taken
    // as the Bug's pass: it closed, its solution was marked verified, and "Phase delivery gate passed"
    // was recorded as the proof — on a run that stopped because the gate had not passed.
    it('keeps a repaired Bug waiting when the next gate cannot judge', async () => {
      const setup = await fixture();
      let gateRuns = 0;
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, [])),
        finalGate: async () => {
          gateRuns += 1;
          if (gateRuns > 2) throw new Error('the delivery gate is being rerun');
          if (gateRuns === 1) return { ok: false, reason: 'scenario failed', evidence: ['scenario failed'], findings: [finding] };
          // Repaired and proven at its Step, its solution not yet verified: what the gate decides on.
          const waiting = objectsOf(await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }), 'ticket')
            .filter((ticket): ticket is TicketOf<'bug'> => ticket.type === 'bug');
          for (const bug of waiting) {
            await setup.repository.commit([TicketSchema.parse({ ...bug, ...reviseObjectEnvelope(bug), solution: { ...bug.solution!, status: 'proposed' } })]);
          }
          return { ok: false, reason: 'scenario unverifiable: inspect cannot read workbook', findings: [] };
        },
      }, setup.plan);

      const result = await engine.run(setup.graph.phases[0]!.id);
      expect(result.failureReason).toContain('scenario unverifiable');
      const bugs = objectsOf(await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }), 'ticket')
        .filter((ticket): ticket is TicketOf<'bug'> => ticket.type === 'bug');
      expect(bugs.map((bug) => [bug.state, bug.solution?.status])).toEqual([['deliver', 'proposed']]);
      expect(bugs[0]!.solution!.verification.some((line) => line.startsWith('Phase delivery gate passed'))).toBe(false);
    });

    it('closes the original Bug on its own check before the full gate reports an independent failure', async () => {
      const setup = await fixture();
      const other = { ...finding, code: 'scenario_expectation_failed:other', summary: 'another scenario failed' };
      const verified: string[] = [];
      let fullRuns = 0;
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, [])),
        finalGate: async bug => {
          if (bug) {
            verified.push(bug.failure.code);
            return { ok: true, evidence: [`Observed ${bug.failure.code}`], execution: {
              gateDigest: `sha256:${'a'.repeat(64)}`, candidateRevision: 'b'.repeat(40), scenes: [], scenarioFindings: [],
              originalCheck: { ticketId: bug.id, failureIdentityKey: failureIdentityKey(bug.failure.identity),
                name: bug.failure.code, status: 'passed' },
            } };
          }
          fullRuns++;
          if (fullRuns === 1) return { ok: false, findings: [finding] };
          const first = objectsOf(await setup.repository.list({ objectType: 'ticket' }), 'ticket')
            .find(ticket => ticket.type === 'bug' && ticket.failure.code === finding.code);
          expect(first?.state).toBe('closed');
          return fullRuns === 2 ? { ok: false, findings: [other] } : { ok: true };
        },
      }, setup.plan);
      expect((await engine.run(setup.graph.phases[0]!.id)).projectDelivered).toBe(true);
      expect(verified).toEqual([finding.code, other.code]);
      expect(fullRuns).toBe(3);
      const scoped = objectsOf(await setup.repository.list({ objectType: 'quality-assessment' }), 'quality-assessment')
        .find(qa => qa.phaseGateExecution?.originalCheck);
      await expect(new ProjectStateService(setup.repository).requirePassingPhaseQualityAssessment(setup.graph.phases[0]!, scoped!.id))
        .rejects.toThrow('complete gate');
    });

    it('recovers a historical batch ordering edge at startup while preserving an explicit prerequisite', async () => {
      const setup = await fixture();
      const { repository, graph } = setup;
      const phase = graph.phases[0]!;
      const base = options(setup.workspace, repository, passingRunner(repository, []));
      const engine = new ProjectOrchestrator(base, setup.plan);
      await new TicketRegistrationService(repository).registerProjectTickets(graph.project.id);
      const controller = engine['scheduler'];
      const batch = await controller.intakeProblems({ projectId: graph.project.id, phaseId: phase.id,
        origin: 'phase-delivery-gate', correlationId: phase.id, reports: [finding, { ...finding, code: 'other-check' }] });
      const [first, second] = batch;
      const real = (await new TicketWorkflow(repository).storyForStep(graph.steps[0]!.id)).id;
      const historical = await new TicketTraceService(repository).build(second!, [{
        eventType: 'queued', initiatorActorId: graph.project.pmActorId, initiatorRole: 'project-manager',
        reasonCode: 'pm.delivery_gate_batch_order', reason: 'Historical PM batch order', causationId: first!.id,
        correlationId: phase.id, evidenceRefs: [first!.id],
      }]);
      await repository.commit([...historical.events, TicketSchema.parse({ ...historical.ticket, dependencyTicketIds: [first!.id, real] })]);
      vi.spyOn(controller, 'resume').mockResolvedValue(undefined);
      await engine.run(phase.id);
      expect(await repository.read(second!.id)).toMatchObject({ dependencyTicketIds: [real] });
      const repairs = async () => (await new TicketTraceService(repository).list(second!.id)).filter(e => e.reasonCode === 'pm.gate_waits_reconciled');
      expect(await repairs()).toHaveLength(1);
      await engine.run(phase.id);
      expect(await repairs()).toHaveLength(1);
    });

    it('shows unresolved Steps and Stories before spending a delivery gate run', async () => {
      const setup = await fixture();
      const gate = vi.fn(async () => ({ ok: true }));
      const engine = new ProjectOrchestrator({ ...options(setup.workspace, setup.repository, passingRunner(setup.repository, [])), finalGate: gate }, setup.plan);
      vi.spyOn(engine['scheduler'], 'resume').mockResolvedValue(undefined);
      const result = await engine.run(setup.graph.phases[0]!.id);
      expect(result.stop).toMatchObject({ code: 'phase_work_blocked', waits: expect.arrayContaining([expect.stringContaining('S008')]) });
      expect(gate).not.toHaveBeenCalled();
    });

    it('stops with the reason instead of rerunning the gate when nothing was scheduled', async () => {
      const setup = await fixture();
      let gateRuns = 0;
      let gateFailed = false;
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, [])),
        finalGate: async () => {
          gateRuns += 1;
          gateFailed = true;
          return { ok: false, reason: 'scenario failed', evidence: ['scenario failed'], findings: [finding] };
        },
      }, setup.plan);
      const scheduler = (engine as unknown as { scheduler: { resume: (id: string) => Promise<unknown> } }).scheduler;
      const resume = scheduler.resume.bind(scheduler);
      // Whatever the intake routed, nothing is schedulable once the gate has failed.
      scheduler.resume = async (id) => (gateFailed ? undefined : resume(id));

      const result = await engine.run(setup.graph.phases[0]!.id);
      expect(gateRuns).toBe(1);
      expect(result.failureReason).toContain('left no work to schedule');
      expect(result.failureReason).toContain(finding.code);
      expect(result.stop).toEqual({ code: 'gate_findings_left_no_work', findingCodes: [finding.code] });
    });

    // The terminal shows a stop in the user's language; the run result and audit keep one language,
    // so a record means the same thing whoever ran the project.
    it('keeps the recorded stop reason in English whatever the user locale', async () => {
      const setup = await fixture();
      let gateFailed = false;
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, [])),
        finalGate: async () => {
          gateFailed = true;
          return { ok: false, reason: 'scenario failed', evidence: ['scenario failed'], findings: [finding] };
        },
      }, setup.plan);
      const scheduler = (engine as unknown as { scheduler: { resume: (id: string) => Promise<unknown> } }).scheduler;
      const resume = scheduler.resume.bind(scheduler);
      scheduler.resume = async (id) => (gateFailed ? undefined : resume(id));
      setLocale('zh');
      try {
        const result = await engine.run(setup.graph.phases[0]!.id);
        expect(result.failureReason).toBe(`Phase delivery gate failed and its findings left no work to schedule: ${finding.code}`);
        expect(result.stop?.code).toBe('gate_findings_left_no_work');
      } finally {
        setLocale('en');
      }
    });
  });

  it('routes every Phase delivery finding as its own Ticket and keeps dependencies separate', async () => {
    const setup = await fixture();
    const calls: string[] = [];
    let gateRuns = 0;
    const base = options(setup.workspace, setup.repository, passingRunner(setup.repository, calls));
    const engine = new ProjectOrchestrator({
      ...base,
      finalGate: scriptedGate(async () => {
        gateRuns += 1;
        if (gateRuns > 1) {
          const tickets = await setup.repository.list({
            objectType: 'ticket',
            projectId: setup.graph.project.id,
          });
          const repairedPhaseBug = tickets.find((ticket) =>
            ticket.objectType === 'ticket' &&
            ticket.type === 'bug' &&
            ticket.description.includes('invalid payload'));
          // Step/CR verification proves the repair, but the external gate has not returned its
          // verdict yet. It must not be reported closed before this replay runs.
          if (gateRuns === 2) expect(repairedPhaseBug?.objectType === 'ticket' && repairedPhaseBug.state).not.toBe('closed');
          return { ok: true, evidence: ['all corrected delivery checks pass'] };
        }
        return {
          ok: false,
          reason: 'Phase delivery found four independent problems.',
          evidence: ['live acceptance and deliverable audit failed'],
          findings: [
            {
              category: 'product-defect' as const,
              code: 'live_entrypoint_invalid_payload',
              summary: 'The live entrypoint returns an invalid payload.',
              evidence: ['expected source:string, received undefined'],
              target: 'code' as const,
              affectedArtifacts: [],
              dependencyPackages: [],
            },
            {
              category: 'test-incomplete' as const,
              code: 'functional_empty_response_case_missing',
              summary: 'The functional baseline omits the empty-response scenario.',
              evidence: ['requirement R-12 has no executable case'],
              target: 'requirement-analysis' as const,
              affectedArtifacts: [],
              dependencyPackages: [],
            },
            {
              category: 'change-request' as const,
              code: 'accepted_external_capability_unavailable',
              summary: 'The accepted external capability is no longer viable.',
              evidence: ['The current provider contract cannot satisfy the declared user flow.'],
              target: 'high-level-design' as const,
              affectedArtifacts: ['docs/02-high-level-design.md'],
              dependencyPackages: [],
            },
            {
              category: 'dependency' as const,
              code: 'schema_validation_dependency_missing',
              summary: 'Schema validation requires the declared package.',
              evidence: ['Cannot resolve package zod'],
              target: 'high-level-design' as const,
              affectedArtifacts: [],
              dependencyPackages: ['zod'],
            },
          ],
        };
      }),
    }, setup.plan);

    const result = await engine.run(setup.graph.phases[0]!.id);
    expect(result.failedStepId, JSON.stringify({ result, calls })).toBeUndefined();
    expect(gateRuns).toBeGreaterThanOrEqual(2);
    const tickets = (await setup.repository.list({
      objectType: 'ticket',
      projectId: setup.graph.project.id,
    })).filter((ticket) => ticket.objectType === 'ticket');
    expect(tickets.filter((ticket) => ticket.type === 'bug' &&
      ticket.description.includes('invalid payload'))).toHaveLength(1);
    expect(tickets.find((ticket) => ticket.type === 'bug' &&
      ticket.description.includes('invalid payload'))?.state).toBe('closed');
    expect(tickets.filter((ticket) => ticket.type === 'bug' &&
      ticket.description.includes('empty-response scenario'))).toHaveLength(1);
    expect(tickets.filter((ticket) => ticket.type === 'change-request' &&
      ticket.name.startsWith('DEP-') &&
      ticket.description.includes('Schema validation'))).toHaveLength(1);
    const fromGate = tickets.filter(ticket => ticket.source.kind === 'pm-intake');
    const fromGateIds = new Set(fromGate.map(ticket => ticket.id));
    expect(fromGate.flatMap(ticket => ticket.dependencyTicketIds.filter(id => fromGateIds.has(id)))).toEqual([]);
    // One finding opens one chain. Counted at the head, because every hop now carries the same
    // change: a child that described only what the previous Step did reached CODE saying a document
    // it does not own was accepted, and CODE closed it without touching the product.
    expect(tickets.filter((ticket) => ticket.type === 'change-request' &&
      ticket.changeKind === 'contract-change' &&
      ticket.parentChangeRequestId === undefined &&
      ticket.description.includes('external capability'))).toHaveLength(1);
    expect(tickets.some((ticket) => ticket.type === 'bug' &&
      ticket.description.includes('external capability'))).toBe(false);
    const actors = (await setup.repository.list({
      objectType: 'actor-registration',
      projectId: setup.graph.project.id,
    })).filter((actor) => actor.objectType === 'actor-registration');
    const pm = actors.find((actor) => actor.roleId === 'project-manager');
    expect(pm).toBeDefined();
    const intakeTickets = tickets.filter((ticket) => ticket.source.kind === 'pm-intake');
    expect(intakeTickets.length).toBeGreaterThanOrEqual(4);
    for (const ticket of intakeTickets) {
      expect(ticket.creatorActorId).not.toBe(pm?.id);
      if (ticket.type === 'change-request') {
        expect(ticket.stageClosure?.reporterActorId).toBeDefined();
        expect(ticket.reporterActorId).toBe(ticket.stageClosure?.reporterActorId);
      } else {
        expect(ticket.reporterActorId).toBe(ticket.creatorActorId);
      }
    }
    const phaseAssessments = objectsOf(await setup.repository.list({
      objectType: 'quality-assessment',
      projectId: setup.graph.project.id,
    }), 'quality-assessment').filter((object) => object.subject.objectType === 'phase');
    expect(phaseAssessments.some((assessment) => !assessment.passed && assessment.findings.length === 4))
      .toBe(true);
    expect(phaseAssessments.some((assessment) => assessment.passed)).toBe(true);
  });

  it('stops when a verification Step fails the same way after a repair that changed nothing', async () => {
    const setup = await fixture();
    const calls: string[] = [];
    const events: Array<Record<string, unknown>> = [];
    const code = setup.graph.steps.find((step) => step.type === 'CODE')!;
    const engine = new ProjectOrchestrator({
      ...options(setup.workspace, setup.repository, {
        initialize: async () => undefined,
        run: async (input: AttemptInput): Promise<AttemptResult> => {
          calls.push(`${input.domainStep.name}:${input.mode}`);
          if (calls.length > 40) throw new Error(`still cycling: ${calls.join(', ')}`);
          if (input.domainStep.type === 'UNIT_TEST') {
            return { ok: false, reason: 'unit contract failed', failureLog: 'expected 16 columns, received 17',
              changedFiles: [], wikiEntryIds: [], testOutcomes: [] };
          }
          const attempt = await passingAttempt(setup.repository, input.domainStep);
          return input.domainStep.id === code.id && input.mode !== 'normal' ? { ...attempt, changedFiles: [] } : attempt;
        },
      }),
      audit: { event: async (_kind: string, _message: string, data: Record<string, unknown>) => { events.push(data); } } as never,
    }, setup.plan);

    const result = await engine.run(setup.graph.phases[0]!.id);
    expect(result.failureReason, JSON.stringify({ result, calls })).toContain(code.name);
    expect(events).toContainEqual(expect.objectContaining({ messageId: 'domain.repair_recurred_unchanged', targetStepName: code.name }));
  });

  it('replays a repaired Bug with its original reporter before verifying later CRs at their own gates', async () => {
    const setup = await fixture();
    const calls: string[] = [];
    const persistedWikiTickets: string[] = [];
    let failedUnit = false;
    const base = passingRunner(setup.repository, calls);
    const runner = {
      initialize: base.initialize,
      run: async (input: AttemptInput): Promise<AttemptResult> => {
        calls.push(`${input.domainStep.name}:${input.mode}`);
        if (input.domainStep.type === 'INTEGRATION_TEST' && input.mode === 'change-request') {
          const tickets = await setup.repository.list({
            objectType: 'ticket',
            projectId: setup.graph.project.id,
          });
          const sourceBug = tickets.find((ticket) => ticket.objectType === 'ticket' && ticket.type === 'bug');
          expect(sourceBug?.objectType === 'ticket' && sourceBug.state).toBe('closed');
          const activeRequest = tickets.find((ticket) =>
            ticket.objectType === 'ticket' &&
            ticket.type === 'change-request' &&
            ticket.targetStepId === input.domainStep.id &&
            ticket.state !== 'closed');
          const failedStory = tickets.find((ticket) =>
            ticket.objectType === 'ticket' &&
            ticket.type === 'story' &&
            ticket.stepId === setup.graph.steps.find((step) => step.type === 'UNIT_TEST')!.id);
          expect(activeRequest).toMatchObject({ objectType: 'ticket', sourceTicketIds: [sourceBug!.id] });
          expect(failedStory).toMatchObject({ objectType: 'ticket', blockedByTicketIds: [] });
        }
        if (input.domainStep.type === 'UNIT_TEST' && input.mode === 'normal' && !failedUnit) {
          failedUnit = true;
          return {
            ok: false,
            reason: 'unit contract failed',
            failureLog: 'expected source, received undefined',
            changedFiles: [],
            wikiEntryIds: [],
            testOutcomes: [],
          };
        }
        const result = await passingAttempt(setup.repository, input.domainStep);
        if (input.mode === 'debug') return { ...result, wikiEntryIds: ['known-fix'] };
        // A downstream owner can verify that the CR requires no local file edit. This no-op is an
        // application record, not permission to skip the remaining V-model gates.
        if (input.mode === 'change-request' && input.domainStep.type === 'UNIT_TEST') {
          return { ...result, changedFiles: [], commit: undefined };
        }
        return result;
      },
      recordVerifiedBugResolution: async (ticketId: string) => {
        calls.push(`wiki:${ticketId}`);
        persistedWikiTickets.push(ticketId);
      },
    };
    const engine = new ProjectOrchestrator(options(setup.workspace, setup.repository, runner), setup.plan);
    const result = await engine.run(setup.graph.phases[0]!.id);

    expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
    expect(calls).toContain('P1-S004:debug');
    expect(calls).toContain('P1-S005:change-request');
    expect(calls).toContain('P1-S005:verification');
    expect(calls).toContain('P1-S008:change-request');
    const tickets = objectsOf(await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }), 'ticket');
    const bug = tickets.find((ticket) => ticket.objectType === 'ticket' && ticket.type === 'bug');
    const request = tickets.find((ticket) => ticket.objectType === 'ticket' && ticket.type === 'change-request');
    expect(bug?.objectType === 'ticket' && bug.state).toBe('closed');
    expect(request?.objectType === 'ticket' && request.state).toBe('closed');
    const rootRequests = tickets.filter((ticket) =>
      ticket.type === 'change-request' && ticket.sourceTicketIds.includes(bug!.id),
    );
    expect(rootRequests.length).toBeGreaterThan(1);
    // Every hop descends from the same Bug, but each carries the change it must check rather than a
    // copy of the repair that started the chain: a downstream Step handed "create the requirement
    // analysis docs" owns none of those files, has nothing to do, and stalls for no progress.
    for (const hop of rootRequests) {
      expect(hop.type === 'change-request' && hop.contractDelta.affectedArtifacts.length)
        .toBeGreaterThan(0);
    }
    const hops = rootRequests.filter((ticket): ticket is TicketOf<'change-request'> => ticket.type === 'change-request');
    expect(hops.every(hop => hop.state === 'closed')).toBe(true);
    const originalGate = setup.graph.steps.find(step => step.type === 'UNIT_TEST')!;
    expect(bug).toMatchObject({
      verificationRecords: [{
        verificationStepId: originalGate.id,
        acceptedChangeRequestIds: hops.filter(hop => hop.targetStepId === originalGate.id).map(hop => hop.id),
      }],
    });
    const downstream = hops.filter((hop) => hop.parentChangeRequestId);
    expect(downstream.length).toBeGreaterThan(0);
    for (const hop of downstream) {
      expect(hop.implementationPlan).toEqual(['Apply the accepted delta']);
      expect(hop.reporterActorId).toBe(hop.deliveries.at(-1)?.submittedByActorId);
      expect(hop.stageClosure?.reporterActorId).toBe(hop.reporterActorId);
      const parent = hops.find(candidate => candidate.id === hop.parentChangeRequestId)!;
      expect(parent.acceptanceRecords).toEqual([]);
      expect(parent.propagationReview).toMatchObject({ actorId: hop.creatorActorId, completedAt: expect.any(String) });
      expect(hop.contractDelta.before).toEqual(parent.contractDelta.before);
    }
    expect(bug?.objectType === 'ticket' && bug.type === 'bug' && bug.changelistIds).toHaveLength(1);
    const bugChange = bug?.objectType === 'ticket' && bug.type === 'bug'
      ? await setup.repository.read(bug.changelistIds[0]!)
      : undefined;
    expect(bugChange?.objectType === 'changelist' && bugChange.commit).toBe(createHash('sha1').update('P1-S004').digest('hex'));
    expect(persistedWikiTickets).toEqual([bug!.id]);
    const savedVerification = calls.indexOf(`wiki:${bug!.id}`);
    expect(savedVerification).toBeGreaterThan(calls.indexOf('P1-S005:verification'));
    expect(savedVerification).toBeLessThan(calls.indexOf('P1-S006:change-request'));
  });

  // A live P2 functional Step repaired its own supplement. The Bug's contract names that very Step for
  // verification and its repair ran that Step's gate, but with no Step after it to verify, the run
  // stopped with "no downstream verification path" instead of closing what it had just proven.
  it.each([
    ['closes a Bug its own verification Step repaired, with no Step after it to propagate to', true],
    ['still stops when that repair did not run the case the Bug names', false],
  ] as const)('%s', async (_name, replays) => {
    const setup = await fixture();
    const integrated: string[] = [];
    let failed = false;
    const runner = {
      initialize: async () => undefined,
      run: async (input: AttemptInput): Promise<AttemptResult> => {
        const supplement = `tests/verification/p1/functional-test/${input.domainStep.id}/test_risks.py`;
        if (input.domainStep.type === 'FUNCTIONAL_TEST' && input.mode === 'normal' && !failed) {
          failed = true;
          return { ok: false, reason: 'the supplement cannot be collected', failureLog: `ERROR ${supplement}`,
            changedFiles: [], wikiEntryIds: [], testOutcomes: [failedTestOutcome(input.domainStep, [supplement])] };
        }
        const result = await passingAttempt(setup.repository, input.domainStep);
        return input.domainStep.type === 'FUNCTIONAL_TEST' && input.mode === 'debug'
          ? { ...result, changedFiles: [supplement], wikiEntryIds: ['project.supplement-collection'],
            testOutcomes: [passedTestOutcome(input.domainStep, [replays ? supplement : 'tests/other.py'])] }
          : result;
      },
    };
    const engine = new ProjectOrchestrator({
      ...options(setup.workspace, setup.repository, runner),
      integrateTicket: async (ticketId) => { integrated.push(ticketId); return { status: 'merged' }; },
    }, setup.plan);

    const result = await engine.run(setup.graph.phases[0]!.id);
    const bugs = objectsOf(await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }), 'ticket')
      .filter((ticket): ticket is TicketOf<'bug'> => ticket.type === 'bug');
    if (!replays) {
      expect(result.stop).toMatchObject({ code: 'no_downstream_verification' });
      expect(bugs.map((bug) => bug.state)).not.toContain('closed');
      return;
    }
    expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
    expect(bugs.map((bug) => [bug.state, bug.solution?.status, bug.verificationRecords.length])).toEqual([['closed', 'verified', 1]]);
    // What the repair learned stays linked to the Bug, as on every other path that closes one.
    expect(bugs[0]!.debugWikiCandidateEntryIds).toEqual(['project.supplement-collection']);
    expect(integrated).toContain(bugs[0]!.id);
  });

  it('merges a stage-verified CR once and leaves original Bug replay to its reporter', async () => {
    const setup = await fixture();
    const integratedTicketIds: string[] = [];
    let failedFunctional = false;
    let functionalCrAttempts = 0;
    let functionalCrTicketId: string | undefined;
    const runner = {
      initialize: async () => undefined,
      run: async (input: AttemptInput): Promise<AttemptResult> => {
        if (input.domainStep.type === 'FUNCTIONAL_TEST' && input.mode === 'normal' && !failedFunctional) {
          failedFunctional = true;
          return {
            ok: false,
            reason: 'the original functional contract failed',
            failureLog: 'tests/functional/original.test.ts > original contract > returns source failed',
            changedFiles: [],
            wikiEntryIds: [],
            testOutcomes: [failedTestOutcome(input.domainStep, [
              'tests/functional/original.test.ts > original contract > returns source',
            ])],
          };
        }
        const result = await passingAttempt(setup.repository, input.domainStep);
        if (input.domainStep.type === 'FUNCTIONAL_TEST' && input.mode === 'change-request') {
          functionalCrAttempts += 1;
          functionalCrTicketId = input.ticket.id;
          return {
            ...result,
            testOutcomes: [passedTestOutcome(input.domainStep, [
              functionalCrAttempts === 1
                ? 'tests/functional/unrelated.test.ts'
                : 'tests/functional/original.test.ts',
            ])],
          };
        }
        return result;
      },
    };
    const engine = new ProjectOrchestrator({
      ...options(setup.workspace, setup.repository, runner),
      integrateTicket: async (ticketId) => {
        integratedTicketIds.push(ticketId);
        return { status: 'merged' };
      },
    }, setup.plan);

    const result = await engine.run(setup.graph.phases[0]!.id);

    expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
    expect(functionalCrAttempts).toBe(1);
    expect(functionalCrTicketId).toBeDefined();
    expect(integratedTicketIds.filter((ticketId) => ticketId === functionalCrTicketId)).toHaveLength(1);
  });

  // A live run produced six validation-contract Bugs against one Change Request that never closed.
  // The first contradiction is a finding — the verifier disproved the diagnosis and the original
  // failed gate still needs repair. A second contradiction of the same CR is the same verifier
  // disproving the same premise again; escalating it opens another Bug that resolves nothing, and
  // each carried slightly different evidence text so the recurrence breaker never saw a repeat.
  it('escalates a contradicted diagnosis once, not on every re-application', async () => {
    const { AttemptResultProcessor } = await import(
      '../src/application/project_management/attempt_result_processor.js'
    );
    const { VALIDATION_CONTRACT_DEFECT_CODE } = await import('../src/domain/tickets/ticket.js');
    const changeRequestId = 'cr-1';
    const contradiction = {
      objectType: 'ticket',
      type: 'bug',
      parentTicketId: changeRequestId,
      failure: { code: VALIDATION_CONTRACT_DEFECT_CODE },
    };
    const build = (stored: unknown[]) => {
      const processor = new AttemptResultProcessor({
        repository: { list: async () => stored } as never,
        controller: {} as never,
        tickets: {} as never,
        audit: { event: async () => undefined } as never,
        onTransition: async () => undefined,
      });
      return processor as unknown as {
        alreadyContradicted(ticket: { id: string; projectId: string }): Promise<boolean>;
      };
    };
    const ticket = { id: changeRequestId, projectId: 'p1' };

    // Nothing recorded yet: the first contradiction is a finding and must escalate.
    expect(await build([]).alreadyContradicted(ticket)).toBe(false);
    // A contradiction against a *different* Change Request says nothing about this one.
    expect(await build([{ ...contradiction, parentTicketId: 'cr-2' }]).alreadyContradicted(ticket))
      .toBe(false);
    // An ordinary Bug on this CR is not a contradiction of its diagnosis.
    expect(await build([{ ...contradiction, failure: { code: 'test_failure' } }])
      .alreadyContradicted(ticket)).toBe(false);
    // The same premise disproved a second time is evidence, not a new finding.
    expect(await build([contradiction]).alreadyContradicted(ticket)).toBe(true);
  });

  it('turns a downstream CR failure into a linked Bug and resumes the parent CR after repair', async () => {
    const setup = await fixture();
    const calls: string[] = [];
    let failedUnit = false;
    let failedParentCr = false;
    const runner = {
      initialize: async () => undefined,
      run: async (input: AttemptInput): Promise<AttemptResult> => {
        calls.push(`${input.domainStep.name}:${input.mode}`);
        if (input.domainStep.type === 'UNIT_TEST' && input.mode === 'normal' && !failedUnit) {
          failedUnit = true;
          return {
            ok: false,
            reason: 'unit contract failed',
            failureLog: 'expected source, received undefined',
            changedFiles: [],
            wikiEntryIds: [],
            testOutcomes: [],
          };
        }
        if (input.domainStep.type === 'INTEGRATION_TEST' && input.mode === 'change-request' && !failedParentCr) {
          failedParentCr = true;
          return {
            ok: false,
            reason: 'CR integration failed',
            failureLog: 'integration contract mismatch',
            changedFiles: [],
            wikiEntryIds: [],
            testOutcomes: [],
          };
        }
        return passingAttempt(setup.repository, input.domainStep);
      },
    };
    const engine = new ProjectOrchestrator(options(setup.workspace, setup.repository, runner), setup.plan);
    const result = await engine.run(setup.graph.phases[0]!.id);

    expect(result.failedStepId, JSON.stringify({ result, calls })).toBeUndefined();
    const tickets = (await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }))
      .filter((ticket) => ticket.objectType === 'ticket');
    const bugs = tickets.filter((ticket) => ticket.type === 'bug');
    const requests = tickets.filter((ticket) => ticket.type === 'change-request');
    const stepIds = (...names: string[]) =>
      names.map((name) => setup.graph.steps.find((step) => step.name === name)!.id).sort();
    const targetsOf = (sourceTicketId: ObjectId) => requests
      .filter((ticket) => ticket.type === 'change-request' && ticket.sourceTicketIds.includes(sourceTicketId))
      .map((ticket) => (ticket.type === 'change-request' ? ticket.targetStepId : ''))
      .sort();

    expect(bugs).toHaveLength(2);
    expect(bugs.every((ticket) => ticket.state === 'closed')).toBe(true);
    expect(requests.every((ticket) => ticket.state === 'closed')).toBe(true);

    // The Bug raised while a Change Request was being applied attaches to that CR, not to the
    // Story of the Step it failed on.
    const failedRequest = requests.find((ticket) =>
      ticket.type === 'change-request' && ticket.targetStepId === stepIds('P1-S006')[0])!;
    const repairBug = bugs.find((ticket) => ticket.parentTicketId === failedRequest.id);
    expect(repairBug, 'the downstream CR failure opens a Bug attached to that CR').toBeDefined();

    // Each chain advances one Step at a time, and the two chains here do not overlap. The Bug at
    // the head walks the rest of the V-model. The repair chain stops at S005, where it meets the
    // CR it was repairing: that CR resumes and applies S006 itself, carrying the repair onward,
    // rather than the Step being handed the same delta by both chains.
    const rootBug = bugs.find((ticket) => ticket.id !== repairBug!.id)!;
    expect(targetsOf(rootBug.id)).toEqual(stepIds('P1-S005', 'P1-S006', 'P1-S007', 'P1-S008'));
    expect(targetsOf(repairBug!.id)).toEqual(stepIds('P1-S004', 'P1-S005', 'P1-S006', 'P1-S007', 'P1-S008'));

    // S006 is attempted twice: the application that failed, and the one after the repair landed.
    expect(calls.filter((call) => call === 'P1-S006:change-request')).toHaveLength(3);
    expect(calls).toContain('P1-S003:debug');
    // The corrective Ticket owns the S003 repair. Closing it must not leave the ordinary Story
    // reopened and schedule a second full detailed-design pass before the parent CR resumes.
    expect(calls.filter((call) => call === 'P1-S003:normal')).toHaveLength(1);
  });

  it.each(['CODE', 'UNIT_TEST', 'INTEGRATION_TEST', 'MODULE_TEST', 'FUNCTIONAL_TEST'] as const)(
    'holds a disputed %s CR for PM across restart without manufacturing corrective Tickets',
    async targetType => {
      const { workspace, repository, graph, plan, target, candidate, runner, disputedTicket } =
        await diagnosisReviewFixture(targetType);
      const phaseId = graph.phases[0]!.id;
      const finalGate = vi.fn(async () => ({ ok: true }));
      const canonicalRevisionState = async () => ({ head: candidate, pending: [] });
      const engine = new ProjectOrchestrator({
        ...options(workspace, repository, runner), canonicalRevisionState, finalGate,
      }, plan);

      const first = await engine.run(phaseId);
      expect(first.stop).toMatchObject({ code: 'cr_diagnosis_review_unresolved' });
      const disputed = disputedTicket();
      const requestId = disputed.id;
      const retry = asTicket(await repository.read(requestId), 'change-request');
      expect(retry).toMatchObject({
        state: 'rejected', targetStepId: target.id, reporterActorId: disputed.reporterActorId,
        contractDelta: disputed.contractDelta, attempts: 1,
        rejection: { status: 'pending' },
      });
      expect(retry.activeAssignmentId).toBeUndefined();
      const assignment = await repository.read(disputed.activeAssignmentId!);
      expect(assignment).toMatchObject({ objectType: 'ticket-assignment', state: 'released' });

      const restarted = new DomainObjectRepository(workspace);
      await restarted.load();
      const resumedRunner = {
        initialize: async () => undefined,
        run: vi.fn(async (input: AttemptInput) => passingAttempt(restarted, input.domainStep)),
      };
      const resumed = new ProjectOrchestrator({
        ...options(workspace, restarted, resumedRunner), canonicalRevisionState, finalGate,
      }, plan);
      const second = await resumed.run(phaseId);

      expect(second.stop).toMatchObject({ code: 'cr_diagnosis_review_unresolved' });
      expect(resumedRunner.run.mock.calls.map(([input]) => input.ticket.id)).not.toContain(requestId);
      expect(finalGate).not.toHaveBeenCalled();
      expect(await restarted.read(requestId)).toMatchObject({
        state: 'rejected', attempts: 1, rejection: retry.rejection,
      });
      expect(asObject(await restarted.read(phaseId), 'phase').problemReviews).toEqual([
        expect.objectContaining({
          id: retry.rejection!.reviewId, sourceTicketId: requestId, candidateIdentity: candidate,
          rejection: expect.objectContaining({ status: 'needs-evidence', submittingStepId: target.id }),
        }),
      ]);
      const events = objectsOf(await restarted.list({ objectType: 'domain-event', projectId: graph.project.id }), 'domain-event')
        .filter(event => event.ticketId === requestId);
      expect(events.filter(event => event.eventType === 'ticket.rejected')).toHaveLength(1);
      expect(events.filter(event => event.eventType === 'ticket.model_feedback')).toHaveLength(0);
      const tickets = objectsOf(await restarted.list({ objectType: 'ticket', projectId: graph.project.id }), 'ticket');
      expect(tickets.filter(ticket => ticket.type === 'bug')).toHaveLength(1);
      expect(tickets.find(ticket => ticket.type === 'bug')?.state).toBe('pending');
      expect(tickets.filter(ticket => ticket.type === 'enhancement')).toHaveLength(0);
    },
  );

  it('stops a role assertion without a tool receipt before it can create a review or a child ticket', async () => {
    const { workspace, repository, graph, plan, candidate, runner, disputedTicket } =
      await diagnosisReviewFixture('UNIT_TEST', { withReceipt: false });
    const engine = new ProjectOrchestrator({
      ...options(workspace, repository, runner),
      canonicalRevisionState: async () => ({ head: candidate, pending: [] }),
    }, plan);

    const result = await engine.run(graph.phases[0]!.id);
    expect(result.stop).toMatchObject({ code: 'cr_diagnosis_review_unresolved' });
    const disputed = asTicket(await repository.read(disputedTicket().id), 'change-request');
    expect(disputed.rejection).toBeUndefined();
    const tickets = objectsOf(await repository.list({ objectType: 'ticket', projectId: graph.project.id }), 'ticket');
    expect(tickets.filter(ticket => ticket.type === 'bug')).toHaveLength(1);
    expect(tickets.filter(ticket => ticket.type === 'enhancement')).toHaveLength(0);
  });

  it.each([true, false])('binds an inspected script to its original failed Phase assessment (attestation %s)', async attested => {
    const { repository, workspace, plan, graph, runner, candidate, disputedTicket } =
      await diagnosisReviewFixture('UNIT_TEST', { inspectPhaseScript: true });
    const scenario = { name: 'export', operation: 'export', description: 'Run the export.',
      environment: 'controlled' as const, expected: 'Four message records.',
      execution: { command: 'node', args: ['export.js'] },
      inspect: [{ command: 'node', args: ['inspect.js', '--count', '4'] }] };
    const scene = { scenario, capturedAt: new Date().toISOString(), command: 'node export.js', exitCode: 0, timedOut: false,
      inspections: [{ command: 'node inspect.js --count 4', exitCode: 1, timedOut: false }] };
    const finding = { category: 'product-defect' as const, code: 'export-count', target: 'code' as const,
      summary: 'Expected four entries.', evidence: ['Five entries including the header.'],
      scene, affectedArtifacts: [], dependencyPackages: [] };
    const engine = new ProjectOrchestrator({ ...options(workspace, repository, runner),
      finalGate: async () => ({ ok: false, findings: [finding], execution: attested ? {
        gateDigest: `sha256:${'a'.repeat(64)}`, candidateRevision: candidate,
        scenes: [scene], scenarioFindings: [{ scenarioName: scenario.name, code: finding.code }],
      } : undefined }),
    }, plan);
    const result = await engine.run(graph.phases[0]!.id);
    expect(result.stop?.code, result.failureReason).toBe('cr_diagnosis_review_unresolved');
    const cr = asTicket(await repository.read(disputedTicket().id), 'change-request');
    if (!attested) {
      expect(cr.rejection).toBeUndefined();
      return;
    }
    expect(cr.state).toBe('rejected');
    const phase = asObject(await repository.read(cr.phaseId), 'phase');
    const review = phase.problemReviews.find(item => item.id === cr.rejection!.reviewId)!;
    const refs = review.rounds[0]!.evidence.map(item => item.ref);
    expect(refs).toContain('original-phase-inspection');
    expect(refs).toContain('inspection-source:read-inspector');
    expect(refs).not.toContain('tool:local-unit');
  });

  it('returns supplemental investigation to the submitting actor before the original verifier adjudicates', async () => {
    const { workspace, repository, graph, plan, runner, disputedTicket } =
      await diagnosisReviewFixture('UNIT_TEST');
    const phaseId = graph.phases[0]!.id;
    const baseline = options(workspace, repository, runner);
    await new ProjectOrchestrator(baseline, plan).run(phaseId);
    const held = asTicket(await repository.read(disputedTicket().id), 'change-request');
    const first = asObject(await repository.read(phaseId), 'phase').problemReviews[0]!;
    const received: Array<[string, string]> = [];
    const result = await new ProjectOrchestrator({ ...baseline, recheckCrDiagnosisId: held.rejection!.reviewId,
      replayRejection: async () => ({ status: 'observed', evidence: [{ ref: 'original', content: 'A fresh execution receipt' }] }),
      reviewTicket: async request => {
        const mode = request.payload.confirmationMode;
        if (!mode) return baseline.reviewTicket!(request);
        received.push([mode, request.actor.actorId!]);
        return { kind: 'problem-confirmation', decision: 'needs-evidence', evidenceRefs: ['replay:original'],
          reason: 'The observations do not decide the cause.', targetStepId: null, ticketType: null };
      },
    }, plan).run(phaseId);
    expect(result.stop?.code).toBe('cr_diagnosis_review_unresolved');
    expect(received).toEqual([['rejected-diagnosis-investigation', first.rejection!.submittedByActorId],
      ['rejected-diagnosis-review', first.reporterActorId]]);
    const review = asObject(await repository.read(phaseId), 'phase').problemReviews[0]!;
    expect(review.rounds).toHaveLength(2);
    expect(review.rounds[1]?.investigation?.verdict?.decision).toBe('needs-evidence');
  });

  it.each(['HIGH_LEVEL_DESIGN', 'UNIT_TEST'] as const)('withdraws the disproved %s hop and its exclusive Bug without scoring a verified repair', async target => {
    const { workspace, repository, graph, plan, verifier, runner, disputedTicket } =
      await diagnosisReviewFixture(target, { emptySourceChange: true, emptyHopChanges: true });
    const defaults = options(workspace, repository, runner);
    const engine = new ProjectOrchestrator({ ...defaults,
      replayRejection: async () => ({ status: 'observed', evidence: [{ ref: 'original-test', content: 'Frozen test evidence contradicts the diagnosis.' }] }),
      reviewTicket: async request => request.payload.confirmationMode === 'rejected-diagnosis-review'
        ? { kind: 'problem-confirmation', decision: 'confirmed', reason: 'The original verification counted the wrong quantity.',
            evidenceRefs: ['replay:original-test'], targetStepId: verifier.id, ticketType: 'bug' }
        : defaults.reviewTicket!(request),
    }, plan);
    const outcome = await engine.run(graph.phases[0]!.id);
    const cr = asTicket(await repository.read(disputedTicket().id), 'change-request');
    expect(cr, outcome.failureReason).toMatchObject({ state: 'cancelled', rejection: { status: 'withdrawn' } });
    expect(outcome.projectDelivered, outcome.failureReason).toBe(true);
    expect(await repository.read(cr.sourceTicketIds[0]!)).toMatchObject({
      state: 'cancelled', rejection: { status: 'withdrawn', reviewId: cr.rejection!.reviewId },
    });
    const events = objectsOf(await repository.list({ objectType: 'domain-event' }), 'domain-event');
    expect(events.some(event => event.eventType === 'ticket.model_feedback' && event.ticketId === cr.id)).toBe(false);
  });

  it.each(['duplicate-only', 'direct', 'direct-readded'] as const)('applies withdrawal rules with a %s blocker on the reporting CR', async blocker => {
    const { workspace, repository, graph, plan, verifier, runner, disputedTicket } =
      await diagnosisReviewFixture('UNIT_TEST', { emptySourceChange: true, emptyHopChanges: true });
    const defaults = options(workspace, repository, runner);
    const workflow = new TicketWorkflow(repository);
    const registration = new TicketRegistrationService(repository);
    let waitingId: ObjectId | undefined;
    let duplicateId: ObjectId | undefined;
    const engine = new ProjectOrchestrator({ ...defaults,
      replayRejection: async () => ({ status: 'observed', evidence: [{ ref: 'original-test', content: 'Frozen replay.' }] }),
      reviewTicket: async request => {
        if (request.payload.confirmationMode !== 'rejected-diagnosis-review') return defaults.reviewTicket!(request);
        const original = asTicket(await repository.read(disputedTicket().sourceTicketIds[0]!), 'bug');
        const upstream = graph.steps.find(step => step.type === 'REQUIREMENT_ANALYSIS')!;
        const module = graph.steps.find(step => step.type === 'MODULE_TEST')!;
        const waiter = await workflow.openChangeRequest({ changeKind: 'work-correction', creatorActorId: original.creatorActorId,
          sourceTicketIds: [(await workflow.storyForStep(upstream.id)).id], sourceStepId: upstream.id, triggerStepId: verifier.id,
          targetStepId: module.id, propagationStepIds: [module.id],
          contractDelta: { summary: 'Refresh the module report', before: [], after: ['Record the new scope'], affectedArtifacts: module.outputs },
          implementationPlan: ['Refresh the report'], verificationGate: ['Report and tests agree'],
        });
        waitingId = waiter.id;
        const blockers = new TicketBlockerService(repository);
        if (blocker === 'direct') await repository.commit(await blockers.prepare(waiter, original.id, 'defect'));
        const target = graph.steps.find(step => step.id === original.failure.targetStepId)!;
        const duplicate = await workflow.openBug({ creatorActorId: original.creatorActorId, failedStep: verifier, targetStep: target,
          verificationStep: verifier, kind: original.bugKind, severity: original.severity, summary: 'Another report of the same failure',
          message: original.failure.message, category: original.failure.category, code: original.failure.code,
          retryable: original.failure.retryable, switchProvider: original.failure.switchProvider,
          correlationId: waiter.source.correlationId, parentChangeRequestId: waiter.id,
          identity: original.failure.identity, verificationContract: original.verificationContract,
        });
        duplicateId = duplicate.id;
        expect(await registration.register(duplicate.id)).toMatchObject({ state: 'pending', duplicateOfTicketId: original.id });
        if (blocker === 'direct-readded') {
          const current = asTicket(await repository.read(waitingId), 'change-request');
          await blockers.releaseFrom(current, original.id, { resume: false });
          await repository.commit(await blockers.prepare(asTicket(await repository.read(waitingId), 'change-request'), original.id, 'defect'));
        }
        expect(await repository.read(waitingId)).toMatchObject({ blockedByTicketIds: [original.id] });
        return { kind: 'problem-confirmation', decision: 'confirmed', reason: 'The original verification counted the wrong quantity.',
          evidenceRefs: ['replay:original-test'], targetStepId: verifier.id, ticketType: 'bug' };
      },
    }, plan);
    const outcome = await engine.run(graph.phases[0]!.id);
    const source = asTicket(await repository.read(disputedTicket().id), 'change-request');
    const original = asTicket(await repository.read(source.sourceTicketIds[0]!), 'bug');
    const waiter = asTicket(await repository.read(waitingId!), 'change-request');
    const duplicate = asTicket(await repository.read(duplicateId!), 'bug');
    if (blocker !== 'duplicate-only') {
      expect(outcome.stop?.code).toBe('cr_diagnosis_review_unresolved');
      expect(source.state).toBe('rejected');
      expect(duplicate.state).toBe('pending');
      expect(waiter.blockedByTicketIds).toEqual([original.id]);
    } else {
      expect(source, outcome.failureReason).toMatchObject({ state: 'cancelled', rejection: { status: 'withdrawn' } });
      expect(outcome.projectDelivered, outcome.failureReason).toBe(true);
      expect(original.state).toBe('cancelled');
      expect(duplicate).toMatchObject({ state: 'cancelled', duplicateOfTicketId: original.id });
      expect(waiter).toMatchObject({ state: 'closed', blockedByTicketIds: [] });
    }
  });

  it('keeps an earlier accepted hop with changed artifacts under PM review', async () => {
    const { workspace, repository, graph, plan, verifier, runner, disputedTicket } =
      await diagnosisReviewFixture('UNIT_TEST', { emptySourceChange: true });
    const base = options(workspace, repository, runner);
    const engine = new ProjectOrchestrator({ ...base,
      replayRejection: async () => ({ status: 'observed', evidence: [{ ref: 'test', content: 'Frozen replay.' }] }),
      reviewTicket: request => request.payload.confirmationMode === 'rejected-diagnosis-review'
        ? Promise.resolve({ kind: 'problem-confirmation', decision: 'confirmed', reason: 'Original diagnosis was incorrect.',
          evidenceRefs: ['replay:test'], targetStepId: verifier.id, ticketType: 'bug' })
        : base.reviewTicket!(request),
    }, plan);
    const result = await engine.run(graph.phases[0]!.id);
    expect(result.stop?.code).toBe('cr_diagnosis_review_unresolved');
    expect(await repository.read(disputedTicket().id)).toMatchObject({ state: 'rejected' });
    expect(await repository.read(disputedTicket().sourceTicketIds[0]!)).toMatchObject({ state: 'pending' });
  });

  it('reuses a frozen replay after interruption and only reopens after the original verifier rules', async () => {
    const { workspace, repository, graph, plan, target, verifier, candidate, runner, disputedTicket } =
      await diagnosisReviewFixture('UNIT_TEST');
    const phaseId = graph.phases[0]!.id;
    const interruptedReview = new Error('Interrupted after committing the replay receipt');
    const processingResumed = new Error('The fixture reached re-assignment of the reviewed CR');
    const replayRejection = vi.fn<NonNullable<ProjectOrchestratorOptions['replayRejection']>>(async () => ({
      status: 'observed',
      evidence: [{ ref: 'original-test', content: 'Frozen candidate: the original gate still records a product failure.' }],
    }));
    const defaultOptions = options(workspace, repository, runner);
    const reviewRequests: Parameters<NonNullable<ProjectOrchestratorOptions['reviewTicket']>>[0][] = [];
    const reviewTicket: NonNullable<ProjectOrchestratorOptions['reviewTicket']> = async request => {
      if (request.payload.confirmationMode !== 'rejected-diagnosis-review') return defaultOptions.reviewTicket!(request);
      reviewRequests.push(request);
      expect(request.payload.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ ref: 'replay:original-test' })]));
      if (reviewRequests.length === 1) throw interruptedReview;
      return {
        kind: 'problem-confirmation', decision: 'dismissed',
        reason: 'The replay shows that the original diagnosis still holds.',
        evidenceRefs: ['replay:original-test'], targetStepId: null, ticketType: null,
      };
    };
    const canonicalRevisionState = async () => ({ head: candidate, pending: [] });
    const engine = new ProjectOrchestrator({
      ...defaultOptions, canonicalRevisionState, replayRejection, reviewTicket,
    }, plan);

    await expect(engine.run(phaseId)).rejects.toBe(interruptedReview);
    const ticketId = disputedTicket().id;
    const held = asTicket(await repository.read(ticketId), 'change-request');
    expect(held).toMatchObject({ state: 'rejected', attempts: 1 });
    expect(replayRejection).toHaveBeenCalledTimes(1);
    expect(replayRejection.mock.calls[0]![0]).toMatchObject({
      id: held.rejection!.reviewId, candidateIdentity: candidate, sourceTicketId: ticketId, verificationStepId: verifier.id,
    });
    const original = objectsOf(await repository.list({ objectType: 'ticket', projectId: graph.project.id }), 'ticket')
      .find(ticket => ticket.type === 'bug')!;
    expect(reviewRequests[0]!.actor.actorId).toBe(original.reporterActorId);

    const restarted = new DomainObjectRepository(workspace);
    await restarted.load();
    const resumedRunner = {
      initialize: async () => undefined,
      run: vi.fn(async (input: AttemptInput): Promise<AttemptResult> => {
        expect(input).toMatchObject({
          ticket: { id: ticketId, rejection: { ...held.rejection, status: 'resumed' } },
          domainStep: { id: target.id }, mode: 'change-request',
        });
        throw processingResumed;
      }),
    };
    const resumed = new ProjectOrchestrator({
      ...options(workspace, restarted, resumedRunner), canonicalRevisionState, replayRejection, reviewTicket,
    }, plan);

    await expect(resumed.run(phaseId)).rejects.toBe(processingResumed);
    expect(resumedRunner.run).toHaveBeenCalledTimes(1);
    expect(replayRejection).toHaveBeenCalledTimes(1);
    expect(reviewRequests.map(request => request.logicalRequestId)).toEqual([
      reviewRequests[0]!.logicalRequestId, reviewRequests[0]!.logicalRequestId,
    ]);
    const phase = asObject(await restarted.read(phaseId), 'phase');
    expect(phase.problemReviews).toEqual(expect.arrayContaining([expect.objectContaining({
      id: held.rejection!.reviewId, rejection: expect.objectContaining({ status: 'reopened' }),
    })]));
  });

  it('routes a CR diagnosis contradiction from its discoverer back through the original failed gate', async () => {
    const setup = await fixture();
    const calls: string[] = [];
    let failedFunctional = false;
    let reportedContradiction = false;
    const runner = {
      initialize: async () => undefined,
      run: async (input: AttemptInput): Promise<AttemptResult> => {
        calls.push(`${input.domainStep.name}:${input.mode}`);
        if (input.domainStep.type === 'FUNCTIONAL_TEST' && input.mode === 'normal' && !failedFunctional) {
          failedFunctional = true;
          return {
            ok: false,
            reason: 'functional CLI acceptance failed',
            failureLog: 'npm test exit=1 args=tests/functional/cli.test.ts',
            changedFiles: [],
            wikiEntryIds: [],
            testOutcomes: [],
          };
        }
        if (input.domainStep.type === 'FUNCTIONAL_TEST' && input.mode === 'change-request' && !reportedContradiction) {
          reportedContradiction = true;
          return {
            ok: false,
            reason: 'validation defect reported: the CR diagnosis is contradicted by current files',
            failureLog: 'src/cli.ts exists; the functional test calls live HTTP without deterministic fixtures',
            changedFiles: [],
            wikiEntryIds: [],
            testOutcomes: [],
            executor: {
              success: false,
              rounds: 1,
              toolCalls: [],
              validationDefect: 'The CR premise is false; the functional test must isolate live HTTP.',
              metrics: {
                rounds: 1,
                parseFailures: 0,
                repeatedTurns: 0,
                toolFailRatio: 0,
                progressRatio: 1,
                healthScore: 1,
                providers: ['test'],
              },
            },
          };
        }
        return passingAttempt(setup.repository, input.domainStep);
      },
    };
    const engine = new ProjectOrchestrator(options(setup.workspace, setup.repository, runner), setup.plan);
    const result = await engine.run(setup.graph.phases[0]!.id);

    expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
    const tickets = (await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }))
      .filter((ticket) => ticket.objectType === 'ticket');
    const bugs = tickets.filter((ticket) => ticket.type === 'bug');
    const discovered = bugs.find((ticket) => ticket.description.includes('CR premise is false'));
    const requirement = setup.graph.steps.find((step) => step.type === 'REQUIREMENT_ANALYSIS')!;
    const functional = setup.graph.steps.find((step) => step.type === 'FUNCTIONAL_TEST')!;

    expect(bugs).toHaveLength(2);
    expect(discovered?.type).toBe('bug');
    expect(discovered?.type === 'bug' && discovered.failure.failedStepId).toBe(functional.id);
    expect(discovered?.type === 'bug' && discovered.failure.targetStepId).toBe(requirement.id);
    expect(discovered?.type === 'bug' && discovered.failure.category).toBe('contract');
    expect(discovered?.type === 'bug' && discovered.failure.code).toBe(VALIDATION_CONTRACT_DEFECT_CODE);
    expect(discovered?.type === 'bug' && discovered.failure.details?.originFailureCode).toBe('unclassified_execution_failure');
    expect(discovered?.parentTicketId).toBeDefined();
    // The original failure and the diagnosis contradiction each require one repair. A repeated
    // verdict now reopens its canonical resolved Bug instead of creating another corrective chain,
    // so no third debug pass is manufactured solely by Ticket identity churn.
    expect(calls.filter((call) => call === 'P1-S001:debug')).toHaveLength(2);
  });

  // The same shape as the test above, with one field changed: the defect text is rendered by the
  // runtime rather than asserted by the role. That single difference decides who is held to have
  // failed. A live run lost 22 Change Requests to the old answer — a FUNCTIONAL_TEST gate failure
  // discovered at P1-S008 was filed against P1-S002 because P1-S002 happened to start the Change
  // Request chain, and P1-S002 has no write access to the file the failure names.
  it('files a runtime-rendered gate failure against its discoverer, not the CR chain origin', async () => {
    const setup = await fixture();
    let failedFunctional = false;
    let renderedGateFailure = false;
    const runner = {
      initialize: async () => undefined,
      run: async (input: AttemptInput): Promise<AttemptResult> => {
        if (input.domainStep.type === 'FUNCTIONAL_TEST' && input.mode === 'normal' && !failedFunctional) {
          failedFunctional = true;
          return {
            ok: false,
            reason: 'functional CLI acceptance failed',
            failureLog: 'npm test exit=1 args=tests/functional/cli.test.ts',
            changedFiles: [],
            wikiEntryIds: [],
            testOutcomes: [],
          };
        }
        if (input.domainStep.type === 'UNIT_TEST' && input.mode === 'change-request' && !renderedGateFailure) {
          renderedGateFailure = true;
          const rendered = 'UNIT_TEST executable test gate failed:\nCases under test: tests/unit/cli.test.ts';
          return {
            ok: false,
            reason: `validation defect reported: ${rendered}`,
            failureLog: rendered,
            changedFiles: [],
            wikiEntryIds: [],
            testOutcomes: [{
              status: 'failed',
              stepType: 'UNIT_TEST',
              tool: 'run_tests',
              args: ['tests/unit/cli.test.ts'],
              exitCode: 1,
              timedOut: false,
              failedTests: ['tests/unit/cli.test.ts'],
              recordedAt: new Date().toISOString(),
            }],
            executor: {
              success: false,
              rounds: 1,
              toolCalls: [],
              validationDefect: rendered,
              validationDefectSource: 'gate-rendered',
              metrics: {
                rounds: 1,
                parseFailures: 0,
                repeatedTurns: 0,
                toolFailRatio: 0,
                progressRatio: 1,
                healthScore: 1,
                providers: ['test'],
              },
            },
          };
        }
        return passingAttempt(setup.repository, input.domainStep);
      },
    };
    const engine = new ProjectOrchestrator(options(setup.workspace, setup.repository, runner), setup.plan);
    const result = await engine.run(setup.graph.phases[0]!.id);

    expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
    const tickets = (await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }))
      .filter((ticket) => ticket.objectType === 'ticket');
    const code = setup.graph.steps.find((step) => step.type === 'UNIT_TEST')!;
    const functional = setup.graph.steps.find((step) => step.type === 'FUNCTIONAL_TEST')!;
    const discovered = tickets.find((ticket) =>
      ticket.type === 'bug' && ticket.description.includes('UNIT_TEST executable test gate failed'));

    expect(discovered, JSON.stringify(tickets.map((ticket) => ticket.name))).toBeDefined();
    // The Step that ran the gate owns the failure. Attributing it to the chain's origin is what
    // handed the repair to a Step that could not perform it.
    expect(discovered?.type === 'bug' && discovered.failure.failedStepId).toBe(code.id);
    expect(discovered?.type === 'bug' && discovered.failure.failedStepId).not.toBe(functional.id);
  });

  it('dispatches a retained upstream Enhancement before retrying an exhausted functional Story', async () => {
    const setup = await fixture();
    const { workspace, repository, plan, graph } = setup;
    const phase = graph.phases[0]!;
    const stop = new Error('Stopped on the first functional attempt before constructing the legacy state');
    const initial = new ProjectOrchestrator(options(workspace, repository, {
      initialize: async () => undefined,
      run: async (input) => {
        if (input.domainStep.type === 'FUNCTIONAL_TEST') throw stop;
        return passingAttempt(repository, input.domainStep);
      },
    }), plan);
    await expect(initial.run(phase.id)).rejects.toBe(stop);

    const state = new ProjectStateService(repository);
    const workflow = new TicketWorkflow(repository);
    const source = await state.requireStep(graph.steps[7]!.id);
    const target = await state.transitionStep(await state.requireStep(graph.steps[0]!.id), 'reopened');
    const story = await workflow.storyForStep(source.id);
    const assignment = asObject(await repository.read(story.activeAssignmentId!), 'ticket-assignment');
    const oldStory = TicketSchema.parse({ ...story, ...reviseObjectEnvelope(story), maxAttempts: 10, attempts: 10 });
    await repository.update(oldStory);
    const enhancement = await workflow.openEnhancement({
      creatorActorId: assignment.assigneeActorId,
      sourceStep: source, targetStep: target, verificationStep: source,
      kind: 'test-incomplete', finding: 'The paired test assets are incomplete.',
      correlationId: story.source.correlationId,
    });
    await repository.update(TicketSchema.parse({
      ...enhancement, ...reviseObjectEnvelope(enhancement),
      source: { ...enhancement.source, causationId: story.id },
    }));
    const trail = new DomainAuditTrail(repository);
    for (let attempt = 8; attempt <= 10; attempt += 1) {
      await trail.recordLog({
        projectId: graph.project.id, subject: { id: story.id, objectType: 'ticket' },
        level: 'error', message: 'Functional test assets are incomplete.',
        data: { attempt, failureSignature: 'same-asset-failure', toolchainBuildId: xcompilerBuildId(),
          stepContextFingerprint: stepContextFingerprint(source) },
        correlationId: story.source.correlationId,
      });
    }
    const exhausted = await workflow.storyForStep(source.id);
    expect(exhausted).toMatchObject({ attempts: 10, maxAttempts: 10, state: 'in_progress', blockedByTicketIds: [] });
    expect(asObject(await repository.read(assignment.assigneeActorId), 'actor-registration').activeAssignmentIds)
      .toContain(assignment.id);

    const reloaded = new DomainObjectRepository(workspace);
    await reloaded.load();
    const resumed: Array<{ mode: string; stepId: ObjectId }> = [];
    const engine = new ProjectOrchestrator(options(workspace, reloaded, {
      initialize: async () => undefined,
      run: async (input) => {
        resumed.push({ mode: input.mode, stepId: input.domainStep.id });
        if (resumed.length === 1) {
          expect(input.ticket.id).toBe(enhancement.id);
          expect(await reloaded.read(source.id)).toMatchObject({ state: 'pending', pendingReason: 'quality-gap' });
          expect(await reloaded.read(story.id)).toMatchObject({
            state: 'pending', attempts: 10, maxAttempts: 10, activeAssignmentId: assignment.id,
            blockedByTicketIds: [enhancement.id], logIds: exhausted.logIds,
          });
          expect(asObject(await reloaded.read(assignment.assigneeActorId), 'actor-registration').activeAssignmentIds)
            .not.toContain(assignment.id);
        }
        return passingAttempt(reloaded, input.domainStep);
      },
    }), plan);
    const result = await engine.run(phase.id);

    expect(resumed[0], JSON.stringify(result)).toEqual({ mode: 'enhancement', stepId: target.id });
    expect(result.projectDelivered, JSON.stringify({ result, resumed })).toBe(true);
    expect(await reloaded.read(enhancement.id)).toMatchObject({ state: 'closed' });
    expect(await reloaded.read(story.id)).toMatchObject({ state: 'closed', attempts: 10, maxAttempts: 10 });
  });

  // Historical P1 nested-chain shape, now reported by S005: a verifier quality shortfall creates a chain to S008. A Bug raised
  // while that last hop ran started a chain of its own, whose first hop names the hop it was raised inside.
  // The last hop then looked as if it had a next hop, never carried the Enhancement to closure, and the
  // Phase could not be delivered: "active Tickets [ENH-P1-001]".
  it('closes a chain\'s source when a Bug was raised inside the chain\'s last hop', async () => {
    const setup = await fixture();
    const calls: string[] = [];
    let failedQuality = false;
    let failedLastHop = false;
    const runner = {
      initialize: async () => undefined,
      run: async (input: AttemptInput): Promise<AttemptResult> => {
        calls.push(`${input.domainStep.name}:${input.mode}`);
        if (calls.length > 80) throw new Error(`still cycling: ${calls.join(', ')}`);
        if (input.domainStep.type === 'UNIT_TEST' && input.mode === 'normal' && !failedQuality) {
          failedQuality = true;
          const assessment = await failingAssessment(setup.repository, input.domainStep);
          return {
            ok: false, reason: `Quality gate failed: ${assessment.gaps.join('; ')}`, failureLog: assessment.gaps.join('\n'),
            assessment, changedFiles: [], wikiEntryIds: [], testOutcomes: [],
          };
        }
        if (input.domainStep.type === 'FUNCTIONAL_TEST' && input.mode === 'change-request' && !failedLastHop) {
          failedLastHop = true;
          return {
            ok: false, reason: 'functional acceptance failed', failureLog: 'assert None == ""',
            changedFiles: [], wikiEntryIds: [], testOutcomes: [],
          };
        }
        return passingAttempt(setup.repository, input.domainStep);
      },
    };
    const engine = new ProjectOrchestrator(options(setup.workspace, setup.repository, runner), setup.plan);
    const result = await engine.run(setup.graph.phases[0]!.id);

    const tickets = objectsOf(await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }), 'ticket');
    const enhancement = tickets.find((ticket): ticket is TicketOf<'enhancement'> => ticket.type === 'enhancement')!;
    const requests = tickets.filter((ticket): ticket is TicketOf<'change-request'> => ticket.type === 'change-request');
    const functional = setup.graph.steps.find((step) => step.type === 'FUNCTIONAL_TEST')!;
    const lastHop = requests.find((ticket) => ticket.sourceTicketIds.includes(enhancement.id) && ticket.targetStepId === functional.id)!;
    // The shape under test: a chain with other sources begins inside the Enhancement chain's last hop.
    expect(requests.some((ticket) => ticket.parentChangeRequestId === lastHop.id &&
      !ticket.sourceTicketIds.includes(enhancement.id))).toBe(true);
    expect(result.failedStepId, JSON.stringify({ result, calls })).toBeUndefined();
    expect(enhancement.state).toBe('closed');
    expect(result.projectDelivered).toBe(true);
  });

  it('routes a CR quality shortfall through a linked Enhancement instead of a Bug', async () => {
    const setup = await fixture();
    const calls: string[] = [];
    let failedUnit = false;
    let failedCrQuality = false;
    const runner = {
      initialize: async () => undefined,
      run: async (input: AttemptInput): Promise<AttemptResult> => {
        calls.push(`${input.domainStep.name}:${input.mode}`);
        if (input.domainStep.type === 'UNIT_TEST' && input.mode === 'normal' && !failedUnit) {
          failedUnit = true;
          return {
            ok: false,
            reason: 'unit behavior failed',
            failureLog: 'expected item, received undefined',
            changedFiles: [],
            wikiEntryIds: [],
            testOutcomes: [],
          };
        }
        if (
          input.domainStep.type === 'UNIT_TEST' &&
          input.mode === 'change-request' &&
          !failedCrQuality
        ) {
          failedCrQuality = true;
          const assessment = await failingAssessment(setup.repository, input.domainStep);
          return {
            ok: false,
            reason: `Quality gate failed: ${assessment.gaps.join('; ')}`,
            failureLog: assessment.gaps.join('\n'),
            assessment,
            changedFiles: [],
            wikiEntryIds: [],
            testOutcomes: [],
          };
        }
        return passingAttempt(setup.repository, input.domainStep);
      },
    };
    const engine = new ProjectOrchestrator(options(setup.workspace, setup.repository, runner), setup.plan);
    const result = await engine.run(setup.graph.phases[0]!.id);

    expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
    expect(calls).toContain('P1-S004:enhancement');
    const tickets = (await setup.repository.list({ objectType: 'ticket', projectId: setup.graph.project.id }))
      .filter((ticket) => ticket.objectType === 'ticket');
    const bugs = tickets.filter((ticket) => ticket.type === 'bug');
    const enhancements = tickets.filter((ticket) => ticket.type === 'enhancement');
    const requests = tickets.filter((ticket) => ticket.type === 'change-request');
    expect(bugs).toHaveLength(1);
    expect(enhancements).toHaveLength(1);
    expect(enhancements[0]?.state).toBe('closed');
    expect(requests.every((ticket) => ticket.state === 'closed')).toBe(true);

    // The shortfall attaches to the Change Request whose gate rejected it, which is what makes it
    // that CR's own quality debt rather than a defect against the Step's Story.
    expect(requests.some((ticket) => ticket.id === enhancements[0]?.parentTicketId)).toBe(true);

    // Its own Step closes the correction before the parent CR resumes.
    expect(requests.some((ticket) =>
      ticket.type === 'change-request' && ticket.sourceTicketIds.includes(enhancements[0]!.id))).toBe(true);
    expect(calls.filter((call) => call === 'P1-S005:change-request')).toHaveLength(3);
  });
});

  // The merge gate judges the merged result; a Step's own attempt judges its worktree. A gate that
  // says the merged project is broken has discovered a defect, and halting the run left the one
  // finding that most clearly describes a broken project with nowhere to go.
  it('turns a failing merge gate into a Bug instead of halting the run', async () => {
    const setup = await fixture();
    const calls: string[] = [];
    let gateFailures = 0;
    const base = options(setup.workspace, setup.repository, passingRunner(setup.repository, calls));
    const engine = new ProjectOrchestrator({
      ...base,
      integrateTicket: async () => {
        // Only the first delivery is rejected; the repair must be able to land afterwards.
        if (gateFailures > 0) return { status: 'merged' };
        gateFailures += 1;
        return {
          status: 'failed',
          reason: 'merge gate failed for ticket/code',
          failureLog: 'tests: tests exited 1\nsrc/cli.ts is not defined',
        };
      },
    }, setup.plan);
    const outcome = await engine.run(setup.graph.phases[0]!.id);

    const tickets = await setup.repository.list({
      objectType: 'ticket',
      projectId: setup.graph.project.id,
    });
    const bug = tickets.find((ticket) => ticket.objectType === 'ticket' && ticket.type === 'bug');
    expect(bug, tickets.map((t) => (t.objectType === 'ticket' ? `${t.name}:${t.type}` : '')).join(',')).toBeDefined();
    // The gate's own checks are the evidence; PM routes, it does not author the finding.
    expect(JSON.stringify(bug)).toContain('src/cli.ts is not defined');
    expect(outcome.failureReason ?? '').not.toContain('merge gate failed');
  });

  it('stops when the merge gate fails the same way after a repair that changed nothing', async () => {
    const setup = await fixture();
    const calls: string[] = [];
    const events: Array<Record<string, unknown>> = [];
    const code = setup.graph.steps.find((step) => step.type === 'CODE')!;
    let merges = 0;
    const engine = new ProjectOrchestrator({
      ...options(setup.workspace, setup.repository, {
        initialize: async () => undefined,
        run: async (input: AttemptInput): Promise<AttemptResult> => {
          calls.push(`${input.domainStep.name}:${input.mode}`);
          if (calls.length > 40) throw new Error(`still cycling: ${calls.join(', ')}`);
          const attempt = await passingAttempt(setup.repository, input.domainStep);
          return input.domainStep.id === code.id && input.mode !== 'normal' ? { ...attempt, changedFiles: [] } : attempt;
        },
      }),
      audit: { event: async (_kind: string, _message: string, data: Record<string, unknown>) => { events.push(data); } } as never,
      integrateTicket: async (ticketId) => {
        merges += 1;
        if (merges > 20) throw new Error('the merge gate is being rerun after an unchanged repair');
        const ticket = await setup.repository.read(ticketId);
        // The CODE delivery and its repair are refused; what the repair propagates is not under test.
        const refused = ticket.objectType === 'ticket' && (ticket.type === 'bug' ||
          (ticket.type === 'story' && ticket.stepId === code.id));
        return refused
          ? { status: 'failed', reason: 'merge gate failed for ticket/code', failureLog: 'tests: tests exited 1' }
          : { status: 'merged' };
      },
    }, setup.plan);

    const result = await engine.run(setup.graph.phases[0]!.id);
    expect(result.failureReason, JSON.stringify({ result, calls })).toContain(code.name);
    expect(events).toContainEqual(expect.objectContaining({ messageId: 'domain.repair_recurred_unchanged' }));
  });

  it('stops before downstream execution when merge authorization is missing', async () => {
    const setup = await fixture();
    const calls: string[] = [];
    const notes: Array<Record<string, unknown>> = [];
    const base = options(setup.workspace, setup.repository, passingRunner(setup.repository, calls));
    const engine = new ProjectOrchestrator({
      ...base,
      audit: {
        event: async (_kind: string, message: string, fields: Record<string, unknown>) => {
          notes.push({ message, ...fields });
        },
      } as never,
      integrateTicket: async () => ({
        status: 'awaiting-authorization',
        reason: 'this repository already existed when XCompiler was pointed at it',
      }),
    }, setup.plan);
    const outcome = await engine.run(setup.graph.phases[0]!.id);

    expect(outcome.failureReason).toContain('already existed');
    expect(calls).toHaveLength(1);
    const recorded = notes.filter((note) => note.messageId === 'domain.merge_awaiting_authorization');
    expect(recorded.length).toBeGreaterThan(0);
    expect(String(recorded[0]!.reason)).toContain('already existed');
  });

  // A conflict with the mainline is answered in one of two ways. The generation's open owner reruns
  // it on the current mainline — ordinary scheduled work, so the run goes on — or nothing would
  // rerun that work, and the run stops naming the branch and the files.
  describe('a merge that conflicts with the mainline', () => {
    const report = {
      changeSetId: 'cs-1' as ObjectId,
      changeSetName: 'changeset-T1-r2',
      sourceBranch: 'xcompiler/ticket/T1-r2',
      ownerTicketId: 'owner-1' as ObjectId,
      correctiveTicketIds: [],
      files: ['tests/test_parser.py'],
    };
    const superseded = { status: 'superseded' as const, superseded: [report] };
    const conflicted = { status: 'conflicted' as const, reason: 'owner CR-1 is closed', conflict: report };

    type Hook = 'integrateTicket' | 'integratePendingAuthorization' | 'integratePhase';
    async function run(hook: Hook, first: Record<string, unknown>) {
      const setup = await fixture();
      const calls: string[] = [];
      const notes: Array<Record<string, unknown>> = [];
      let integrations = 0;
      const engine = new ProjectOrchestrator({
        ...options(setup.workspace, setup.repository, passingRunner(setup.repository, calls)),
        audit: {
          event: async (_kind: string, message: string, fields: Record<string, unknown>) => {
            notes.push({ message, ...fields });
          },
        } as never,
        finalGate: async () => ({ ok: true, evidence: ['scenario passes'] }),
        [hook]: async () => {
          integrations += 1;
          return integrations === 1 ? first : { status: 'merged' };
        },
      }, setup.plan);
      const result = await engine.run(setup.graph.phases[0]!.id);
      return { result, calls, notes, integrations: () => integrations, steps: setup.graph.steps.length };
    }

    it.each([
      ['after a Ticket delivers', 'integrateTicket'],
      ['for a gate-passed generation at startup', 'integratePendingAuthorization'],
      ['at Phase delivery', 'integratePhase'],
    ] as const)('keeps running when the generation is abandoned for its owner to rerun %s', async (_case, hook) => {
      const { result, calls, notes, integrations, steps } = await run(hook, superseded);

      expect(result.failedStepId, JSON.stringify(result)).toBeUndefined();
      expect(result.projectDelivered).toBe(true);
      expect(calls).toHaveLength(steps);
      expect(notes).toContainEqual(expect.objectContaining({
        messageId: 'domain.merge_generation_superseded',
        sourceBranch: 'xcompiler/ticket/T1-r2',
        files: ['tests/test_parser.py'],
      }));
      // At Phase end the abandoned generation's owner reruns first, so integration is asked again.
      if (hook === 'integratePhase') expect(integrations()).toBe(2);
    });

    it.each([
      ['after a Ticket delivers', 'integrateTicket', 1],
      ['for a gate-passed generation at startup', 'integratePendingAuthorization', 0],
      ['at Phase delivery', 'integratePhase', 'all'],
    ] as const)('stops with the conflict when nothing reruns the work %s', async (_case, hook, executed) => {
      const { result, calls, notes, steps } = await run(hook, conflicted);

      expect(result.stop).toEqual({
        code: 'merge_conflict',
        branch: 'xcompiler/ticket/T1-r2',
        files: ['tests/test_parser.py'],
      });
      expect(result.failureReason).toContain('tests/test_parser.py');
      expect(result.projectDelivered).not.toBe(true);
      expect(calls).toHaveLength(executed === 'all' ? steps : executed);
      expect(notes).toContainEqual(expect.objectContaining({
        messageId: 'domain.merge_conflict',
        reason: 'owner CR-1 is closed',
      }));
    });
  });

// Script the external check in engine tests. Runtime tests exercise the actual audit callback.
function scriptedGate(run: NonNullable<ProjectOrchestratorOptions['finalGate']>): NonNullable<ProjectOrchestratorOptions['finalGate']> {
  return async bug => {
    const result = await run(bug);
    if (!bug) return result;
    const recurring = result.findings?.some(finding => finding.code === bug.failure.code);
    return { ...result, execution: { candidateRevision: 'b'.repeat(40), gateDigest: `sha256:${'a'.repeat(64)}`,
      scenes: [], scenarioFindings: [], originalCheck: { ticketId: bug.id, failureIdentityKey: failureIdentityKey(bug.failure.identity),
        name: bug.failure.code, status: result.ok ? 'passed' : recurring ? 'recurring' : 'unverified' } } };
  };
}

function options(
  workspace: Workspace,
  repository: DomainObjectRepository,
  attemptRunner: ProjectOrchestratorOptions['attemptRunner'],
): ProjectOrchestratorOptions {
  return {
    workspace,
    repository,
    attemptRunner,
    reviewTicket: async input => {
      if (input.payload.kind === 'problem-confirmation') {
        const report = JSON.parse(input.payload.evidence.find(item => item.ref === 'original-finding')!.content);
        const steps = JSON.parse(input.payload.evidence.find(item => item.ref === 'phase-step-contracts')!.content) as Array<{ id: string; type: string }>;
        const targets: Record<string, string> = { code: 'CODE', 'requirement-analysis': 'REQUIREMENT_ANALYSIS', 'high-level-design': 'HIGH_LEVEL_DESIGN', 'detailed-design': 'DETAILED_DESIGN', 'unit-test': 'UNIT_TEST', 'integration-test': 'INTEGRATION_TEST', 'module-test': 'MODULE_TEST', 'functional-test': 'FUNCTIONAL_TEST' };
        return { kind: 'problem-confirmation', decision: 'confirmed', reason: 'Verifier confirmed the supplied evidence', evidenceRefs: ['original-finding'], ticketType: report.category === 'change-request' || report.category === 'dependency' ? 'change-request' : 'bug', targetStepId: steps.find(step => step.type === (targets[report.target] ?? 'FUNCTIONAL_TEST'))!.id as never };
      }
      if (input.payload.kind !== 'ticket-propagation') throw new Error('Stage-verified CRs only request a propagation decision');
      const steps = JSON.parse(input.payload.evidence.find(item => item.ref === 'eligible-downstream-steps')!.content) as Array<{ id: string; outputs: string[] }>;
      const next = steps[0];
      return { kind: 'ticket-propagation', reason: 'Decided the verified change needs a downstream hop', evidenceRefs: [input.payload.subjectId], propagation: next ? { targetStepId: next.id as never, summary: 'Apply the accepted delta', affectedArtifacts: next.outputs, implementationPlan: ['Apply the accepted delta'], verificationGate: ['Own gate passes'] } : null };
    },
    plugins: new PluginHost(),
    git: {
      ensureRepo: async () => undefined,
    } as ProjectOrchestratorOptions['git'],
    sandbox: {} as ProjectOrchestratorOptions['sandbox'],
    router: {} as ProjectOrchestratorOptions['router'],
    audit: { event: async () => undefined } as unknown as ProjectOrchestratorOptions['audit'],
    requestPermission: async () => ({ approved: true }),
  };
}

function passingRunner(repository: DomainObjectRepository, calls: string[]) {
  return {
    initialize: async () => undefined,
    run: async (input: AttemptInput): Promise<AttemptResult> => {
      calls.push(`${input.domainStep.name}:${input.mode}`);
      return passingAttempt(repository, input.domainStep);
    },
  };
}

async function passingAttempt(repository: DomainObjectRepository, step: Step): Promise<AttemptResult> {
  const kpis = await Promise.all(step.kpiIds.map((id) => repository.read(id)));
  const assessment = await new QualityAssessmentService(repository).assessStep({
    step,
    metrics: kpis.flatMap((object) => object.objectType === 'kpi'
      ? [{ metric: object.metric, value: 1 }]
      : []),
    evidence: ['test evidence'],
  });
  return {
    ok: true,
    assessment,
    changedFiles: step.outputs,
    commit: createHash('sha1').update(step.name).digest('hex'),
    solutionPlan: `Complete ${step.name} incrementally.`,
    wikiEntryIds: [],
    // A passing attempt ran this Step's tests and they passed. Reporting no outcomes at all made
    // every simulated repair unverifiable, so no Bug could ever close.
    testOutcomes: [passedTestOutcome(step, testSelectorsFor(step))],
  };
}

/** The selectors a Step's own gate runs: its declared executable test outputs, or its test root. */
function testSelectorsFor(step: Step): string[] {
  const declared = step.outputs.filter((output) => output.startsWith('tests/'));
  return declared.length > 0 ? declared : ['tests/'];
}

async function failingAssessment(repository: DomainObjectRepository, step: Step) {
  const kpis = await Promise.all(step.kpiIds.map((id) => repository.read(id)));
  return new QualityAssessmentService(repository).assessStep({
    step,
    metrics: kpis.flatMap((object, index) => object.objectType === 'kpi'
      ? [{ metric: object.metric, value: index === 0 ? 0 : 1 }]
      : []),
    evidence: ['quality measurement evidence'],
  });
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-domain-engine-'));
  const workspace = new Workspace(root);
  const repository = new DomainObjectRepository(workspace);
  await repository.load();
  const plan = samplePlan();
  const graph = materializeProjectGraph({ draft: plan, topic: 'Build a TS service.', projectName: 'service' });
  await new ProjectGraphPersistenceService(repository).persistGraph(graph);
  return { workspace, repository, plan, graph };
}

async function diagnosisReviewFixture(targetType: Step['type'], { withReceipt = true, emptySourceChange = false, inspectPhaseScript = false, emptyHopChanges = false } = {}) {
  const setup = await fixture();
  const { graph, repository } = setup;
  const verifier = graph.steps.find(step => step.type === 'FUNCTIONAL_TEST')!;
  const target = graph.steps.find(step => step.type === targetType)!;
  const selector = 'tests/functional/contract.test.ts';
  const candidate = 'f'.repeat(40);
  const premise = 'The gate counts message envelopes but the requirement counts records.';
  let failedVerification = false;
  let disputed: ChangeRequestTicket | undefined;
  const runner = {
    initialize: async () => undefined,
    run: async ({ ticket, domainStep: step, mode }: AttemptInput): Promise<AttemptResult> => {
      if (!inspectPhaseScript && !failedVerification && step.id === verifier.id && mode === 'normal') {
        failedVerification = true;
        return {
          ok: false, reason: 'The functional gate rejected the service record.',
          changedFiles: [], wikiEntryIds: [], testOutcomes: [failedTestOutcome(verifier, [selector])],
        };
      }
      if (ticket.type === 'change-request' && step.id === target.id) {
        if (disputed) throw new Error('The scheduler sent the unchanged CR back for ordinary processing');
        const workspaceBinding = {
          kind: 'canonical', relativePath: '.', branch: 'main', revision: candidate,
          reason: 'initial', boundAt: new Date().toISOString(),
        } as const;
        disputed = bindTicketWorkspace(ticket, workspaceBinding);
        await repository.update(disputed, disputed.state);
        const toolCalls = inspectPhaseScript ? [
          { callId: 'local-unit', tool: 'run_tests', ok: true, args: {},
            data: { effectiveArgs: ['tests/unit'], exitCode: 0, timedOut: false } },
          { callId: 'read-inspector', tool: 'read_file', ok: true, args: { path: 'inspect.js' },
            data: { path: 'inspect.js', content: 'return entries.length', bytes: 21 } },
        ] : withReceipt ? [{
          callId: 'count-records', tool: 'run_tests', args: { args: [selector] }, ok: true,
          data: { exitCode: 0, timedOut: false, stdout: '4 records in 5 envelopes' },
        }] : [];
        return {
          ok: false, reason: premise, diagnosisRevision: candidate, workspaceBinding,
          changedFiles: [], wikiEntryIds: [], testOutcomes: [],
          changeRequestDisposition: {
            outcome: 'not-applicable', reasonCategory: 'diagnosis-contradicted', rationale: premise,
            inspectedArtifacts: [...ticket.contractDelta.affectedArtifacts],
            evidence: ['The number of envelopes differs from the number of records.'],
          },
          executor: {
            success: false, rounds: 1, toolCalls,
            validationDefect: premise, validationDefectSource: 'role-asserted',
            metrics: { rounds: 1, parseFailures: 0, repeatedTurns: 0, toolFailRatio: 0, progressRatio: 1, healthScore: 1, providers: ['test'] },
          },
        };
      }
      const result = await passingAttempt(repository, step);
      return ((emptySourceChange && ticket.type === 'bug') || (emptyHopChanges && ticket.type === 'change-request'))
        ? { ...result, changedFiles: [], changes: [] } : result;
    },
  };
  const disputedTicket = () => {
    if (!disputed) throw new Error('Expected the fixture to submit a refutation from its corrective CR');
    return disputed;
  };
  return { ...setup, target, verifier, selector, candidate, runner, disputedTicket };
}

function samplePlan(): Plan {
  const phases = [
    'REQUIREMENT_ANALYSIS', 'HIGH_LEVEL_DESIGN', 'DETAILED_DESIGN', 'CODE',
    'UNIT_TEST', 'INTEGRATION_TEST', 'MODULE_TEST', 'FUNCTIONAL_TEST',
  ] as const;
  return {
    version: PLAN_VERSION, language: 'typescript', intent: 'greenfield', phaseId: 'P1', projectType: 'application',
    requirementDigest: 'Build a service.',
    complexityAssessment: { level: 'simple', rationale: 'one phase', splitRecommended: false, userForcedPhaseSplit: false },
    implementationPhases: [{
      id: 'P1', title: 'Core', objective: 'Deliver core.', status: 'current', scope: ['core'],
      deliverables: ['src/main.ts'], dependsOn: [],
      verificationGate: { summary: 'All gates pass.', checks: ['acceptance'], failurePolicy: 'Open a Bug.' },
    }],
    globalPrompt: 'Implement.', baselineSummary: '', dependencies: [], userAddenda: '', createdAt: new Date().toISOString(),
    steps: phases.map((phase, index) => ({
      id: `S${String(index + 1).padStart(3, '0')}`, iterationId: 'P1', phase,
      title: phase, description: `Execute ${phase}.`, systemPrompt: `Execute ${phase}.`,
      tools: ['read_file'], inputs: [], outputs: [`artifact-${index + 1}`],
      subTasks: index === 6
        ? [{
            id: 'M001',
            title: 'Validate module contract',
            description: 'Run the module-level contract checks.',
            acceptance: 'Module contract passes.',
          }]
        : [],
      dependsOn: index ? [`S${String(index).padStart(3, '0')}`] : [], acceptance: `${phase} passes.`,
      maxAttempts: 4,
    })),
  };
}
