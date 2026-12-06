import type { ObjectId } from '../../domain/identity/object_id.js';
import type { DomainObjectRepositoryPort } from '../../domain/ports/repository.js';
import { STEP_TYPE_ORDER, VERIFICATION_STEP_TYPES, type Step } from '../../domain/steps/step.js';
import { isActiveTicket, isCorrectiveTicket, type BugTicket, type ChangeRequestTicket } from '../../domain/tickets/ticket.js';
import type { DeliveryGateFinding } from '../../domain/quality/delivery_gate.js';
import { developmentBaselineTestAssetPaths, testAssetContext } from '../../domain/quality/test_assets.js';
import { changedTestSupportPaths } from '../execution/execution_context.js';
import type { TicketDelivery } from '../../domain/tickets/ticket_review.js';
import type { ProblemReview } from '../../domain/tickets/ticket_review.js';
import type { TicketReviewPort, TicketReviewPayload } from '../execution/ticket_review_request.js';
import { TicketWorkflow } from './ticket_workflow.js';
import { TicketRegistrationService } from './ticket_registration_service.js';
import { ProjectStateService } from './project_state_service.js';
import { RoleRegistry } from './role_registry.js';
import type { RunStop } from './run_stop.js';

export interface TicketAcceptanceOptions {
  reviewTicket?: TicketReviewPort;
  isRetainedCrCandidateCurrent?: (ticket: ChangeRequestTicket, delivery: TicketDelivery) => Promise<boolean>;
  readReviewArtifacts?: (ticket: ChangeRequestTicket, delivery: TicketDelivery) => Promise<TicketReviewPayload['evidence']>;
  readProblemArtifacts?: (review: ProblemReview, source: ChangeRequestTicket, steps: readonly Step[]) => Promise<TicketReviewPayload['evidence']>;
  retestProblem?: (report: ProblemReview, phaseId: ObjectId) => Promise<TicketReviewPayload['evidence']>;
  replayRejection?: (review: ProblemReview, source: ChangeRequestTicket) => Promise<{
    status: 'observed' | 'unavailable'; evidence: TicketReviewPayload['evidence'];
  }>;
  replayBugGate?: (bug: BugTicket) => Promise<{ passed: boolean; assessmentId: ObjectId; findings: readonly DeliveryGateFinding[]; reason?: string; stop?: RunStop; blockingTicketIds?: readonly ObjectId[] }>;
}

export class TicketAcceptanceService {
  constructor(private readonly repository: DomainObjectRepositoryPort, private readonly options: TicketAcceptanceOptions = {}) {}

  async closeStage(ticketId: ObjectId): Promise<{ status: 'applied' | 'rejected'; closed: boolean }> {
    const state = new ProjectStateService(this.repository);
    const ticket = await state.requireTicket(ticketId);
    if (ticket.type !== 'change-request') throw new Error('Stage closure requires a CR');
    if (ticket.state === 'closed') return { status: 'applied', closed: true };

    const delivery = ticket.deliveries.at(-1);
    const interrupted = ticket.state === 'pending' && ticket.pendingReason === 'interrupted';
    if (!delivery || ticket.blockedByTicketIds.length > 0 || (!interrupted && ticket.state !== 'deliver')) {
      return { status: 'rejected', closed: false };
    }
    if (interrupted && !ticket.stageClosure && !await this.canReuseInterruptedDelivery(ticket, delivery)) {
      return { status: 'rejected', closed: false };
    }

    const step = await state.requireStep(ticket.targetStepId);
    const { actor, reason } = await new RoleRegistry(this.repository).ineligibilityOf(
      delivery.submittedByActorId, { ...ticket, state: 'in_progress' }, step, { ignoreCapacity: true },
    );
    if (actor.projectId !== ticket.projectId || reason) {
      throw new Error('CR delivery must come from an eligible Actor for its target Step');
    }
    const closed = await new TicketWorkflow(this.repository).closeFromStageGate(ticket.id);
    return { status: 'applied', closed: closed.state === 'closed' };
  }

  private async canReuseInterruptedDelivery(ticket: ChangeRequestTicket, delivery: TicketDelivery): Promise<boolean> {
    if (!await this.options.isRetainedCrCandidateCurrent?.(ticket, delivery)) return false;
    for (const id of ticket.logIds) {
      const log = await this.repository.read(id);
      if (log.objectType !== 'log' || log.createdAt < delivery.submittedAt) continue;
      const failure = log.data.structuredFailure;
      if (failure && (typeof failure !== 'object' || !('code' in failure) || failure.code !== 'cr_redelivery_no_progress')) {
        return false;
      }
    }
    return true;
  }

  async propagate(ticketId: ObjectId): Promise<void> {
    const workflow = new TicketWorkflow(this.repository);
    const registration = new TicketRegistrationService(this.repository);
    const state = new ProjectStateService(this.repository);
    const ticket = await state.requireTicket(ticketId);
    if (ticket.type !== 'change-request') throw new Error('Propagation requires a CR');
    const pending = ticket.propagationReview;
    if (ticket.state !== 'closed' || !pending || pending.completedAt) return;
    const delivery = ticket.deliveries.find(entry => entry.requestId === pending.deliveryRequestId);
    if (!delivery) throw new Error('CR propagation has no retained stage delivery');

    const assessment = await this.repository.read(delivery.assessmentId);
    const change = await this.repository.read(delivery.changelistId);
    if (assessment.objectType !== 'quality-assessment' || !assessment.passed || assessment.subject.id !== ticket.targetStepId ||
      change.objectType !== 'changelist' || change.ticketId !== ticket.id || change.stepId !== ticket.targetStepId || change.commit !== delivery.candidateRevision) {
      throw new Error('CR propagation evidence does not match its target and candidate');
    }
    if (ticket.changeKind === 'step-recheck') {
      // The orchestrator reaches this after integrating the gate's candidate. The rest of the
      // forward path is already queued as its own work, so no propagation judgment is needed.
      const step = await state.requireStep(ticket.targetStepId);
      if (VERIFICATION_STEP_TYPES.some(type => type === step.type) && assessment.scope !== 'full-step') {
        throw new Error(`Required Step recheck ${step.name} must have a full passing verification assessment`);
      }
      await workflow.completePropagationReview(ticket.id, pending.requestId);
      return;
    }
    const steps = (await this.repository.list({ objectType: 'step', projectId: ticket.projectId }))
      .filter((object): object is Step => object.objectType === 'step' && object.phaseId === ticket.phaseId)
      .sort((a, b) => STEP_TYPE_ORDER[a.type] - STEP_TYPE_ORDER[b.type]);
    const target = await state.requireStep(ticket.targetStepId);
    const downstream = steps.filter(step => STEP_TYPE_ORDER[step.type] > STEP_TYPE_ORDER[target.type]);
    await this.restoreSkippedLegacyVerification(ticket, target, registration, state, workflow);
    const previous = ticket.acceptanceRecords.find(record =>
      record.requestId === delivery.requestId && record.verdict.decision === 'accept');
    let proposed = previous?.verdict.propagation ?? null;
    if (!previous && downstream.length > 0) {
      if (!this.options.reviewTicket) throw new Error('Independent CR propagation is not configured');
      const actor = await registration.actorById(pending.actorId);
      const payload: TicketReviewPayload = {
        kind: 'ticket-propagation', projectId: ticket.projectId, phaseId: ticket.phaseId, subjectId: ticket.id,
        candidateIdentity: delivery.candidateRevision ?? delivery.changelistId,
        evidence: [
          { ref: ticket.id, content: JSON.stringify({
            name: ticket.name, contractDelta: ticket.contractDelta, implementationPlan: ticket.implementationPlan,
            originFailures: ticket.originFailures.map(failure => ({ identity: failure.identity, summary: failure.summary })),
          }) },
          { ref: assessment.id, content: JSON.stringify(assessment) },
          { ref: change.id, content: JSON.stringify(change) },
          { ref: 'eligible-downstream-steps', content: JSON.stringify(downstream.map(step => ({ id: step.id, type: step.type, outputs: step.outputs, acceptance: step.acceptance }))) },
          ...(await this.options.readReviewArtifacts?.(ticket, delivery) ?? []),
        ],
      };
      const answer = await this.options.reviewTicket({
        logicalRequestId: pending.requestId,
        actor: { actorId: actor.id, role: actor.roleId, roleVersion: actor.roleVersion, modelPool: actor.modelPool },
        payload,
      });
      if (answer.kind !== 'ticket-propagation') throw new Error('Unexpected CR propagation verdict kind');
      if (answer.evidenceRefs.some(ref => !payload.evidence.some(item => item.ref === ref))) {
        throw new Error('CR propagation cited evidence outside its delivery');
      }
      proposed = answer.propagation;
    }
    const proposedIndex = proposed ? downstream.findIndex(step => step.id === proposed.targetStepId) : downstream.length;
    if (proposedIndex < 0) throw new Error('CR propagation proposed a non-downstream target');
    const reporterBugs = proposed ? [] : (await workflow.list()).filter((candidate): candidate is BugTicket =>
      candidate.type === 'bug' && ticket.sourceTicketIds.includes(candidate.id) &&
      (candidate.state === 'deliver' || (candidate.state === 'pending' && candidate.pendingReason === 'change-request')));
    const predecessor = await this.queueStageRechecks(
      workflow, registration, ticket, target, delivery, downstream.slice(0, proposedIndex), reporterBugs,
    );
    if (proposed) {
      const proposedTarget = proposed.targetStepId;
      const child = await workflow.openChangeRequest({
        changeKind: ticket.changeKind === 'dependency' ? 'work-correction' : ticket.changeKind,
        creatorActorId: pending.actorId, sourceTicketIds: ticket.sourceTicketIds,
        triggerStepId: ticket.triggerStepId, sourceStepId: ticket.targetStepId,
        targetStepId: proposedTarget, propagationStepIds: [proposedTarget],
        parentChangeRequestId: ticket.id,
        dependencyTicketIds: predecessor ? [predecessor] : [],
        sourceExternalId: 'reporter-propagation:' + (previous ? delivery.requestId : pending.requestId),
        contractDelta: {
          summary: proposed.summary, before: ticket.contractDelta.before,
          after: [...new Set([...ticket.contractDelta.after, proposed.summary])],
          affectedArtifacts: [...new Set([...ticket.contractDelta.affectedArtifacts, ...proposed.affectedArtifacts])],
        },
        implementationPlan: proposed.implementationPlan, verificationGate: proposed.verificationGate,
      });
      await registration.register(child.id);
      const next = await state.requireStep(child.targetStepId);
      if (child.state !== 'closed' && child.state !== 'cancelled' && (next.state === 'closed' || next.state === 'delivered')) {
        await state.transitionStep(next, 'reopened');
      }
      await workflow.releaseCyclicCorrectiveBlockers(ticket.projectId);
    }
    await workflow.completePropagationReview(ticket.id, pending.requestId);
  }

  /** Fill the missed gates of a legacy delivery, including a partially written recovery queue. */
  async restoreMissingStageRechecks(phaseId: ObjectId, resumeOnly = false): Promise<boolean> {
    const phase = await this.repository.read(phaseId);
    if (phase.objectType !== 'phase' || phase.state !== 'in_progress') return false;
    const steps = (await Promise.all(phase.stepIds.map(id => this.repository.read(id))))
      .filter((object): object is Step => object.objectType === 'step')
      .sort((left, right) => STEP_TYPE_ORDER[left.type] - STEP_TYPE_ORDER[right.type]);
    const workflow = new TicketWorkflow(this.repository);
    const tickets = await workflow.list();
    const resumedParents = new Set(tickets.flatMap(ticket => ticket.type === 'change-request' &&
      ticket.phaseId === phaseId && ticket.restoredStageRecheck ? [ticket.parentChangeRequestId] : []));
    const liveCorrection = tickets.some(ticket => ticket.phaseId === phaseId &&
      isCorrectiveTicket(ticket.type) && isActiveTicket(ticket));
    if (resumeOnly && resumedParents.size === 0) return false;
    for (const [index, source] of steps.entries()) {
      if (!source.qualityAssessmentId || (source.state !== 'delivered' && source.state !== 'closed')) continue;
      const downstream = steps.slice(index + 1);
      const paired = downstream.find(step => step.id === source.pairedStepId);
      const parent = tickets.find((ticket): ticket is ChangeRequestTicket =>
        ticket.type === 'change-request' && ticket.targetStepId === source.id && ticket.state === 'closed' &&
        ticket.propagationReview?.completedAt !== undefined &&
        ticket.deliveries.some(delivery =>
          delivery.requestId === ticket.stageClosure?.deliveryRequestId && delivery.assessmentId === source.qualityAssessmentId));
      if (!parent) continue;
      if (!resumedParents.has(parent.id)) {
        if (resumeOnly || liveCorrection || source.state !== 'delivered' ||
          paired?.state !== 'closed' || !paired.qualityAssessmentId) continue;
        const [sourceGate, pairedGate] = await Promise.all([
          this.repository.read(source.qualityAssessmentId), this.repository.read(paired.qualityAssessmentId),
        ]);
        if (sourceGate.objectType !== 'quality-assessment' || !sourceGate.passed ||
          pairedGate.objectType !== 'quality-assessment' || Date.parse(pairedGate.createdAt) >= Date.parse(sourceGate.createdAt)) continue;
      }
      const plannedSteps = new Set(tickets.flatMap(ticket =>
        ticket.type === 'change-request' && ticket.changeKind === 'step-recheck' &&
          ticket.parentChangeRequestId === parent.id ? [ticket.targetStepId] : []));
      if (!downstream.some(step => step.qualityAssessmentId && !plannedSteps.has(step.id))) continue;
      const delivery = parent.deliveries.find(candidate => candidate.requestId === parent.stageClosure?.deliveryRequestId)!;
      return (await this.queueStageRechecks(
        workflow, new TicketRegistrationService(this.repository), parent, source, delivery, downstream, [], true,
      )) !== undefined;
    }
    return false;
  }

  private async queueStageRechecks(
    workflow: TicketWorkflow,
    registration: TicketRegistrationService,
    parent: ChangeRequestTicket,
    source: Step,
    delivery: TicketDelivery,
    steps: readonly Step[],
    reporterBugs: readonly BugTicket[],
    restoredStageRecheck?: true,
  ): Promise<ObjectId | undefined> {
    let predecessor: ObjectId | undefined;
    const reporterDependencies: ObjectId[] = [];
    for (const step of steps) {
      const bugsHere = reporterBugs.filter(bug => bug.verificationContract.verificationStepId === step.id);
      if (bugsHere.length > 0) {
        // At the end of propagation the original Bug requires this Step's full gate anyway.
        reporterDependencies.push(...bugsHere.map(bug => bug.id));
        continue;
      }
      // A Step with no prior delivery already has its own first-pass Story. Only completed
      // local gates need new work to evaluate the next candidate in sequence.
      if (!step.qualityAssessmentId) continue;
      const recheck = await workflow.openChangeRequest({
        changeKind: 'step-recheck',
        creatorActorId: parent.creatorActorId,
        sourceTicketIds: [parent.id],
        triggerStepId: parent.triggerStepId,
        sourceStepId: source.id,
        targetStepId: step.id,
        propagationStepIds: [step.id],
        parentChangeRequestId: parent.id,
        restoredStageRecheck,
        dependencyTicketIds: predecessor ? [predecessor, ...reporterDependencies] : reporterDependencies,
        sourceExternalId: `step-recheck:${delivery.requestId}:${step.id}`,
        contractDelta: {
          summary: `Recheck ${step.name} after the accepted delivery of ${source.name}.`,
          before: [], after: parent.contractDelta.after, affectedArtifacts: step.outputs,
        },
        implementationPlan: [
          `Inspect the integrated upstream delivery ${delivery.candidateRevision ?? delivery.changelistId}.`,
          'Execute this Step’s own gate. Apply only corrections required in this Step’s existing scope.',
        ],
        verificationGate: step.acceptance,
      });
      await registration.register(recheck.id);
      predecessor = recheck.id;
    }
    return predecessor;
  }

  /** A closed preceding hop may have changed a paired baseline after its verifier last ran. */
  private async restoreSkippedLegacyVerification(
    ticket: ChangeRequestTicket,
    target: Step,
    registration: TicketRegistrationService,
    state: ProjectStateService,
    workflow: TicketWorkflow,
  ): Promise<void> {
    if (!ticket.parentChangeRequestId || !ticket.acceptanceRecords.some(record =>
      record.requestId === ticket.stageClosure?.deliveryRequestId && record.verdict.decision === 'needs-evidence')) return;
    const parent = await state.requireTicket(ticket.parentChangeRequestId);
    if (parent.type !== 'change-request' || parent.state !== 'closed' || parent.changeKind !== 'corrective') return;
    const previous = await state.requireStep(parent.targetStepId);
    if (!previous.pairedStepId) return;
    const paired = await state.requireStep(previous.pairedStepId);
    if (STEP_TYPE_ORDER[paired.type] <= STEP_TYPE_ORDER[previous.type] ||
        STEP_TYPE_ORDER[paired.type] >= STEP_TYPE_ORDER[target.type]) return;
    const parentDelivery = parent.deliveries.at(-1);
    if (!parentDelivery) return;
    const [project, change] = await Promise.all([
      this.repository.read(ticket.projectId),
      this.repository.read(parentDelivery.changelistId),
    ]);
    if (project.objectType !== 'project' || change.objectType !== 'changelist' ||
        change.ticketId !== parent.id || change.commit !== parentDelivery.candidateRevision) return;
    const phase = await state.requirePhase(previous.phaseId);
    const testAssets = testAssetContext(phase.deliveryGate, phase.moduleTestPaths);
    const baseline = developmentBaselineTestAssetPaths(previous, project.language, testAssets);
    const changed = change.entries.map(entry => entry.path);
    const changedCases = baseline.filter(path => changed.includes(path));
    const changedSupport = changedTestSupportPaths(previous, changed, project.language, testAssets);
    const affected = [...new Set([...changedCases, ...changedSupport])];
    if (affected.length === 0) return;
    const cases = changedSupport.length > 0 ? baseline : changedCases;
    const prior = paired.qualityAssessmentId ? await this.repository.read(paired.qualityAssessmentId) : undefined;
    if (prior?.objectType === 'quality-assessment' && prior.passed && prior.createdAt >= change.createdAt && cases.length > 0 &&
        cases.every(path => prior.verificationRuns?.some(run => changedSupport.length > 0
          ? prior.scope === 'full-step' && run.cwd === '.' && run.executedSelectors?.includes(path)
          : run.selectors.includes(path)))) return;

    const existing = (await workflow.list()).find(candidate => candidate.type === 'change-request' &&
      candidate.parentChangeRequestId === parent.id && candidate.targetStepId === paired.id && candidate.state !== 'cancelled');
    const correction = existing ?? await workflow.openChangeRequest({
      changeKind: 'corrective', creatorActorId: parentDelivery.submittedByActorId,
      sourceTicketIds: parent.sourceTicketIds, triggerStepId: parent.triggerStepId,
      sourceStepId: previous.id, targetStepId: paired.id, propagationStepIds: [paired.id],
      parentChangeRequestId: parent.id, sourceExternalId: `paired-verification:${parentDelivery.requestId}:${paired.id}`,
      contractDelta: {
        summary: `Verify the updated baseline owned by ${previous.name} in ${paired.name}.`,
        before: parent.contractDelta.before, after: parent.contractDelta.after, affectedArtifacts: affected,
      },
      implementationPlan: ['Run this Step’s declared tests on the updated candidate and record the result.'],
      verificationGate: [cases.length > 0
        ? `Pass the ${paired.name} gate on the updated baseline: ${cases.join(', ')}.`
        : `Pass the ${paired.name} gate on the updated baseline.`],
    });
    await registration.register(correction.id);
    if (correction.state !== 'closed' && (paired.state === 'closed' || paired.state === 'delivered')) {
      await state.transitionStep(paired, 'reopened');
    }
  }
}
