import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PLAN_VERSION, type Plan } from '../src/domain/planning/execution_plan.js';
import { QualityAssessmentService } from '../src/application/execution/quality_assessment_service.js';
import { ProjectGraphPersistenceService } from '../src/application/planning/project_graph_persistence_service.js';
import { TicketWorkflow } from '../src/application/project_management/ticket_workflow.js';
import { ProjectStateService } from '../src/application/project_management/project_state_service.js';
import { ProjectController, type ScheduledWork } from '../src/application/project_management/project_controller.js';
import { workModeFor } from '../src/application/project_management/work_scheduler.js';
import { TicketRegistrationService } from '../src/application/project_management/ticket_registration_service.js';
import { TicketBlockerService } from '../src/application/project_management/ticket_blocker_service.js';
import { TicketLifecycleService } from '../src/application/project_management/ticket_lifecycle_service.js';
import { createObjectId, type ObjectId } from '../src/domain/identity/object_id.js';
import { createObjectEnvelope, reviseObjectEnvelope } from '../src/domain/objects/object_envelope.js';
import { materializeProjectGraph } from '../src/application/planning/project_graph_persistence_service.js';
import { TicketSchema } from '../src/domain/tickets/ticket.js';
import { DomainObjectRepository } from '../src/infrastructure/repository/domain_object_repository.js';
import { Workspace } from '../src/workspace/workspace.js';
import { bugContracts } from './helpers/ticket_fixtures.js';
import { asObject, type TicketOf } from './support/domain_objects.js';
import { DomainAuditTrail } from '../src/application/observability/domain_audit_trail.js';
import { stepContextFingerprint, xcompilerBuildId } from '../src/application/identity/build_identity.js';

describe('PM WorkScheduler', () => {
  it('keeps a source Step delivered until its paired verification closes it', async () => {
    const fixture = await setup();
    for (let index = 0; index < 5; index += 1) {
      const work = await startNext(fixture);
      expect(work.step.name).toBe(`P1-S${String(index + 1).padStart(3, '0')}`);
      await deliverPassing(fixture, work);
    }
    const code = fixture.graph.steps.find((step) => step.type === 'CODE')!;
    const unit = fixture.graph.steps.find((step) => step.type === 'UNIT_TEST')!;
    const detailed = fixture.graph.steps.find((step) => step.type === 'DETAILED_DESIGN')!;
    expect(asObject(await fixture.repository.read(code.id), 'step').state).toBe('closed');
    expect(asObject(await fixture.repository.read(unit.id), 'step').state).toBe('closed');
    expect(asObject(await fixture.repository.read(detailed.id), 'step').state).toBe('delivered');
  });

  it('routes a failed verification to its paired source and resumes the Bug after reload', async () => {
    const fixture = await setup();
    for (let index = 0; index < 4; index += 1) await deliverPassing(fixture, await startNext(fixture));
    const unitWork = await startNext(fixture);
    const creatorActorId = await fixture.registration.discovererActorIdForStep(unitWork.step.id);
    const bug = await fixture.controller.routeFailure({
      creatorActorId,
      failedStepId: unitWork.step.id,
      message: 'expected source, received undefined',
      summary: 'Unit result contract failed.',
      failure: {
        kind: 'execution',
        category: 'test',
        code: 'unit_contract_failed',
        message: 'expected source, received undefined',
        retryable: true,
        switchProvider: false,
      },
      rawEvidenceRef: '.xcompiler/failures/unit.log',
      correlationId: createObjectId(),
      bugKind: 'test-failure',
    });
    const code = fixture.graph.steps.find((step) => step.type === 'CODE')!;
    expect(asObject(await fixture.repository.read(code.id), 'step').state).toBe('reopened');
    expect(asObject(await fixture.repository.read(unitWork.step.id), 'step').state).toBe('pending');

    const repository = new DomainObjectRepository(new Workspace(fixture.root));
    await repository.load();
    const resumed = await new ProjectController(repository).resume(fixture.graph.phases[0]!.id);
    expect(resumed).toMatchObject({ step: { id: code.id }, ticket: { id: bug.id } });
    expect(resumed && workModeFor(resumed.ticket)).toBe('debug');
  });

  it.each([false, true])('offers a delivered Bug to its original verifier (same-Step CR queued: %s)', async (withChangeRequest) => {
    // A Bug parked for its verification is done, not blocked. Leaving it schedulable handed the same
    // Step the same repair again the moment it finished: a live run cycled one Bug through
    // pending → in_progress three times, and the Ticket never propagated because each cycle
    // restarted it before the chain could open.
    const fixture = await setup();
    for (let index = 0; index < 4; index += 1) await deliverPassing(fixture, await startNext(fixture));
    const unitWork = await startNext(fixture);
    const creatorActorId = await fixture.registration.discovererActorIdForStep(unitWork.step.id);
    const bug = await fixture.controller.routeFailure({
      creatorActorId,
      failedStepId: unitWork.step.id,
      message: 'expected source, received undefined',
      summary: 'Unit result contract failed.',
      failure: {
        kind: 'execution',
        category: 'test',
        code: 'unit_contract_failed',
        message: 'expected source, received undefined',
        retryable: true,
        switchProvider: false,
      },
      correlationId: createObjectId(),
      bugKind: 'test-failure',
    });
    const assigned = await fixture.registration.routeAndAssign(bug.id);
    const workflow = new TicketWorkflow(fixture.repository);
    const code = fixture.graph.steps.find((step) => step.type === 'CODE')!;
    const codeStep = await fixture.repository.read(code.id);
    if (codeStep.objectType !== 'step') throw new Error('CODE Step missing');
    const repair = await fixture.controller.start({
      phase: fixture.graph.phases[0]!, step: codeStep, ticket: assigned.ticket,
    });
    const kpis = await Promise.all(codeStep.kpiIds.map((id) => fixture.repository.read(id)));
    const assessment = await new QualityAssessmentService(fixture.repository).assessStep({
      step: codeStep,
      metrics: kpis.flatMap((object) => object.objectType === 'kpi'
        ? [{ metric: object.metric, value: 1 }]
        : []),
    });
    expect(await fixture.controller.completeCorrectiveWithoutPropagation({
      work: repair, qualityAssessmentId: assessment.id, testOutcomes: [],
      sourceChange: { summary: 'Restore the unit contract', entries: [], verification: [] },
      solution: {
        status: 'proposed', approach: 'Restore the unit contract.', rationale: 'Reproduced at the unit gate.',
        changes: [], verification: [], updatedAt: new Date().toISOString(),
      },
    })).toBe(true);

    let requestId: ObjectId | undefined;
    if (withChangeRequest) {
      // The Bug already occupies the sole verifier slot. A separate CR on this Step has no
      // reservation and must remain queued until the reporter has run the existing acceptance.
      await fixture.registration.routeAndAssign(bug.id, { forStepId: unitWork.step.id });
      const source = await workflow.storyForStep(unitWork.step.id);
      const request = await workflow.openChangeRequest({
        changeKind: 'contract-change', creatorActorId, sourceTicketIds: [source.id],
        triggerStepId: unitWork.step.id, sourceStepId: unitWork.step.id, targetStepId: unitWork.step.id,
        propagationStepIds: [unitWork.step.id],
        contractDelta: { summary: 'Clarify a separate verification report', before: ['Old summary'], after: ['New summary'],
          affectedArtifacts: unitWork.step.outputs },
        implementationPlan: ['Update the separate report'], verificationGate: ['The updated report passes'],
      });
      requestId = request.id;
      const waitingBug = asObject(await fixture.repository.read(bug.id), 'ticket');
      await fixture.repository.update(TicketSchema.parse({
        ...waitingBug, ...reviseObjectEnvelope(waitingBug), dependencyTicketIds: [request.id],
      }), waitingBug.state);
      await expect(fixture.controller.resume(fixture.graph.phases[0]!.id)).rejects.toThrow(
        new RegExp(`capacity: ${request.name}.*held by ${bug.name}`),
      );
      const prior = asObject(await fixture.repository.read(bug.id), 'ticket');
      await fixture.repository.update(TicketSchema.parse({
        ...prior, ...reviseObjectEnvelope(prior), dependencyTicketIds: waitingBug.dependencyTicketIds,
      }), prior.state);
    }
    const repository = new DomainObjectRepository(new Workspace(fixture.root));
    await repository.load();
    const controller = new ProjectController(repository);
    const next = await controller.resume(fixture.graph.phases[0]!.id);

    expect(next?.ticket.id).toBe(bug.id);
    expect(next?.step.id).toBe(bug.verificationContract.verificationStepId);
    expect(next && workModeFor(next.ticket)).toBe('verification');
    if (requestId) {
      expect(await repository.read(requestId)).toMatchObject({ attempts: 0, state: 'created', assignmentIds: [] });
      const work = await controller.start(next!);
      const gates = await Promise.all(work.step.kpiIds.map(id => repository.read(id)));
      const proof = await new QualityAssessmentService(repository).assessStep({
        step: work.step, metrics: gates.flatMap(gate => gate.objectType === 'kpi' ? [{ metric: gate.metric, value: 1 }] : []),
      });
      expect(await controller.verifyDeliveredBug({ work, qualityAssessmentId: proof.id, testOutcomes: [{
        status: 'passed', stepType: work.step.type, tool: 'run_tests', args: ['tests/unit.test.ts'],
        exitCode: 0, timedOut: false, failedTests: [], recordedAt: new Date().toISOString(),
      }] })).toBe(true);
      const story = await controller.resume(fixture.graph.phases[0]!.id);
      expect(story?.ticket.id).toBe(unitWork.ticket.id);
      await deliverPassing({ ...fixture, repository, controller }, await controller.start(story!));
      expect((await controller.resume(fixture.graph.phases[0]!.id))?.ticket.id).toBe(requestId);
      expect(await repository.read(requestId)).toMatchObject({ attempts: 0, state: 'created', assignmentIds: [] });
    }
  });

  it('resumes an owned Ticket whose Step is pending before dispatching an earlier created CR', async () => {
    const fixture = await setup();
    for (let index = 0; index < 7; index += 1) {
      await deliverPassing(fixture, await startNext(fixture));
    }
    const functionalWork = await startNext(fixture);
    const activeAssignmentId = functionalWork.ticket.activeAssignmentId;
    expect(activeAssignmentId).toBeDefined();

    const unitStep = fixture.graph.steps.find((step) => step.type === 'UNIT_TEST')!;
    const unitStory = fixture.graph.tickets.find((ticket): ticket is TicketOf<'story'> =>
      ticket.type === 'story' && ticket.stepId === unitStep.id)!;
    const tester = fixture.graph.actors.find((actor) => actor.roleId === 'test-engineer')!;
    const {
      workKind: _workKind,
      verificationTicketId: _verificationTicketId,
      pairedSourceTicketId: _pairedSourceTicketId,
      ...ticketBase
    } = unitStory;
    const earlierRequest = TicketSchema.parse({
      ...ticketBase,
      ...createObjectEnvelope({
        name: 'CR-P1-S005-RECOVERY',
        objectType: 'ticket',
        projectId: unitStory.projectId,
      }),
      type: 'change-request',
      changeKind: 'contract-change',
      creatorActorId: tester.id,
      state: 'created',
      assignmentIds: [],
      activeAssignmentId: undefined,
      attempts: 0,
      solution: undefined,
      resolvedAt: undefined,
      closedAt: undefined,
      sourceTicketIds: [unitStory.id],
      triggerStepId: unitStep.id,
      sourceStepId: unitStep.id,
      targetStepId: unitStep.id,
      propagationStepIds: [unitStep.id],
      contractDelta: {
        summary: 'Re-check the earlier unit contract.',
        before: ['previous contract'],
        after: ['corrected contract'],
        affectedArtifacts: ['tests/unit.test.ts'],
      },
      implementationPlan: ['Apply the corrected unit contract.'],
      verificationGate: ['Unit verification passes.'],
    });
    await fixture.repository.insert(earlierRequest, earlierRequest.state);
    await fixture.registration.register(earlierRequest.id);

    const state = new ProjectStateService(fixture.repository);
    await state.transitionStep(await state.requireStep(unitStep.id), 'reopened');
    await state.moveStepPending(await state.requireStep(functionalWork.step.id), 'defect');

    const resumed = await fixture.controller.resume(fixture.graph.phases[0]!.id);
    expect(resumed).toMatchObject({
      step: { id: functionalWork.step.id },
      ticket: { id: functionalWork.ticket.id },
    });
    expect(resumed && workModeFor(resumed.ticket)).toBe('normal');
    const routed = await fixture.registration.routeAndAssign(resumed!.ticket.id, {
      forStepId: resumed!.step.id,
    });
    expect(routed.assignment.id).toBe(activeAssignmentId);
  });

  it('dispatches a delivered Bug to its reporter while a later corrective CR remains open', async () => {
    const fixture = await setup();
    const { controller, graph, registration, repository } = fixture;
    const phase = graph.phases[0]!;
    for (let index = 0; index < 4; index += 1) await deliverPassing(fixture, await startNext(fixture));
    const unit = await startNext(fixture);
    const integration = graph.steps.find(step => step.type === 'INTEGRATION_TEST')!;
    const bug = await controller.routeFailure({
      creatorActorId: await registration.discovererActorIdForStep(unit.step.id),
      failedStepId: unit.step.id,
      targetStepId: unit.step.id,
      message: 'The unit report omitted the declared boundary case.',
      summary: 'Restore the declared unit boundary case.',
      failure: { kind: 'execution', category: 'test', code: 'unit_contract_failed',
        message: 'Missing boundary case.', retryable: true, switchProvider: false },
      correlationId: createObjectId(),
      bugKind: 'test-failure',
    });
    const seated = await registration.routeAndAssign(bug.id, { forStepId: unit.step.id });
    const repaired = await controller.start({ phase, step: unit.step, ticket: seated.ticket });
    const metrics = await Promise.all(repaired.step.kpiIds.map(id => repository.read(id)));
    const assessment = await new QualityAssessmentService(repository).assessStep({
      step: repaired.step,
      metrics: metrics.flatMap(metric => metric.objectType === 'kpi' ? [{ metric: metric.metric, value: 1 }] : []),
    });
    const state = new ProjectStateService(repository);
    await state.transitionStep(await state.attachQuality(repaired.step, assessment.id), 'delivered');
    const workflow = new TicketWorkflow(repository);
    await workflow.setSolution(bug.id, {
      status: 'proposed', approach: 'Restore the boundary case.', rationale: 'Matched the unit contract.',
      changes: [], verification: [], updatedAt: new Date().toISOString(),
    });
    const request = await workflow.openChangeRequest({
      creatorActorId: bug.reporterActorId!,
      sourceTicketIds: [bug.id],
      triggerStepId: unit.step.id,
      sourceStepId: unit.step.id,
      targetStepId: integration.id,
      propagationStepIds: [integration.id],
      contractDelta: { summary: 'Check the downstream report.', before: [], after: ['Include the boundary case.'],
        affectedArtifacts: integration.outputs },
      implementationPlan: ['Recheck integration reporting.'],
      verificationGate: ['The integration gate passes.'],
    });
    await registration.register(request.id);
    expect(await repository.read(bug.id)).toMatchObject({ changeRequestTicketIds: [request.id] });

    // The lifecycle establishes replay readiness. Model the durable handoff here so this
    // scheduler test isolates how it treats the inherited, still-open backlink.
    const pending = asObject(await repository.read(bug.id), 'ticket');
    if (pending.state === 'pending') await new TicketLifecycleService(repository).transition(pending, 'deliver');
    expect(await repository.read(request.id)).toMatchObject({ state: 'created', attempts: 0 });

    const restarted = new DomainObjectRepository(new Workspace(fixture.root));
    await restarted.load();
    const work = await new ProjectController(restarted).resume(phase.id);
    expect(work).toMatchObject({ ticket: { id: bug.id, state: 'deliver' }, step: { id: unit.step.id } });
    expect(work && workModeFor(work.ticket)).toBe('verification');
  });

  it.each(['ordinary', 'intermediate first pass', 'post-reporter provenance'] as const)('enforces recheck order (%s)', async mode => {
    const fixture = await setup();
    const { controller, graph, registration, repository } = fixture;
    const phase = graph.phases[0]!;
    for (let index = 0; index < 6; index += 1) {
      await deliverPassing(fixture, await startNext(fixture));
    }
    const module = await startNext(fixture);
    const state = new ProjectStateService(repository);
    if (mode === 'post-reporter provenance') await deliverPassing(fixture, module);
    else await state.moveStepPending(module.step, 'defect');

    const design = graph.steps.find(step => step.type === 'DETAILED_DESIGN')!;
    const code = graph.steps.find(step => step.type === 'CODE')!;
    const workflow = new TicketWorkflow(repository);
    const designStory = await workflow.storyForStep(design.id);
    const creatorActorId = await registration.discovererActorIdForStep(design.id);
    const change = await workflow.openChangeRequest({
      changeKind: 'contract-change', creatorActorId,
      sourceTicketIds: [designStory.id], triggerStepId: design.id,
      sourceStepId: design.id, targetStepId: design.id, propagationStepIds: [design.id],
      contractDelta: { summary: 'Clarify the design', before: ['Previous design'], after: ['Updated design'], affectedArtifacts: design.outputs },
      implementationPlan: ['Update the design'], verificationGate: ['Pass the design gate'],
    });
    const finish = async (work: ScheduledWork, summary: string) => {
      const kpis = await Promise.all(work.step.kpiIds.map(id => repository.read(id)));
      const assessment = await new QualityAssessmentService(repository).assessStep({
        step: work.step,
        metrics: kpis.flatMap(kpi => kpi.objectType === 'kpi' ? [{ metric: kpi.metric, value: kpi.target }] : []),
      });
      await expect(controller.completeChangeRequestStep({
        work, qualityAssessmentId: assessment.id, summary, entries: [], commit: 'b'.repeat(40),
      })).resolves.toMatchObject({ closed: true });
    };
    const designWork = await controller.start({
      phase, step: design, ticket: (await registration.routeAndAssign(change.id)).ticket,
    });
    await finish(designWork, 'Verified the design change');
    const delivery = asObject(await repository.read(change.id), 'ticket').deliveries.at(-1)!;
    const recheck = await workflow.openChangeRequest({
      changeKind: 'step-recheck', creatorActorId,
      sourceTicketIds: [change.id], parentChangeRequestId: change.id, triggerStepId: design.id,
      sourceStepId: design.id, targetStepId: code.id, propagationStepIds: [code.id],
      sourceExternalId: `step-recheck:${delivery.requestId}:${code.id}`,
      contractDelta: { summary: 'Recheck implementation against the design', before: [], after: [], affectedArtifacts: [] },
      implementationPlan: ['Verify the implementation against the design'], verificationGate: ['Pass the code gate'],
    });
    await registration.register(recheck.id);

    if (mode === 'post-reporter provenance') {
      const unit = graph.steps[4]!;
      const functional = graph.steps[7]!;
      const reporter = await registration.discovererActorIdForStep(unit.id);
      const bug = await workflow.openBug({
        creatorActorId: reporter, failedStep: unit, targetStep: unit, verificationStep: unit,
        kind: 'test-failure', severity: 'high', message: 'Unit boundary case failed.', summary: 'Fix the unit boundary case.',
        category: 'test', code: 'unit_boundary_failed', retryable: true, switchProvider: false,
        correlationId: createObjectId(), ...bugContracts(unit, unit, unit, { category: 'test', code: 'unit_boundary_failed' }),
      });
      await registration.routeAndAssign(bug.id);
      await workflow.setSolution(bug.id, {
        status: 'proposed', approach: 'Restore the boundary.', rationale: 'Confirmed by the unit gate.',
        changes: [], verification: [], updatedAt: new Date().toISOString(),
      });
      const forward = await workflow.openChangeRequest({
        creatorActorId: reporter, sourceTicketIds: [bug.id], triggerStepId: unit.id,
        sourceStepId: unit.id, targetStepId: functional.id, propagationStepIds: [functional.id],
        contractDelta: { summary: 'Update functional documentation.', before: [], after: [], affectedArtifacts: functional.outputs },
        implementationPlan: ['Update the downstream documentation'], verificationGate: ['Pass functional verification'],
      });
      await registration.register(forward.id);
      const blockers = new TicketBlockerService(repository);
      const block = async (ticketId: ObjectId, blockerId: ObjectId) => repository.commit(
        await blockers.prepare(asObject(await repository.read(ticketId), 'ticket'), blockerId, 'defect'),
      );
      // Model a blocked reporter and earlier recheck. Their wait says nothing about whether
      // the Bug's downstream documentation hop may run out of ordinary stage order.
      await block(recheck.id, bug.id);
      await block(bug.id, recheck.id);
      await expect(controller.resume(phase.id)).rejects.toThrow('has no eligible work');
      expect(await repository.read(forward.id)).toMatchObject({ state: 'created', attempts: 0 });

      await block(recheck.id, forward.id);
      await expect(controller.resume(phase.id)).resolves.toMatchObject({ ticket: { id: forward.id }, step: { id: functional.id } });
      return;
    }

    if (mode === 'intermediate first pass') {
      const unit = graph.steps[4]!;
      const functional = graph.steps[7]!;
      const forward = await workflow.openChangeRequest({ changeKind: 'contract-change', creatorActorId,
        sourceTicketIds: [(await workflow.storyForStep(unit.id)).id], triggerStepId: unit.id,
        sourceStepId: unit.id, targetStepId: functional.id, propagationStepIds: [functional.id],
        contractDelta: { summary: 'Update functional acceptance', before: [], after: [], affectedArtifacts: functional.outputs },
        implementationPlan: ['Update acceptance'], verificationGate: ['Pass functional verification'],
      });
      await registration.register(forward.id);
      const blockers = new TicketBlockerService(repository);
      await repository.commit(await blockers.prepare(asObject(await repository.read(recheck.id), 'ticket'), forward.id, 'dependency'));

      const story = await startNext(fixture);
      expect(story).toMatchObject({ step: { id: module.step.id }, ticket: { id: module.ticket.id } });
      await repository.load();
      expect(await new ProjectController(repository).resume(phase.id)).toMatchObject({ ticket: { id: story.ticket.id } });
      await deliverPassing(fixture, story);
      expect(await controller.resume(phase.id)).toMatchObject({ step: { id: functional.id }, ticket: { id: forward.id } });
      return;
    }

    const next = await controller.resume(phase.id);
    expect(next).toMatchObject({ step: { id: code.id }, ticket: { id: recheck.id } });
    const recheckWork = await controller.start({ ...next!, ticket: (await registration.routeAndAssign(recheck.id)).ticket });
    await finish(recheckWork, 'Passed the code recheck');
    await expect(controller.resume(phase.id)).rejects.toThrow(
      `Required Step recheck ${code.name} through ${recheck.name} has no eligible work (awaiting integration)`,
    );

    const closedRecheck = asObject(await repository.read(recheck.id), 'ticket');
    if (closedRecheck.type !== 'change-request') throw new Error('Expected a recheck CR');
    await workflow.completePropagationReview(recheck.id, closedRecheck.propagationReview!.requestId);
    await expect(controller.resume(phase.id)).resolves.toMatchObject({ ticket: { id: module.ticket.id } });
  });

  it('holds a forward CR even when only a nonadjacent earlier Step is reopened', async () => {
    const fixture = await setup();
    const { controller, graph, registration, repository } = fixture;
    for (const _step of graph.steps) await deliverPassing(fixture, await startNext(fixture));
    const phase = graph.phases[0]!;
    const design = graph.steps.find(step => step.type === 'DETAILED_DESIGN')!;
    const code = graph.steps.find(step => step.type === 'CODE')!;
    const module = graph.steps.find(step => step.type === 'MODULE_TEST')!;
    const workflow = new TicketWorkflow(repository);
    const story = await workflow.storyForStep(design.id);
    const forward = await workflow.openChangeRequest({
      changeKind: 'contract-change', creatorActorId: await registration.discovererActorIdForStep(design.id),
      sourceTicketIds: [story.id], triggerStepId: design.id, sourceStepId: design.id,
      targetStepId: module.id, propagationStepIds: [module.id],
      contractDelta: { summary: 'Review the corrected design', before: [], after: [], affectedArtifacts: module.outputs },
      implementationPlan: ['Verify the module behavior'], verificationGate: ['Pass the module gate'],
    });
    await registration.register(forward.id);
    await expect(controller.next(phase.id)).resolves.toMatchObject({ ticket: { id: forward.id } });

    const state = new ProjectStateService(repository);
    await state.transitionStep(await state.requireStep(code.id), 'reopened');
    await expect(controller.next(phase.id)).resolves.toBeUndefined();
    await expect(controller.resume(phase.id)).resolves.toBeUndefined();
  });

  it('resumes a legacy rejected CR after its replacement attempt is deferred', async () => {
    const fixture = await setup();
    const phase = fixture.graph.phases[0]!;
    const target = fixture.graph.steps[0]!;
    const workflow = new TicketWorkflow(fixture.repository);
    const source = await workflow.storyForStep(target.id);
    const reporter = await fixture.registration.discovererActorIdForStep(target.id);
    const request = await workflow.openChangeRequest({
      changeKind: 'contract-change', creatorActorId: reporter, sourceTicketIds: [source.id],
      triggerStepId: target.id, sourceStepId: target.id, targetStepId: target.id, propagationStepIds: [target.id],
      contractDelta: { summary: 'Clarify the service contract', before: ['Ambiguous output'], after: ['Explicit output'], affectedArtifacts: target.outputs },
      implementationPlan: ['Document the required output'], verificationGate: ['The output is unambiguous'],
    });
    const controller = new ProjectController(fixture.repository);
    const assigned = await fixture.registration.routeAndAssign(request.id);
    const work = await controller.start({ phase, step: target, ticket: assigned.ticket });
    const kpis = await Promise.all(target.kpiIds.map(id => fixture.repository.read(id)));
    const assessment = await new QualityAssessmentService(fixture.repository).assessStep({ step: work.step,
      metrics: kpis.flatMap(kpi => kpi.objectType === 'kpi' ? [{ metric: kpi.metric, value: kpi.target }] : []),
    });
    await workflow.deliverForReview({ ticketId: request.id, stepId: target.id, qualityAssessmentId: assessment.id,
      summary: 'Submitted the first contract revision', entries: [{ path: target.outputs[0]!, operation: 'update' }], commit: 'a'.repeat(40),
    });
    await workflow.recordAcceptance(request.id, assigned.assignment.assigneeActorId, {
      kind: 'ticket-acceptance', decision: 'reject', reason: 'The required output is still ambiguous.',
      evidenceRefs: [request.id], propagation: null,
    });
    await new TicketLifecycleService(fixture.repository).transition(request.id, 'reopened', {
      initiatorActorId: assigned.assignment.assigneeActorId, reasonCode: 'ticket.acceptance_reject',
      reason: 'Recorded a rejection under the legacy policy.',
    });
    const retry = await controller.next(phase.id);
    expect(retry?.ticket.id).toBe(request.id);
    const reassigned = await fixture.registration.routeAndAssign(request.id);
    await controller.deferInfrastructureFailure(await controller.start({ ...retry!, ticket: reassigned.ticket }), 'Service temporarily unavailable');
    const repository = new DomainObjectRepository(new Workspace(fixture.root));
    await repository.load();
    expect(await repository.read(request.id)).toMatchObject({ state: 'pending', pendingReason: 'external-service', attempts: 1,
      applications: [expect.objectContaining({ verificationAssessmentId: assessment.id })],
      acceptanceRecords: [expect.objectContaining({ verdict: expect.objectContaining({ decision: 'reject' }) })],
    });
    const resumed = await new ProjectController(repository).resume(phase.id);
    expect(resumed?.ticket.id).toBe(request.id);
    expect(resumed && workModeFor(resumed.ticket)).toBe('change-request');
  });

  it('materializes a missing CR outcome before considering one recovery attempt', async () => {
    const fixture = await setup();
    const step = fixture.graph.steps.find((candidate) => candidate.type === 'REQUIREMENT_ANALYSIS')!;
    const story = fixture.graph.tickets.find((ticket): ticket is TicketOf<'story'> =>
      ticket.type === 'story' && ticket.stepId === step.id)!;
    const creator = fixture.graph.actors.find((actor) => actor.roleId === 'requirements-analyst')!;
    const {
      workKind: _workKind,
      verificationTicketId: _verificationTicketId,
      pairedSourceTicketId: _pairedSourceTicketId,
      ...ticketBase
    } = story;
    const correlationId = createObjectId();
    const request = TicketSchema.parse({
      ...ticketBase,
      ...createObjectEnvelope({
        name: 'CR-P1-S001-MISSING-OUTCOME',
        objectType: 'ticket',
        projectId: story.projectId,
      }),
      type: 'change-request',
      changeKind: 'contract-change',
      creatorActorId: creator.id,
      state: 'created',
      assignmentIds: [],
      activeAssignmentId: undefined,
      attempts: 1,
      maxAttempts: 1,
      solution: undefined,
      resolvedAt: undefined,
      closedAt: undefined,
      source: { kind: 'runtime', correlationId },
      sourceTicketIds: [story.id],
      triggerStepId: step.id,
      sourceStepId: step.id,
      targetStepId: step.id,
      propagationStepIds: [step.id],
      originFailures: [],
      contractDelta: {
        summary: 'Re-check the accepted requirement contract.',
        before: ['previous contract'],
        after: ['corrected contract'],
        affectedArtifacts: ['docs/01-requirement-analysis.md'],
      },
      implementationPlan: ['Verify the accepted requirement contract.'],
      verificationGate: ['Requirement gate passes.'],
      applications: [],
    });
    await fixture.repository.insert(request, request.state);
    await fixture.registration.register(request.id);
    await new DomainAuditTrail(fixture.repository).recordLog({
      projectId: request.projectId,
      subject: { id: request.id, objectType: 'ticket' },
      level: 'info',
      message: `context assembled for ${step.name}`,
      data: { stepId: step.id, mode: 'change-request', attempt: 1, snapshot: {} },
      correlationId,
    });
    const routed = await fixture.registration.routeAndAssign(request.id, { forStepId: step.id });

    const started = await fixture.controller.start({
      phase: fixture.graph.phases[0]!,
      step,
      ticket: routed.ticket,
    });

    expect(started.ticket.attempts).toBe(2);
    expect(started.ticket.maxAttempts).toBe(2);
    const errorLogs = await Promise.all(started.ticket.logIds.map((id) => fixture.repository.read(id)));
    expect(errorLogs.some((object) =>
      object.objectType === 'log' &&
      object.level === 'error' &&
      (object.data.structuredFailure as { code?: string } | undefined)?.code === 'attempt_outcome_missing'
    )).toBe(true);
  });

  it.each(['bug', 'change-request'] as const)('stops repeated %s failures using the execution Step, not the discovery Step', async (ticketType) => {
    // A live run ended on "same failure recurred 3 times without convergence" and nothing more; which
    // failure it was took a search through the audit log to find.
    const fixture = await setup();
    const step = fixture.graph.steps.find((candidate) => candidate.type === 'REQUIREMENT_ANALYSIS')!;
    const story = fixture.graph.tickets.find((ticket): ticket is TicketOf<'story'> =>
      ticket.type === 'story' && ticket.stepId === step.id)!;
    const creator = fixture.graph.actors.find((actor) => actor.roleId === 'requirements-analyst')!;
    const discovery = fixture.graph.steps.find(candidate => candidate.type === 'FUNCTIONAL_TEST')!;
    const reporter = fixture.graph.actors.find(actor => actor.roleId === 'test-engineer')!;
    const {
      workKind: _workKind,
      verificationTicketId: _verificationTicketId,
      pairedSourceTicketId: _pairedSourceTicketId,
      ...ticketBase
    } = story;
    const correlationId = createObjectId();
    const common = {
      ...ticketBase,
      ...createObjectEnvelope({ name: 'CR-P1-S001-RECURRING', objectType: 'ticket', projectId: story.projectId }),
      stepId: discovery.id, state: 'created',
      assignmentIds: [], activeAssignmentId: undefined, attempts: 3, maxAttempts: 3,
      solution: undefined, resolvedAt: undefined, closedAt: undefined,
      source: { kind: 'runtime', correlationId },
    };
    const request = TicketSchema.parse(ticketType === 'bug' ? {
      ...common, type: 'bug', creatorActorId: reporter.id, reporterActorId: reporter.id,
      bugKind: 'test-failure', severity: 'high',
      verificationContract: bugContracts(discovery, step, discovery, { category: 'test', code: 'test_assets_incomplete' }).verificationContract,
      failure: {
        category: 'test', code: 'test_assets_incomplete', message: 'Original verification failed', summary: 'Original verification failed',
        retryable: true, switchProvider: false,
        failedStepId: discovery.id, failedStepType: discovery.type,
        targetStepId: step.id, targetStepType: step.type,
        verificationStepId: discovery.id, verificationStepType: discovery.type,
        identity: bugContracts(discovery, step, discovery, { category: 'test', code: 'test_assets_incomplete' }).identity,
      },
    } : {
      ...common, type: 'change-request', changeKind: 'contract-change', creatorActorId: creator.id, reporterActorId: creator.id,
      sourceTicketIds: [story.id],
      triggerStepId: step.id, sourceStepId: step.id, targetStepId: step.id, propagationStepIds: [step.id],
      originFailures: [],
      contractDelta: {
        summary: 'Re-check the accepted requirement contract.', before: ['previous contract'],
        after: ['corrected contract'], affectedArtifacts: ['docs/01-requirement-analysis.md'],
      },
      implementationPlan: ['Verify the accepted requirement contract.'],
      verificationGate: ['Requirement gate passes.'], applications: [],
    });
    await fixture.repository.insert(request, request.state);
    await fixture.registration.register(request.id);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await new DomainAuditTrail(fixture.repository).recordLog({
        projectId: request.projectId,
        subject: { id: request.id, objectType: 'ticket' },
        level: 'error',
        message: 'REQUIREMENT_ANALYSIS test assets are incomplete\nPaired source phase: none.',
        data: {
          stepId: step.id, mode: 'change-request', failureSignature: 'recurring-signature',
          structuredFailure: { code: 'test_assets_incomplete' },
          toolchainBuildId: xcompilerBuildId(), stepContextFingerprint: stepContextFingerprint(step),
        },
        correlationId,
      });
    }
    const routed = await fixture.registration.routeAndAssign(request.id, { forStepId: step.id });

    await expect(fixture.controller.start({ phase: fixture.graph.phases[0]!, step, ticket: routed.ticket }))
      .rejects.toThrow(
        'same failure recurred 3 times without convergence — test_assets_incomplete: REQUIREMENT_ANALYSIS test assets are incomplete',
      );
  });

  it('closes a Phase only after all Step and delivery Tickets close', async () => {
    const fixture = await setup();
    for (let index = 0; index < 8; index += 1) await deliverPassing(fixture, await startNext(fixture));
    await expect(fixture.controller.completePhase(fixture.graph.phases[0]!.id))
      .rejects.toThrow(/Phase delivery gate has no passing assessment/u);
    const phase = await fixture.repository.read(fixture.graph.phases[0]!.id);
    if (phase.objectType !== 'phase') throw new Error('expected Phase');
    const assessment = await new QualityAssessmentService(fixture.repository).assessPhase({
      phase,
      passed: true,
      evidence: ['deliverables complete', 'integrated tests pass', 'live scenario passes'],
    });
    await fixture.controller.attachPhaseQuality(phase.id, assessment.id);
    const step = await fixture.repository.read(phase.stepIds.at(-1)!);
    if (step.objectType !== 'step') throw new Error('expected Step');
    const workflow = new TicketWorkflow(fixture.repository);
    const story = await workflow.storyForStep(step.id);
    const actorId = await fixture.registration.discovererActorIdForStep(step.id);
    const deliveryRequestId = createObjectId();
    const now = new Date().toISOString();
    const request = TicketSchema.parse({
      ...createObjectEnvelope({ name: 'CR-P1-099', objectType: 'ticket', projectId: step.projectId, now }),
      type: 'change-request', changeKind: 'contract-change', phaseId: phase.id, state: 'closed',
      creatorActorId: actorId, reporterActorId: actorId, priority: 1, rootTicketId: story.rootTicketId,
      source: { kind: 'runtime', correlationId: createObjectId() }, submittedAt: now, description: 'Verified change',
      sourceTicketIds: [story.id], sourceStepId: step.id, targetStepId: step.id, triggerStepId: step.id,
      propagationStepIds: [step.id], contractDelta: { summary: 'Verified change' },
      implementationPlan: ['Apply the change'], verificationGate: ['Pass the local gate'],
      acceptance: ['Pass the local gate'],
      stageClosure: { deliveryRequestId, reporterActorId: actorId, checkedAt: now },
      propagationReview: { deliveryRequestId, requestId: createObjectId(), actorId },
    });
    if (request.type !== 'change-request') throw new Error('expected CR');
    await fixture.repository.insert(request, request.state);
    await expect(fixture.controller.completePhase(phase.id)).rejects.toThrow('pending CR propagation [CR-P1-099]');
    await fixture.repository.update(TicketSchema.parse({
      ...request, ...reviseObjectEnvelope(request), propagationReview: { ...request.propagationReview!, completedAt: now },
    }), request.state);
    const result = await fixture.controller.completePhase(fixture.graph.phases[0]!.id);
    expect(result.projectDelivered).toBe(true);
    expect(asObject(await fixture.repository.read(fixture.graph.phases[0]!.id), 'phase').state).toBe('closed');
    expect(asObject(await fixture.repository.read(fixture.graph.phases[0]!.epicTicketId), 'ticket').state).toBe('closed');
  });

  // The manifest has to be produced when every Step has closed — so every ChangeSet has merged and
  // the files are final — and before the delivery Ticket closes, so it is part of what is delivered
  // rather than an edit made to a delivered artifact afterwards.
  it('publishes the delivery manifest after the last Step closes and before delivery does', async () => {
    const fixture = await setup();
    const seen: { deliveryState?: string; closedSteps: number }[] = [];
    const controller = new ProjectController(fixture.repository, {
      onStepsClosed: async (phaseId) => {
        const tickets = await new TicketWorkflow(fixture.repository).list();
        const delivery = tickets.find((ticket) =>
          ticket.phaseId === phaseId && ticket.type === 'story' && ticket.workKind === 'delivery');
        seen.push({
          deliveryState: delivery?.state,
          closedSteps: tickets.filter((ticket) =>
            ticket.type === 'story' && ticket.workKind === 'v-model-step' && ticket.state === 'closed').length,
        });
      },
    });
    for (let index = 0; index < 8; index += 1) await deliverPassing(fixture, await startNext(fixture));
    const phase = await fixture.repository.read(fixture.graph.phases[0]!.id);
    if (phase.objectType !== 'phase') throw new Error('expected Phase');
    const assessment = await new QualityAssessmentService(fixture.repository).assessPhase({
      phase,
      passed: true,
      evidence: ['deliverables complete', 'integrated tests pass', 'live scenario passes'],
    });
    await controller.attachPhaseQuality(phase.id, assessment.id);
    await controller.completePhase(phase.id);

    expect(seen).toHaveLength(1);
    // Every V-model Step is closed by then: nothing more will be written.
    expect(seen[0]!.closedSteps).toBe(8);
    // And delivery is still open, so the manifest is part of the delivered record.
    expect(seen[0]!.deliveryState).not.toBe('closed');
  });

  // a validation project P1: delivery closed its delivery Ticket and Epic, then failed writing the Phase. Every
  // later attempt tried to close those Tickets again, and closed -> in_progress is not a transition.
  it('resumes a delivery interrupted after its delivery Ticket and Epic were closed', async () => {
    const fixture = await setup();
    for (let index = 0; index < 8; index += 1) await deliverPassing(fixture, await startNext(fixture));
    const phase = asObject(await fixture.repository.read(fixture.graph.phases[0]!.id), 'phase');
    const assessment = await new QualityAssessmentService(fixture.repository).assessPhase({
      phase,
      passed: true,
      evidence: ['deliverables complete', 'integrated tests pass', 'live scenario passes'],
    });
    await fixture.controller.attachPhaseQuality(phase.id, assessment.id);
    const tickets = await new TicketWorkflow(fixture.repository).list();
    for (const ticket of tickets.filter((candidate) => candidate.phaseId === phase.id &&
      (candidate.id === phase.epicTicketId || (candidate.type === 'story' && candidate.workKind === 'delivery')))) {
      await fixture.repository.update(TicketSchema.parse({ ...ticket, ...reviseObjectEnvelope(ticket), state: 'closed' }), 'closed');
    }

    const result = await fixture.controller.completePhase(phase.id);

    expect(result.projectDelivered).toBe(true);
    expect(asObject(await fixture.repository.read(phase.id), 'phase').state).toBe('closed');
  });

  // A repair queued on a downstream Step is often the one thing able to clear the upstream Step
  // that is holding it. A live Phase stopped with every actor idle for exactly that: a Bug at
  // MODULE_TEST had no blockers and a full attempt budget, and the scheduler never looked at it
  // because HIGH_LEVEL_DESIGN was reopened four Steps earlier.
  it('considers corrective work on a Step whose dependencies are not ready', async () => {
    const fixture = await setup();
    // Everything else is finished, so the Bug is the only work left to find.
    for (let index = 0; index < 8; index += 1) await deliverPassing(fixture, await startNext(fixture));
    const steps = fixture.graph.steps;
    const design = steps.find((step) => step.type === 'HIGH_LEVEL_DESIGN')!;
    const late = steps.find((step) => step.type === 'MODULE_TEST')!;
    // The Step the repair targets — upstream of where it was found, and behind the reopening.
    const repaired = steps.find((step) => step.type === 'DETAILED_DESIGN')!;
    const state = new ProjectStateService(fixture.repository);

    // The upstream Step is reopened, so nothing behind it has ready dependencies.
    await state.transitionStep(await state.requireStep(design.id), 'reopened');

    const bug = await new TicketWorkflow(fixture.repository).openBug({
      creatorActorId: fixture.graph.actors.find((actor) => actor.roleId === 'test-engineer')!.id,
      failedStep: await state.requireStep(late.id),
      targetStep: await state.requireStep(repaired.id),
      verificationStep: await state.requireStep(late.id),
      kind: 'test-failure',
      severity: 'high',
      message: 'the module suite disagrees with the contract',
      summary: 'module contract mismatch',
      category: 'test',
      code: 'module_contract_mismatch',
      retryable: true,
      switchProvider: false,
      correlationId: createObjectId(),
      ...bugContracts(late, repaired, late, {
        category: 'test', code: 'module_contract_mismatch',
      }),
    });
    await new TicketRegistrationService(fixture.repository).routeAndAssign(bug.id);

    const work = await fixture.controller.next(fixture.graph.phases[0]!.id);
    expect(work?.ticket.id).toBe(bug.id);
  });

  it('never updates immutable Checkpoints', async () => {
    const fixture = await setup();
    const work = await startNext(fixture);
    const step = await fixture.repository.read(work.step.id);
    if (step.objectType !== 'step') throw new Error('expected Step');
    const checkpoint = await fixture.repository.read(step.checkpointIds[0]!);
    await expect(fixture.repository.update(checkpoint)).rejects.toThrow(/immutable/u);
  });
});

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-pm-scheduler-'));
  const repository = new DomainObjectRepository(new Workspace(root));
  await repository.load();
  const graph = materializeProjectGraph({
    draft: samplePlan(),
    topic: 'Build a TypeScript service.',
    projectName: 'service',
  });
  await new ProjectGraphPersistenceService(repository).persistGraph(graph);
  const registration = new TicketRegistrationService(repository);
  await registration.registerProjectTickets(graph.project.id);
  return {
    root,
    graph,
    repository,
    registration,
    controller: new ProjectController(repository),
  };
}

async function startNext(fixture: Awaited<ReturnType<typeof setup>>): Promise<ScheduledWork> {
  const work = await fixture.controller.next(fixture.graph.phases[0]!.id);
  if (!work) throw new Error('expected scheduled work');
  const routed = await fixture.registration.routeAndAssign(work.ticket.id);
  return fixture.controller.start({ ...work, ticket: routed.ticket });
}

async function deliverPassing(
  fixture: Awaited<ReturnType<typeof setup>>,
  work: ScheduledWork,
): Promise<void> {
  const kpis = await Promise.all(work.step.kpiIds.map((id) => fixture.repository.read(id)));
  const assessment = await new QualityAssessmentService(fixture.repository).assessStep({
    step: work.step,
    metrics: kpis.flatMap((object) => object.objectType === 'kpi'
      ? [{ metric: object.metric, value: 1 }]
      : []),
  });
  await fixture.controller.deliverNormal(work, assessment.id);
}

function samplePlan(): Plan {
  const phases = [
    'REQUIREMENT_ANALYSIS', 'HIGH_LEVEL_DESIGN', 'DETAILED_DESIGN', 'CODE',
    'UNIT_TEST', 'INTEGRATION_TEST', 'MODULE_TEST', 'FUNCTIONAL_TEST',
  ] as const;
  return {
    version: PLAN_VERSION, language: 'typescript', intent: 'greenfield', phaseId: 'P1', projectType: 'application',
    requirementDigest: 'Build a service.',
    complexityAssessment: { level: 'simple', rationale: 'One phase.', splitRecommended: false, userForcedPhaseSplit: false },
    implementationPhases: [{
      id: 'P1', title: 'Core', objective: 'Deliver core.', status: 'current', scope: ['core'],
      deliverables: ['src/main.ts'], dependsOn: [],
      verificationGate: { summary: 'All gates pass.', checks: ['Acceptance passes.'], failurePolicy: 'Open a Bug.' },
    }],
    globalPrompt: 'Implement.', baselineSummary: '', dependencies: [], userAddenda: '', createdAt: new Date().toISOString(),
    steps: phases.map((phase, index) => ({
      id: `S${String(index + 1).padStart(3, '0')}`, iterationId: 'P1', phase, title: phase,
      description: `Execute ${phase}.`, systemPrompt: `Execute ${phase}.`, tools: ['read_file'],
      inputs: index ? [`artifact-${index}`] : [], outputs: [`artifact-${index + 1}`], subTasks: [],
      dependsOn: index ? [`S${String(index).padStart(3, '0')}`] : [], acceptance: `${phase} passes.`,
      maxAttempts: 3,
    })),
  };
}
