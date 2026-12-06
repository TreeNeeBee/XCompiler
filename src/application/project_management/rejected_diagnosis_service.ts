import { redactCredentialText } from '../../audit/audit.js';
import { createObjectId, isObjectId, type ObjectId } from '../../domain/identity/object_id.js';
import { reviseObjectEnvelope } from '../../domain/objects/object_envelope.js';
import type { PersistedDomainObject } from '../../domain/objects/persisted.js';
import { PhaseSchema, resolvePhaseDeliveryGate, type Phase } from '../../domain/phases/phase.js';
import type { DomainObjectRepositoryPort } from '../../domain/ports/repository.js';
import type { DeliveryGateFinding, DeliveryGateScene } from '../../domain/quality/delivery_gate.js';
import { testSelectorPath } from '../../domain/tickets/failure_identity.js';
import { DeliveryGateSceneSchema } from '../../domain/quality/delivery_gate.js';
import { failedInspectorSourcePaths, failedPhaseFindingScene, PhaseGateCandidateSchema, phaseGateDigest } from '../../domain/quality/phase_gate_execution.js';
import { STEP_TYPE_ORDER } from '../../domain/steps/step.js';
import { isActiveTicket, workStepId, type BugTicket, type ChangeRequestTicket, type Ticket } from '../../domain/tickets/ticket.js';
import { ProblemConfirmationVerdictSchema, type ProblemReview } from '../../domain/tickets/ticket_review.js';
import type { ExecutionResponseIdentity } from '../execution/execution_turn_request.js';
import type { AttemptResult } from '../execution/attempt_runner.js';
import type { TicketReviewPayload } from '../execution/ticket_review_request.js';
import { createDomainEvent } from '../observability/domain_event_factory.js';
import { ruleEvidenceDigest } from '../../domain/rules/encoding.js';
import { CorrectiveWorkflowService } from './corrective_workflow_service.js';
import type { TicketAcceptanceOptions } from './ticket_acceptance_service.js';
import { TicketLifecycleService } from './ticket_lifecycle_service.js';
import { TicketBlockerService } from './ticket_blocker_service.js';
import { TicketRegistrationService } from './ticket_registration_service.js';
import { TicketWorkflow } from './ticket_workflow.js';
import { ProjectStateService } from './project_state_service.js';

type Evidence = TicketReviewPayload['evidence'];

export function isOpenRejection(review: ProblemReview): boolean {
  return !!review.rejection && review.rejection.status !== 'reopened' && review.rejection.status !== 'withdrawn';
}

export function diagnosisExecutionEvidence(result: Pick<AttemptResult, 'executor' | 'changedFiles'>,
  source: Pick<ChangeRequestTicket, 'originFailures'>, attestedScene?: DeliveryGateScene): Evidence {
  const paths = new Set(source.originFailures.flatMap(failure => failure.identity.testSelectors.map(testSelectorPath)));
  const scenes = source.originFailures.flatMap(failure => {
    const scene = DeliveryGateSceneSchema.safeParse(failure.details?.scene);
    return scene.success ? [scene.data.scenario] : [];
  });
  const inspectorPaths = attestedScene ? failedInspectorSourcePaths(attestedScene) : [];
  return (result.executor?.toolCalls ?? []).flatMap(call => {
    if (!call.callId || call.executionStatus) return [];
    if (call.tool === 'read_file') {
      const data = call.data;
      if (!call.ok || !data || typeof data !== 'object' || !('path' in data) || typeof data.path !== 'string' ||
        data.path !== call.args?.path || !inspectorPaths.includes(data.path) || result.changedFiles.includes(data.path) ||
        !('bytes' in data) || typeof data.bytes !== 'number' || data.bytes <= 0 ||
        !('content' in data) || typeof data.content !== 'string' || !data.content.trim()) return [];
      return [{ ref: `inspection-source:${call.callId}`, content: redactCredentialText(JSON.stringify(data)) }];
    }
    if ((call.tool !== 'run_tests' && call.tool !== 'run_program') ||
      !call.data || typeof call.data !== 'object' || !('exitCode' in call.data) ||
      typeof call.data.exitCode !== 'number' || ![0, 1].includes(call.data.exitCode) ||
      !('timedOut' in call.data) || call.data.timedOut !== false) return [];
    const args = 'effectiveArgs' in call.data ? call.data.effectiveArgs : call.args?.args;
    if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string')) return [];
    const matched = args.some(arg => paths.has(testSelectorPath(arg))) || scenes.some(scene =>
      [scene.execution, ...(scene.inspect ?? [])].some(command => {
        if (!command) return false;
        const actual = args[0] === command.command ? args.slice(1) : args;
        if (!actual.length || actual.length !== command.args.length) return false;
        const changed = command.args.flatMap((arg, index) => actual[index] === arg ? [] : [index]);
        if (changed.length === 0) return true;
        const [index] = changed;
        return changed.length === 1 && index !== undefined && index > 0 && command.args[index - 1]!.startsWith('--') &&
          !command.args[index]!.startsWith('-') && !actual[index]!.startsWith('-');
      }));
    if (!matched) return [];
    return [{ ref: `tool:${call.callId}`, content: redactCredentialText(JSON.stringify({
      tool: call.tool, args: call.args, summary: call.summary, result: call.data,
    })) }];
  });
}

export class RejectedDiagnosisService {
  private readonly registration: TicketRegistrationService;
  private readonly corrective: CorrectiveWorkflowService;
  private readonly lifecycle: TicketLifecycleService;

  constructor(private readonly repository: DomainObjectRepositoryPort, private readonly options: TicketAcceptanceOptions) {
    this.registration = new TicketRegistrationService(repository);
    this.corrective = new CorrectiveWorkflowService(repository, options);
    this.lifecycle = new TicketLifecycleService(repository);
  }

  async submit(input: {
    phaseId: ObjectId; sourceTicketId: ObjectId; stepId: ObjectId;
    candidateRevision?: string; diagnosisResponse?: ExecutionResponseIdentity; report: DeliveryGateFinding;
    result: Pick<AttemptResult, 'executor' | 'changedFiles'>;
  }): Promise<boolean> {
    const { phase, pmActorId } = await this.activePhase(input.phaseId);
    const source = await this.requireSource(phase, input.sourceTicketId);
    const previous = phase.problemReviews.find(review => review.sourceTicketId === source.id && isOpenRejection(review));
    if (previous) return true;
    if (source.state !== 'in_progress' || source.targetStepId !== input.stepId || !input.candidateRevision ||
      !PhaseGateCandidateSchema.safeParse(input.candidateRevision).success || source.workspaceBinding?.revision !== input.candidateRevision) return false;

    const originalFailureDigest = ruleEvidenceDigest(source.originFailures.map(failure => failure.identity));
    const failureGate = source.originFailures.find(failure => failure.details?.reportOrigin === 'phase-delivery-gate');
    const failedAssessmentId = isObjectId(failureGate?.details?.phaseGateAssessmentId) ? failureGate.details.phaseGateAssessmentId : undefined;
    const failedAssessment = failedAssessmentId ? await this.repository.read(failedAssessmentId) : undefined;
    const execution = failedAssessment?.objectType === 'quality-assessment' && !failedAssessment.passed &&
      failedAssessment.projectId === phase.projectId && failedAssessment.subject.objectType === 'phase' &&
      failedAssessment.subject.id === phase.id && failedAssessment.findings.some(finding => finding.code === failureGate?.code)
      ? failedAssessment.phaseGateExecution : undefined;
    const scene = execution && failureGate && source.originFailures.length === 1 ? failedPhaseFindingScene(execution, failureGate.code) : undefined;
    const evidence = diagnosisExecutionEvidence(input.result, source, scene);
    if (!evidence.length) return false;
    const gateDigest = failureGate ? execution?.gateDigest ?? phaseGateDigest(resolvePhaseDeliveryGate(phase)) : undefined;
    // One logical rejection of this executable basis. Supplementary evidence belongs to the same review.
    if (phase.problemReviews.some(review => review.sourceTicketId === source.id && review.candidateIdentity === input.candidateRevision &&
      review.rejection?.originalFailureDigest === originalFailureDigest && review.rejection.gateDigest === gateDigest)) return false;

    const verificationIds = new Set(source.originFailures.map(failure => failure.verificationStepId));
    const [verificationStepId] = verificationIds;
    if (verificationIds.size !== 1 || !verificationStepId) return false;
    const verification = await this.repository.read(verificationStepId);
    if (verification.objectType !== 'step' || verification.phaseId !== phase.id ||
      STEP_TYPE_ORDER[verification.type] < STEP_TYPE_ORDER.UNIT_TEST) return false;
    const originalBugs = await this.originalBugs(source);
    const reporters = new Set(originalBugs.filter(bug => bug.verificationContract.verificationStepId === verification.id)
      .map(bug => bug.reporterActorId));
    const [reporterActorId] = reporters;
    if (reporters.size !== 1 || !reporterActorId) return false;
    await this.registration.actorById(reporterActorId);
    const submittedByActorId = await this.registration.ownerActorId(source.id);
    const originalReview = phase.problemReviews.find(item => item.ticketIds?.some(id => originalBugs.some(bug => bug.id === id)));
    const review: ProblemReview = {
      id: createObjectId(), origin: 'change-request-contradiction', candidateIdentity: input.candidateRevision,
      report: input.report, reporterActorId, verificationStepId, correlationId: source.source.correlationId,
      sourceTicketId: source.id, workspaceBinding: source.workspaceBinding, phaseGateAssessmentId: failedAssessmentId,
      rejection: { status: 'queued', sourceRevision: source.revision, submittedByActorId, submittingStepId: input.stepId,
        submittedChanges: input.result.changedFiles,
        originalFailureDigest, gateDigest, gateFindingCode: failureGate?.code,
        gateScenarioName: scene?.scenario.name, replayRefs: [] },
      rounds: [{ requestId: createObjectId(), evidence: [
        ...(originalReview ? [{ ref: 'original-diagnosis-review', content: JSON.stringify({
          reviewId: originalReview.id, actorId: originalReview.reporterActorId, requestId: originalReview.rounds.at(-1)?.requestId,
        }) }] : []),
        ...(input.diagnosisResponse ? [{ ref: 'submitting-model-response', content: JSON.stringify(input.diagnosisResponse) }] : []),
        { ref: 'original-failure', content: redactCredentialText(JSON.stringify(source.originFailures)) },
        { ref: 'contradiction', content: JSON.stringify(input.report) },
        ...(scene && execution ? [{ ref: 'original-phase-inspection', content: redactCredentialText(JSON.stringify({
          assessmentId: failedAssessmentId, candidateRevision: execution.candidateRevision, gateDigest, scene,
        })) }] : []),
        ...evidence,
      ] }],
    };
    const transition = await this.lifecycle.prepareTransition(source, 'rejected', {
      initiatorActorId: pmActorId, rejection: { action: 'reject', reviewId: review.id },
      reasonCode: 'ticket.diagnosis_contradicted', evidenceRefs: [review.id],
    });
    const handoff = await this.corrective.prepareRejectedChangeRequestHandoff(source);
    await this.save(phase, review, 'submitted', [...transition.objects, ...handoff]);
    return true;
  }

  async resume(phaseId: ObjectId): Promise<boolean> {
    const phase = await this.repository.read(phaseId);
    if (phase.objectType !== 'phase' || phase.state !== 'in_progress') return false;
    let processed = false;
    for (const review of phase.problemReviews) {
      const status = review.rejection?.status;
      if (status === 'queued' || (status === 'awaiting-gate-correction' && matchingGateCorrection(phase, review))) {
        await this.review(phaseId, review.id);
        processed = true;
      }
    }
    return processed;
  }

  async checkSupplement(phaseId: ObjectId, reviewId: string): Promise<ProblemReview> {
    const { phase } = await this.activePhase(phaseId);
    const record = phase.problemReviews.find(review => review.id === reviewId);
    const authorized = record?.rejection?.status === 'queued' && !!record.rounds[1]?.investigation;
    if (!record?.sourceTicketId || (!authorized && (record.rejection?.status !== 'needs-evidence' || record.rounds.length !== 1))) {
      throw new Error('Rejected diagnosis is not waiting for its one supplemental evidence round');
    }
    await this.requireParkedSource(phase, record);
    return record;
  }

  async supplement(phaseId: ObjectId, reviewId: string): Promise<void> {
    const record = await this.checkSupplement(phaseId, reviewId);
    if (record.rounds.length === 2) return;
    const { phase } = await this.activePhase(phaseId);
    const next: ProblemReview = { ...record, rejection: { ...record.rejection!, status: 'queued', replayRefs: [], reason: undefined },
      rounds: [...record.rounds, { requestId: createObjectId(), investigation: { requestId: createObjectId() },
        evidence: [...record.rounds[0]!.evidence.filter(item => !item.ref.startsWith('replay:')),
          { ref: 'pm-evidence-request', content: record.rejection!.reason ?? 'Investigate the disputed diagnosis.' }] }] };
    await this.save(phase, next, 'supplement-requested');
  }

  private async review(phaseId: ObjectId, reviewId: ObjectId): Promise<void> {
    let { phase, pmActorId } = await this.activePhase(phaseId);
    let record = phase.problemReviews.find(item => item.id === reviewId)!;
    let rejection = record.rejection!;
    const source = await this.requireParkedSource(phase, record);
    const verification = await this.repository.read(record.verificationStepId);
    const reporter = await this.registration.actorById(record.reporterActorId);
    const originalBugs = await this.originalBugs(source);
    if (verification.objectType !== 'step' || verification.phaseId !== phase.id || reporter.projectId !== phase.projectId ||
      !originalBugs.some(bug => bug.reporterActorId === reporter.id && bug.verificationContract.verificationStepId === verification.id) ||
      ruleEvidenceDigest(source.originFailures.map(failure => failure.identity)) !== rejection.originalFailureDigest) {
      await this.defer(phase, record, 'Original failure or verification ownership has changed.');
      return;
    }

    let round = record.rounds.at(-1)!;
    if (!rejection.replayRefs.length) {
      const replay = await this.options.replayRejection?.(record, source);
      if (replay?.status !== 'observed' || !replay.evidence.length) {
        await this.defer(phase, record, 'PM requires replay evidence from the original gate or test scope.', replay?.evidence);
        return;
      }
      const evidence = replay.evidence.map(item => ({ ref: `replay:${item.ref}`, content: redactCredentialText(item.content) }));
      const replayRefs = [...new Set(evidence.map(item => item.ref))];
      const artifacts = await this.options.readProblemArtifacts?.(record, source, [verification]) ?? [];
      round = { ...round, evidence: [...round.evidence, ...evidence, ...artifacts,
        { ref: 'verification-step', content: JSON.stringify({ id: verification.id, type: verification.type, acceptance: verification.acceptance }) }] };
      rejection = { ...rejection, replayRefs };
      record = { ...record, rejection, rounds: [...record.rounds.slice(0, -1), round] };
      await this.save(phase, record, 'replay-observed');
      ({ phase, pmActorId } = await this.activePhase(phaseId));
    }

    if (round.investigation && !round.investigation.verdict) {
      const investigator = await this.registration.actorById(rejection.submittedByActorId);
      if (!this.options.reviewTicket || investigator.projectId !== phase.projectId) {
        await this.defer(phase, record, 'The assigned investigator is unavailable.');
        return;
      }
      const verdict = ProblemConfirmationVerdictSchema.parse(await this.options.reviewTicket({
        logicalRequestId: round.investigation.requestId,
        actor: { actorId: investigator.id, role: investigator.roleId, roleVersion: investigator.roleVersion, modelPool: investigator.modelPool },
        payload: { kind: 'problem-confirmation', confirmationMode: 'rejected-diagnosis-investigation', projectId: phase.projectId,
          phaseId, subjectId: record.id, candidateIdentity: record.candidateIdentity, evidence: round.evidence },
      }));
      if (verdict.evidenceRefs.some(ref => !round.evidence.some(item => item.ref === ref))) {
        throw new Error('The investigator cited evidence outside the current review.');
      }
      round = { ...round, investigation: { ...round.investigation, verdict },
        evidence: [...round.evidence, { ref: 'investigation', content: redactCredentialText(JSON.stringify(verdict)) }] };
      record = { ...record, rounds: [...record.rounds.slice(0, -1), round] };
      await this.save(phase, record, 'investigator-returned');
      ({ phase, pmActorId } = await this.activePhase(phaseId));
    }

    if (!round.verdict) {
      if (!this.options.reviewTicket) {
        await this.defer(phase, record, 'Verification Actor review is unavailable.');
        return;
      }
      const verdict = ProblemConfirmationVerdictSchema.parse(await this.options.reviewTicket({
        logicalRequestId: round.requestId,
        actor: { actorId: reporter.id, role: reporter.roleId, roleVersion: reporter.roleVersion, modelPool: reporter.modelPool },
        payload: { kind: 'problem-confirmation', confirmationMode: 'rejected-diagnosis-review', projectId: phase.projectId,
          phaseId, subjectId: record.id, candidateIdentity: record.candidateIdentity, evidence: round.evidence },
      }));
      round = { ...round, verdict };
      record = { ...record, rounds: [...record.rounds.slice(0, -1), round] };
      await this.save(phase, record, 'verdict-recorded');
      ({ phase, pmActorId } = await this.activePhase(phaseId));
    }

    const verdict = round.verdict!;
    if (verdict.decision === 'needs-evidence' ||
      verdict.evidenceRefs.some(ref => !round.evidence.some(item => item.ref === ref)) ||
      !verdict.evidenceRefs.some(ref => rejection.replayRefs.includes(ref)) ||
      (verdict.decision === 'confirmed' && (verdict.ticketType !== 'bug' || verdict.targetStepId !== verification.id))) {
      await this.defer(phase, record, verdict.reason);
      return;
    }
    if (verdict.decision === 'dismissed') {
      const transition = await this.lifecycle.prepareTransition(source, 'reopened', { initiatorActorId: pmActorId,
        rejection: { action: 'resume', reviewId }, reasonCode: 'ticket.original_diagnosis_confirmed',
        reason: redactCredentialText(verdict.reason), evidenceRefs: [reviewId] });
      await this.save(phase, { ...record, rejection: { ...rejection, status: 'reopened' } }, 'reopened', transition.objects);
      await this.corrective.activateChangeRequest(source.id);
      return;
    }
    if (rejection.gateDigest && !matchingGateCorrection(phase, record)) {
      await this.save(phase, { ...record, rejection: { ...rejection, status: 'awaiting-gate-correction',
        reason: 'The original Phase gate requires an approved correction.' } }, 'awaiting-gate-correction');
      return;
    }
    await this.withdraw(phase, pmActorId, source, record, originalBugs);
  }

  private async withdraw(phase: Phase, pmActorId: ObjectId, source: ChangeRequestTicket, record: ProblemReview, bugs: BugTicket[]) {
    const [reviewedBug] = bugs;
    const tickets = (await this.repository.list({ objectType: 'ticket', projectId: phase.projectId }))
      .filter((ticket): ticket is Ticket => ticket.objectType === 'ticket' && ticket.phaseId === phase.id);
    const bug = tickets.find((ticket): ticket is BugTicket => ticket.type === 'bug' && ticket.id === reviewedBug?.id &&
      ticket.reporterActorId === reviewedBug.reporterActorId);
    const chain = bug && await this.exclusiveChain(source, bug);
    if (!bug || source.sourceTicketIds.length !== 1 || bug.state !== 'pending' || bug.pendingReason !== 'change-request' ||
      !chain ||
      ruleEvidenceDigest(source.originFailures.map(failure => failure.identity)) !== ruleEvidenceDigest([bug.failure.identity])) {
      await this.defer(phase, record, 'Withdrawal requires a single source Bug in PM custody with the same failure and a link to this CR.');
      return;
    }
    const changes = await Promise.all([bug, ...chain].flatMap(ticket => ticket.changelistIds.map(async id => {
      const change = await this.repository.read(id);
      return change.objectType !== 'changelist' || change.ticketId !== ticket.id || change.entries.length > 0;
    })));
    if (source.applications.length || source.deliveries.length || source.propagationReview || record.rejection?.submittedChanges?.length ||
      changes.some(Boolean)) {
      await this.defer(phase, record, `Review the recorded changes and delivery of ${source.name} and ${bug.name} before withdrawal.`);
      return;
    }
    const blockers = new TicketBlockerService(this.repository);
    const duplicateWaiters = await blockers.duplicateReportingWaiters(bug, tickets);
    const activeRelations = tickets.filter(ticket => isActiveTicket(ticket) && ticket.id !== source.id && ticket.id !== bug.id &&
      (ticket.parentTicketId === source.id || ticket.parentTicketId === bug.id || ticket.blockedByTicketIds.includes(source.id) ||
        (ticket.type !== 'story' && ticket.blockedByTicketIds.includes(bug.id) && !duplicateWaiters.has(ticket.id)) ||
        (ticket.type === 'change-request' && ticket.sourceTicketIds.includes(bug.id))));
    if (activeRelations.length > 0) {
      await this.defer(phase, record, `Resolve the related work before withdrawal: ${activeRelations.map(ticket => ticket.name).join(', ')}.`);
      return;
    }
    const withdrawal = {
      initiatorActorId: pmActorId, rejection: { action: 'withdraw' as const, reviewId: record.id },
      reasonCode: 'ticket.diagnosis_invalidated', evidenceRefs: [record.id],
    };
    const [cancelledSource, cancelledBug] = await Promise.all([
      this.lifecycle.prepareTransition(source, 'cancelled', withdrawal),
      this.lifecycle.prepareTransition(bug, 'cancelled', withdrawal),
    ]);
    const waiters = tickets.filter(ticket => isActiveTicket(ticket) && ticket.blockedByTicketIds.includes(bug.id) &&
      (ticket.type === 'story' || duplicateWaiters.has(ticket.id)));
    const release = await Promise.all(waiters.map(ticket => blockers.prepareReleaseFrom(ticket, bug.id, { resume: false })));
    const state = new ProjectStateService(this.repository);
    const restored: PersistedDomainObject[] = [];
    const touchedSteps = new Set([bug.failure.targetStepId, bug.verificationContract.verificationStepId, ...chain.map(hop => hop.targetStepId)]);
    for (const id of touchedSteps) {
      const step = await state.requireStep(id);
      const story = tickets.find(ticket => ticket.type === 'story' && ticket.workKind === 'v-model-step' && ticket.stepId === id);
      if (!story || (story.state !== 'closed' && story.state !== 'resolved') || step.state === 'closed' ||
        step.state === 'created' || (step.state === 'pending' && step.pendingReason !== 'manual-review' && step.pendingReason !== 'defect') ||
        story.blockedByTicketIds.some(blocker => blocker !== bug.id && blocker !== source.id) ||
        tickets.some(ticket => ticket.id !== bug.id && ticket.id !== source.id && ticket.duplicateOfTicketId !== bug.id && isActiveTicket(ticket) &&
          (ticket.type === 'bug' || ticket.type === 'change-request' || ticket.type === 'enhancement') && workStepId(ticket) === id)) continue;
      restored.push(...await state.prepareRestoreAcceptedStep(step, story.state === 'closed' ? 'closed' : 'delivered'));
    }
    await this.save(phase, { ...record, rejection: { ...record.rejection!, status: 'withdrawn' } },
      'withdrawn', [...cancelledSource.objects, ...cancelledBug.objects, ...release.flat(), ...restored]);
    await new TicketWorkflow(this.repository).reconcileTerminalBugDuplicates(cancelledBug.ticket);
  }

  private async exclusiveChain(request: ChangeRequestTicket, bug: BugTicket): Promise<ChangeRequestTicket[] | undefined> {
    let hop = request;
    const visited = new Map<ObjectId, ChangeRequestTicket>();
    while (!visited.has(hop.id) && hop.phaseId === bug.phaseId &&
      hop.sourceTicketIds.length === 1 && hop.sourceTicketIds[0] === bug.id) {
      visited.set(hop.id, hop);
      if (!hop.parentChangeRequestId) return bug.changeRequestTicketIds.includes(hop.id) ? [...visited.values()] : undefined;
      const prior = await this.repository.read(hop.parentChangeRequestId);
      if (prior.objectType !== 'ticket' || prior.type !== 'change-request' || prior.state !== 'closed' ||
        (prior.propagationReview && !prior.propagationReview.completedAt)) return undefined;
      hop = prior;
    }
    return undefined;
  }

  private async defer(phase: Phase, record: ProblemReview, reason: string, evidence?: Evidence): Promise<void> {
    const round = record.rounds.at(-1)!;
    await this.save(phase, { ...record,
      rejection: { ...record.rejection!, status: 'needs-evidence', reason: redactCredentialText(reason) },
      rounds: evidence?.length ? [...record.rounds.slice(0, -1), { ...round, evidence: [...round.evidence, ...evidence] }] : record.rounds,
    }, 'returned-for-evidence');
  }

  private async originalBugs(source: ChangeRequestTicket): Promise<BugTicket[]> {
    return (await Promise.all(source.sourceTicketIds.map(id => this.repository.read(id))))
      .filter((ticket): ticket is BugTicket => ticket.objectType === 'ticket' && ticket.type === 'bug' && ticket.phaseId === source.phaseId);
  }

  private async requireSource(phase: Phase, id: ObjectId): Promise<ChangeRequestTicket> {
    const ticket = await this.repository.read(id);
    if (ticket.objectType !== 'ticket' || ticket.type !== 'change-request' || ticket.phaseId !== phase.id ||
      ticket.projectId !== phase.projectId || !ticket.originFailures.length) throw new Error('A rejection requires a CR with an original failure in the active Phase');
    return ticket;
  }

  private async requireParkedSource(phase: Phase, record: ProblemReview): Promise<ChangeRequestTicket> {
    const source = await this.requireSource(phase, record.sourceTicketId!);
    if (source.state !== 'rejected' || source.rejection?.reviewId !== record.id || source.workspaceBinding?.revision !== record.candidateIdentity) {
      throw new Error('Rejected diagnosis does not match the parked CR and its frozen candidate');
    }
    return source;
  }

  private async activePhase(id: ObjectId): Promise<{ phase: Phase; pmActorId: ObjectId }> {
    const phase = await this.repository.read(id);
    if (phase.objectType !== 'phase' || phase.state !== 'in_progress') throw new Error('Rejected diagnosis requires an active Phase');
    const project = await this.repository.read(phase.projectId);
    if (project.objectType !== 'project' || project.currentPhaseId !== phase.id) throw new Error('Rejected diagnosis requires the current Phase');
    return { phase, pmActorId: project.pmActorId };
  }

  private async save(phase: Phase, record: ProblemReview, action: string, objects: readonly PersistedDomainObject[] = []) {
    const reviews = phase.problemReviews.filter(review => review.id !== record.id);
    const updated = PhaseSchema.parse({ ...phase, ...reviseObjectEnvelope(phase), problemReviews: [...reviews, record] });
    const event = createDomainEvent({ projectId: phase.projectId, phaseId: phase.id, ticketId: record.sourceTicketId,
      stepId: record.verificationStepId, aggregate: { id: phase.id, objectType: 'phase' }, correlationId: record.correlationId,
      eventType: 'ticket.rejection_review', payload: { reviewId: record.id, action, status: record.rejection?.status,
        sourceRevision: record.rejection?.sourceRevision, submittedByActorId: record.rejection?.submittedByActorId,
        verificationActorId: record.reporterActorId, candidateRevision: record.candidateIdentity,
        ...(action === 'returned-for-evidence' ? { assignedInvestigatorActorId: record.rejection?.submittedByActorId } : {}),
        logicalRequestId: record.rounds.at(-1)?.requestId, reason: record.rejection?.reason } });
    await this.repository.commit([...objects, updated, event]);
  }
}

function matchingGateCorrection(phase: Phase, record: ProblemReview): boolean {
  const scenarios = resolvePhaseDeliveryGate(phase).scenarios.filter(item => item.name === record.rejection?.gateScenarioName);
  return !!record.phaseGateAssessmentId && !!phase.deliveryGateCorrections?.some(correction =>
    correction.findingCode === record.rejection?.gateFindingCode && correction.scenarioName === record.rejection?.gateScenarioName &&
    correction.failedAssessmentId === record.phaseGateAssessmentId && correction.expectedGateDigest === record.rejection?.gateDigest &&
    scenarios.length === 1 && JSON.stringify(scenarios[0]) === JSON.stringify(correction.evidence.correctedScene.scenario));
}
