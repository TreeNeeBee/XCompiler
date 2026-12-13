import { createObjectId, type ObjectId } from '../../domain/identity/object_id.js';
import type { Phase } from '../../domain/phases/phase.js';
import { STEP_TYPE_ORDER, type Step } from '../../domain/steps/step.js';
import {
  VALIDATION_CONTRACT_DEFECT_CODE,
  type BugTicket,
  type TicketSolution,
  type TicketWorkspaceBinding,
} from '../../domain/tickets/ticket.js';
import type { DomainObjectRepositoryPort } from '../../domain/ports/repository.js';
import { redactCredentialText, type AuditLogger } from '../../audit/audit.js';
import { changelistEntries, type AttemptResult } from '../execution/attempt_runner.js';
import { isEvidencePersistenceFailure } from '../execution/failure_classification.js';
import type { ProjectController, ScheduledWork } from './project_controller.js';
import { workModeFor } from './work_scheduler.js';
import type { TicketRegistrationService } from './ticket_registration_service.js';
import { findingTargetForStepType, FINDING_TARGET_STEP_TYPE, type DeliveryGateFinding } from '../../domain/quality/delivery_gate.js';
import { recordedRunStop, type RunStop } from './run_stop.js';
import { OriginalVerificationUnavailableError } from './corrective_workflow_service.js';
import { TicketModelFeedbackService } from './ticket_model_feedback.js';
import { diagnosedFailureSelectors, partitionBugReplayFailure } from './bug_verification.js';

export interface AttemptResultProcessorOptions {
  repository: DomainObjectRepositoryPort;
  controller: ProjectController;
  tickets: TicketRegistrationService;
  audit: AuditLogger;
  recordVerifiedBugResolution?: (ticketId: ObjectId) => Promise<void>;
  onTransition: (event: AttemptTransitionEvent) => Promise<void>;
}

export interface AttemptTransitionEvent {
  event: 'ticket_routed' | 'step_delivered';
  projectId: ObjectId;
  phaseId: ObjectId;
  stepId: ObjectId;
  stepName: string;
  ticketId: ObjectId;
  ticketName?: string;
  ticketType: string;
  creatorActorId?: ObjectId;
  creatorRole?: string;
  assigneeActorId?: ObjectId;
  assigneeRole?: string;
  /** The work the routed Ticket asks for. */
  work?: string;
  correlationId: ObjectId;
  causationId?: ObjectId;
  message: string;
}

export type AttemptDisposition =
  | { action: 'continue'; integrate?: boolean }
  | { action: 'stop'; reason: string; stop?: RunStop };

export class AttemptResultProcessor {
  constructor(private readonly options: AttemptResultProcessorOptions) {}

  async process(input: {
    phase: Phase;
    work: ScheduledWork;
    steps: readonly Step[];
    result: AttemptResult;
  }): Promise<AttemptDisposition> {
    const { phase, work, steps, result } = input;
    await new TicketModelFeedbackService(this.options.repository).recordAttempt(work, result);
    const mode = workModeFor(work.ticket);
    if (!result.ok) return this.processFailure(phase, work, steps, result);
    if (!result.assessment) {
      return { action: 'stop', reason: 'Passing attempt has no Quality Assessment' };
    }

    if (mode === 'verification') {
      let closed: boolean;
      try {
        closed = await this.options.controller.verifyDeliveredBug({ work, qualityAssessmentId: result.assessment.id, testOutcomes: result.testOutcomes });
      } catch (error) {
        if (!(error instanceof OriginalVerificationUnavailableError)) throw error;
        return stopFor(error.stop);
      }
      if (!closed) {
        const current = await this.options.repository.read(work.ticket.id);
        if (current.objectType === 'ticket' && (current.state === 'reopened' || current.blockedByTicketIds.length > 0)) return { action: 'continue', integrate: false };
        return { action: 'stop', reason: `${work.ticket.name} has not passed its original reporter verification` };
      }
      await this.options.recordVerifiedBugResolution?.(work.ticket.id);
    } else if (mode === 'normal') {
      await this.options.controller.deliverNormal(work, result.assessment.id);
    } else if (work.ticket.type === 'bug' || work.ticket.type === 'enhancement') {
      const downstreamFindings = work.ticket.type === 'bug' && result.assessment.scope === 'source-delivery'
        ? deduplicateGateFindings(result.gateFindings ?? [])
        : [];
      const affectedArtifacts = [...new Set([
        ...correctiveAffectedArtifacts(steps, work.step, result),
        ...downstreamFindings.flatMap(finding => finding.affectedArtifacts),
      ])];
      const affected = downstreamStepIds(steps, work.step);
      const solution = correctiveSolution(work, result.solutionPlan, result.changedFiles, result.commit);
      // No downstream change hands the repair to its original reporter; same-Step repairs can
      // also supply the original verification in this attempt.
      const sourceChange = {
        summary: result.solutionPlan ?? `Corrected ${work.ticket.name} in ${work.step.name}.`,
        entries: result.changes ?? changelistEntries(result.changedFiles),
        commit: result.commit,
        verification: result.assessment.evidence,
      };
      if (affected.length === 0) {
        const delivered = await this.options.controller.completeCorrectiveWithoutPropagation({
          work, qualityAssessmentId: result.assessment.id, solution, sourceChange, testOutcomes: result.testOutcomes,
          debugWikiCandidateEntryIds: result.wikiEntryIds,
        });
        if (!delivered) return stopFor({ code: 'no_downstream_verification', ticketName: work.ticket.name });
      }
      const parentTicket = work.ticket.parentTicketId
        ? await this.options.repository.read(work.ticket.parentTicketId)
        : undefined;
      const request = affected.length === 0 ? undefined : await this.options.controller.propagateCorrectiveChange({
        work,
        qualityAssessmentId: result.assessment.id,
        solution,
        affectedStepIds: affected,
        contractDelta: {
          summary: result.solutionPlan ?? `Apply verified correction from ${work.step.name}.`,
          before: [work.ticket.description, ...downstreamFindings.map(finding =>
            renderFindingMessage(`${finding.target} / ${finding.code}: ${finding.summary}`, finding.evidence))],
          after: work.ticket.acceptance,
          affectedArtifacts,
        },
        implementationPlan: [
          `Apply the accepted delta from ${work.step.name} incrementally.`,
          'Preserve unrelated accepted artifacts.',
          'Run every affected downstream quality and verification gate.',
        ],
        verificationGate: work.ticket.acceptance,
        debugWikiCandidateEntryIds: result.wikiEntryIds,
        parentChangeRequestId: parentTicket?.objectType === 'ticket' && parentTicket.type === 'change-request'
          ? parentTicket.id
          : undefined,
        sourceChange,
      });
      // Each CR is routed separately; a Bug without one remains deliver until its reporter verifies it.
      if (request) {
        await this.routeTicket(phase, work, request.id, request.type, request.source.correlationId);
      }
    } else if (work.ticket.type === 'change-request') {
      await this.routeDeferredSourceFindings(work, steps, result);
      const completion = await this.options.controller.completeChangeRequestStep({
        work,
        qualityAssessmentId: result.assessment.id,
        summary: result.solutionPlan ?? `Applied ${work.ticket.name} to ${work.step.name}.`,
        entries: result.changes ?? changelistEntries(result.changedFiles),
        commit: result.commit,
        verification: result.assessment.evidence,
        application: result.changeRequestDisposition,
        testOutcomes: result.testOutcomes,
      });
      if (completion.status === 'rejected') return { action: 'continue', integrate: false };
      if (completion.closed) {
        for (const ticketId of completion.verifiedBugTicketIds ?? []) {
          await this.options.recordVerifiedBugResolution?.(ticketId);
        }
      }
    } else {
      return {
        action: 'stop',
        reason: `Unsupported corrective Ticket ${work.ticket.type}`,
      };
    }

    await this.options.audit.event('phase.end', `${work.step.name} ${mode} gate passed`, {
      messageId: 'domain.step_delivered',
      projectId: work.step.projectId,
      phaseId: phase.id,
      stepId: work.step.id,
      stepName: work.step.name,
      ticketId: work.ticket.id,
      qualityAssessmentId: result.assessment.id,
      commit: result.commit,
    });
    await this.options.onTransition({
      event: 'step_delivered',
      projectId: work.step.projectId,
      phaseId: phase.id,
      stepId: work.step.id,
      stepName: work.step.name,
      ticketId: work.ticket.id,
      ticketType: work.ticket.type,
      correlationId: work.ticket.source.correlationId,
      causationId: work.ticket.source.causationId,
      message: `${mode} quality gate passed`,
    });
    return { action: 'continue' };
  }

  private async processFailure(
    phase: Phase,
    work: ScheduledWork,
    steps: readonly Step[],
    result: AttemptResult,
  ): Promise<AttemptDisposition> {
    const mode = workModeFor(work.ticket);
    if (result.failureKind === 'infrastructure' && isEvidencePersistenceFailure(result.failure)) {
      const reason = result.reason ?? result.failure!.message;
      // Record the interruption in the registry before touching the already failed audit sink.
      await this.options.controller.deferEvidencePersistenceFailure(work, reason);
      return stopFor({ code: 'evidence_storage_failed', ticketName: work.ticket.name, detail: result.failureLog ?? reason });
    }
    await this.options.audit.event('note', `${work.step.name} attempt rejected`, {
      messageId: 'domain.step_attempt_rejected',
      projectId: work.step.projectId,
      phaseId: phase.id,
      stepId: work.step.id,
      stepName: work.step.name,
      ticketId: work.ticket.id,
      workMode: mode,
      reason: result.reason,
      failureLog: result.failureLog,
    });
    if (result.failure?.code === 'framework_execution_failed' || result.failure?.code === 'required_output_not_writable') {
      const reason = result.failure.message;
      await this.options.controller.deferFrameworkExecutionFailure(work, reason);
      return stopFor({ code: 'framework_execution_failed', ticketName: work.ticket.name, detail: result.failureLog ?? reason });
    }
    // Before anything else: a Step that needs a package it does not own has not produced a defect,
    // and opening a Bug against it would ask the wrong role to repair the wrong artifact. The need
    // goes back to the design that owns the manifest, and PM parks this Step until it answers.
    if (result.dependencyRequest) {
      const routed = await this.options.controller.routeDependencyChange({
        requestingStepId: work.step.id,
        requestingTicket: work.ticket,
        packages: result.dependencyRequest.packages,
        reason: result.dependencyRequest.reason,
        creatorActorId: await this.options.tickets.ownerActorId(work.ticket.id),
        correlationId: work.ticket.source.correlationId,
      });
      await this.routeTicket(phase, work, routed.id, routed.type, routed.source.correlationId);
      return { action: 'continue' };
    }
    if (result.failureKind === 'infrastructure') {
      const reason = result.reason ?? 'LLM infrastructure request failed.';
      const permissionBlocked = result.failure?.code === 'permission_blocked';
      if (permissionBlocked) await this.options.controller.deferPermissionBlocked(work, reason);
      else await this.options.controller.deferInfrastructureFailure(work, reason);
      await this.options.audit.event('note', `${work.step.name} infrastructure failure deferred`, {
        messageId: permissionBlocked
          ? 'domain.permission_blocked_deferred'
          : 'domain.infrastructure_failure_deferred',
        projectId: work.step.projectId,
        phaseId: phase.id,
        stepId: work.step.id,
        stepName: work.step.name,
        ticketId: work.ticket.id,
        workMode: mode,
        reason,
      });
      return stopFor({
        code: permissionBlocked ? 'permission_blocked' : 'infrastructure_failure',
        ticketName: work.ticket.name,
        detail: result.failureLog ?? reason,
      });
    }
    if (isAgentExecutionStall(result)) {
      const reason = result.reason ?? 'Agent execution stalled without project defect evidence.';
      await this.options.controller.retainAgentExecutionFailure(work, reason);
      await this.options.audit.event('note', `${work.step.name} agent execution stall retained`, {
        messageId: 'domain.agent_execution_stall_retained',
        projectId: work.step.projectId,
        phaseId: phase.id,
        stepId: work.step.id,
        stepName: work.step.name,
        ticketId: work.ticket.id,
        workMode: mode,
        reason,
      });
      // The attempt fails; the run does not. A stall is a degenerate model turn, not a project
      // defect — which is why no Bug is opened — and it is transient: a live Step returned an empty
      // round, recovered on the next one and wrote 12KB of real work, then stalled again and took
      // the whole run down with it. Retrying inside the run is bounded by the Ticket's attempt
      // budget and by the no-semantic-progress guard; exiting the process instead turned a model
      // hiccup into an operator action, and the Step's work was already complete on disk.
      return { action: 'continue' };
    }
    if (mode === 'verification' && work.ticket.type === 'bug' && result.failure?.code === 'test_command_failed') {
      return this.routeBugReplayFailure(phase, work, work.ticket, result, result.failure);
    }
    const gateFindings = deduplicateGateFindings([
      ...(result.gateFindings ?? []),
      ...(result.assessment?.findings ?? []),
    ]);
    const diagnosedGate = diagnosedTestGate(result, work.step.type);
    const diagnosis = result.changeRequestDisposition;
    if (work.ticket.type === 'change-request' && diagnosis?.outcome === 'not-applicable' &&
      diagnosis.reasonCategory === 'diagnosis-contradicted') {
      const source = work.ticket;
      const verifierIds = new Set(source.originFailures.map(failure => failure.verificationStepId));
      const verifier = verifierIds.size === 1 ? steps.find(step => verifierIds.has(step.id)) : undefined;
      if (!verifier || STEP_TYPE_ORDER[verifier.type] < STEP_TYPE_ORDER.UNIT_TEST) {
        return stopFor({ code: 'cr_diagnosis_review_unresolved', ticketName: source.name,
          detail: 'The retained failure does not identify a single original verification Step.' });
      }
      const admitted = await this.options.controller.submitRejectedDiagnosis({
        phaseId: phase.id, sourceTicketId: source.id, stepId: work.step.id,
        candidateRevision: result.diagnosisRevision, diagnosisResponse: result.executor?.diagnosisResponse,
        result,
        report: { category: 'test-defect', code: VALIDATION_CONTRACT_DEFECT_CODE,
          target: findingTargetForStepType(verifier.type), summary: redactCredentialText(diagnosis.rationale),
          evidence: [
            ...diagnosis.evidence,
            JSON.stringify({ sourceRequest: source.id, contractDelta: source.contractDelta, inspectedArtifacts: diagnosis.inspectedArtifacts }),
            JSON.stringify({ originFailures: source.originFailures, observedTests: result.testOutcomes }),
          ].map(redactCredentialText), affectedArtifacts: [], dependencyPackages: [] },
      });
      if (admitted) return { action: 'continue', integrate: false };
      return stopFor({ code: 'cr_diagnosis_review_unresolved', ticketName: source.name,
        detail: 'The submitted contradiction requires new executable evidence on the retained candidate and a registered original verifier.' });
    }
    // Development work is not a verifier's defect report. The original Ticket already owns this
    // failed attempt and its candidate; another Bug/Enhancement would block it behind itself.
    if (STEP_TYPE_ORDER[work.step.type] <= STEP_TYPE_ORDER.CODE) {
      await this.routeDeferredSourceFindings(work, steps, result);
      const changes = gateFindings.filter((finding) => finding.category === 'change-request' &&
        resolveFindingTarget(steps, work.step, finding).id !== work.step.id);
      if (changes.length > 0) await this.routeGateFindings(phase, work, steps, result, changes);
      const requests: ObjectId[] = [];
      for (const finding of gateFindings.filter((finding) => finding.category !== 'change-request')) {
        const target = resolveFindingTarget(steps, work.step, finding);
        if (target.id === work.step.id) continue;
        if (finding.category === 'dependency') {
          await this.routeGateFindings(phase, work, steps, result, [finding]);
          continue;
        }
        requests.push(await this.routeOwnedCorrection(work, target, finding));
      }
      if (requests.length > 0) await this.options.tickets.registerGateBatch(requests);
      await this.options.audit.event('note', `${work.step.name} development failure retained on current Ticket`, {
        messageId: 'domain.development_failure_retained',
        projectId: work.step.projectId, phaseId: phase.id, stepId: work.step.id,
        ticketId: work.ticket.id, workMode: mode,
        failure: result.failure, findings: gateFindings,
      });
      return { action: 'continue' };
    }
    // A Bug already assigned to this verifier can reproduce a fault in upstream-owned files.
    // Hand off the correction and keep the original Bug waiting for its own gate.
    if (mode === 'debug' && diagnosedGate) {
      const requests: ObjectId[] = [];
      for (const finding of gateFindings) {
        if (finding.category !== 'product-defect' && finding.category !== 'test-defect') continue;
        const target = resolveFindingTarget(steps, work.step, finding);
        if (STEP_TYPE_ORDER[target.type] >= STEP_TYPE_ORDER[work.step.type]) continue;
        requests.push(await this.routeOwnedCorrection(work, target, finding));
      }
      if (requests.length > 0) await this.options.tickets.registerGateBatch(requests);
    }
    // A corrective role can discover that an accepted artifact owned by another Step is deficient.
    // That is independent work, not another attempt at the current Bug. Route only cross-Step
    // quality gaps here; same-Step findings remain feedback for the current corrective Ticket, and
    // nested product/test defects keep their existing Bug recurrence semantics.
    const routableGateFindings = gateFindings.filter((finding) => {
      if (mode === 'normal') return true;
      const targetsAnotherStep = resolveFindingTarget(steps, work.step, finding).id !== work.step.id;
      if (mode === 'change-request') return !isQualityGapFinding(finding) || targetsAnotherStep;
      return isQualityGapFinding(finding) && targetsAnotherStep;
    });
    // A report or coverage shortfall alone does not account for an observed failing test case.
    const needsTestFailureTicket = diagnosedGate !== undefined && gateFindings.every(isQualityGapFinding);
    if (routableGateFindings.length > 0) {
      await this.routeGateFindings(phase, work, steps, result, routableGateFindings);
      if (!needsTestFailureTicket) return { action: 'continue' };
    }
    if (
      mode !== 'normal' &&
      !needsTestFailureTicket &&
      gateFindings.length > 0 &&
      gateFindings.every((finding) =>
        isQualityGapFinding(finding) &&
        resolveFindingTarget(steps, work.step, finding).id === work.step.id
      )
    ) {
      // The current corrective Ticket already is the unit of work for this deficiency. Opening an
      // Enhancement beneath it reproduces the same evidence and blocks the parent behind itself.
      // Keep the finding as retry feedback and let the current owner finish the accepted repair.
      return { action: 'continue' };
    }
    // A verifier that disproves the active CR diagnosis has identified a concrete test/contract
    // defect. Route that Bug before the broader "test suite may be incomplete" fallback; otherwise
    // the discoverer's evidence is downgraded to an Enhancement and the original failed gate is
    // never repaired.
    //
    // Only a role can disprove a diagnosis, so only a role-authored defect may be routed to the
    // chain's origin. A `gate-rendered` defect is the runtime restating a failing `run_tests`: it
    // makes no claim about fault, and attributing it to whatever failure started the chain files it
    // against a Step that never ran the gate. A live run sent a FUNCTIONAL_TEST failure discovered
    // at P1-S008 to P1-S002 that way; P1-S002 diagnosed it correctly, wrote the right patch, and was
    // refused because the file belongs to P1-S001. Such a failure belongs to its discoverer, which
    // the fallback below already routes correctly.
    if (
      mode === 'change-request' &&
      work.ticket.type === 'change-request' &&
      result.executor?.validationDefect &&
      result.executor.validationDefectSource !== 'gate-rendered' &&
      work.ticket.originFailures.length > 0 &&
      !await this.alreadyContradicted(work.ticket)
    ) {
      const originFailure = work.ticket.originFailures[0]!;
      const routed = await this.options.controller.routeFailure({
        creatorActorId: await this.options.tickets.ownerActorId(work.ticket.id),
        failedStepId: originFailure.failedStepId,
        message: result.failureLog ?? result.executor.validationDefect,
        summary: result.executor.validationDefect,
        failure: {
          kind: 'execution',
          category: 'contract',
          code: VALIDATION_CONTRACT_DEFECT_CODE,
          message: result.executor.validationDefect,
          retryable: originFailure.retryable,
          switchProvider: originFailure.switchProvider,
          details: {
            ...(originFailure.details ?? {}),
            defectKind: 'validation-contract',
            originFailureCategory: originFailure.category,
            originFailureCode: originFailure.code,
            discoveringStepId: work.step.id,
          },
        },
        rawEvidenceRef: originFailure.rawEvidenceRef,
        tool: originFailure.tool,
        exitCode: originFailure.exitCode,
        statusCode: originFailure.statusCode,
        discoveringStepId: work.step.id,
        correlationId: work.ticket.source.correlationId,
        causationId: work.ticket.id,
        parentChangeRequestId: work.ticket.id,
        workspaceBinding: result.workspaceBinding,
        bugKind: 'test-failure',
        testOutcomes: result.testOutcomes,
        affectedArtifacts: result.changedFiles,
      });
      await this.routeTicket(phase, work, routed.id, routed.type, routed.source.correlationId);
      return { action: 'continue' };
    }
    const semanticTestGap =
      !!result.executor?.validationDefect &&
      !result.testOutcomes.some((outcome) => outcome.status === 'failed' || outcome.status === 'timed_out');
    if (
      (result.failure?.code === 'test_assets_incomplete' || semanticTestGap) &&
      (mode === 'normal' || mode === 'change-request')
    ) {
      const routed = await this.options.controller.routeQualityGap({
        creatorActorId: await this.options.tickets.ownerActorId(work.ticket.id),
        sourceStepId: work.step.id,
        finding: result.failureLog ?? result.executor?.validationDefect ?? result.reason ??
          'The paired test suite is incomplete.',
        affectedArtifacts: result.changedFiles,
        kind: 'test-incomplete',
        correlationId: work.ticket.source.correlationId,
        causationId: work.ticket.id,
        parentChangeRequestId: mode === 'change-request' ? work.ticket.id : undefined,
        workspaceBinding: result.workspaceBinding,
      });
      await this.routeTicket(phase, work, routed.id, routed.type, routed.source.correlationId);
      return { action: 'continue' };
    }
    if (
      result.assessment &&
      !result.assessment.passed &&
      (mode === 'normal' || mode === 'change-request')
    ) {
      const gaps = result.assessment.gaps.length > 0
        ? result.assessment.gaps
        : [result.reason ?? 'Step quality gate did not pass.'];
      for (const gap of gaps) {
        const routed = await this.options.controller.routeQualityGap({
          creatorActorId: await this.options.tickets.ownerActorId(work.ticket.id),
          sourceStepId: work.step.id,
          finding: [gap, ...result.assessment.evidence].filter(Boolean).join('\n'),
          affectedArtifacts: result.changedFiles,
          kind: qualityGapKind(work.step),
          qualityAssessmentId: result.assessment.id,
          correlationId: work.ticket.source.correlationId,
          causationId: work.ticket.id,
          parentChangeRequestId: mode === 'change-request' ? work.ticket.id : undefined,
          workspaceBinding: result.workspaceBinding,
        });
        await this.routeTicket(phase, work, routed.id, routed.type, routed.source.correlationId);
      }
      return { action: 'continue' };
    }
    if (result.failure?.code === 'replay_miss') {
      const routed = await this.options.controller.routeQualityGap({
        creatorActorId: await this.options.tickets.ownerActorId(work.ticket.id),
        sourceStepId: work.step.id,
        finding: result.failure.message,
        affectedArtifacts: result.changedFiles,
        kind: 'test-incomplete',
        modelFeedbackExcluded: true,
        correlationId: work.ticket.source.correlationId,
        causationId: work.ticket.id,
        parentChangeRequestId: mode === 'change-request' ? work.ticket.id : undefined,
        workspaceBinding: result.workspaceBinding,
      });
      await this.routeTicket(phase, work, routed.id, routed.type, routed.source.correlationId);
      return { action: 'continue' };
    }
    if (mode === 'change-request') {
      const routed = await this.options.controller.routeFailure({
        creatorActorId: await this.options.tickets.ownerActorId(work.ticket.id),
        failedStepId: work.step.id,
        message: result.failureLog ?? result.reason ?? 'Change Request verification failed.',
        summary: result.reason ?? `Change Request ${work.ticket.name} failed in ${work.step.name}.`,
        failure: result.failure ?? fallbackExecutionFailure(result.reason),
        correlationId: work.ticket.source.correlationId,
        causationId: work.ticket.id,
        parentChangeRequestId: work.ticket.id,
        workspaceBinding: result.workspaceBinding,
        bugKind: bugKindForFailure(result.failure),
        testOutcomes: result.testOutcomes,
        affectedArtifacts: result.changedFiles,
      });
      await this.routeTicket(phase, work, routed.id, routed.type, routed.source.correlationId);
      return { action: 'continue' };
    }
    if (mode !== 'normal' && mode !== 'verification') return { action: 'continue' };
    const routed = await this.options.controller.routeFailure({
      creatorActorId: await this.options.tickets.ownerActorId(work.ticket.id),
      failedStepId: work.step.id,
      message: result.failureLog ?? result.reason ?? 'Step execution failed.',
      summary: result.reason ?? 'Step execution failed.',
      failure: result.failure ?? fallbackExecutionFailure(result.reason),
      correlationId: createObjectId(),
      causationId: work.ticket.id,
      workspaceBinding: result.workspaceBinding,
      bugKind: bugKindForFailure(result.failure),
      testOutcomes: result.testOutcomes,
      affectedArtifacts: result.changedFiles,
    });
    await this.routeTicket(phase, work, routed.id, routed.type, routed.source.correlationId);
    return { action: 'continue' };
  }

  private async routeBugReplayFailure(
    phase: Phase, work: ScheduledWork, bug: BugTicket, result: AttemptResult,
    failure: NonNullable<AttemptResult['failure']>,
  ): Promise<AttemptDisposition> {
    const observed = partitionBugReplayFailure(bug, work.step, failure, result.testOutcomes);
    if (!observed) return stopFor({
      code: 'gate_unjudged',
      detail: `${bug.name}: test results cannot distinguish an original failure from a new one. ${result.reason ?? failure.message}`,
    });
    const { repeated, independent, passedOriginal } = observed;
    await this.options.audit.event('note', `${bug.name} reporter observed failed regression cases`, {
      messageId: 'domain.bug_replay_failures', ticketId: bug.id, phaseId: phase.id, stepId: work.step.id,
      repeated, independent, passedOriginal,
    });
    const common = {
      creatorActorId: await this.options.tickets.ownerActorId(bug.id),
      failedStepId: work.step.id,
      message: result.failureLog ?? failure.message,
      bugKind: 'test-failure' as const,
      correlationId: bug.source.correlationId,
      causationId: bug.id,
      workspaceBinding: result.workspaceBinding,
    };
    if (independent.length > 0) {
      // Persist the new defect, the observed cases and the old Bug's blocker together. If execution
      // stops before recurrence routing, the original reporter judges the new candidate after repair.
      const routed = await this.options.controller.routeFailure({
        ...common,
        summary: `Independent failure during ${bug.name} verification: ${independent.join(', ')}`,
        failure: { ...failure, details: { ...failure.details, replayedBugId: bug.id,
          passedOriginalSelectors: passedOriginal, repeatedOriginalSelectors: repeated } },
        verificationSelectors: independent,
        testOutcomes: result.testOutcomes.map(outcome => ({ ...outcome,
          failedTests: (outcome.failedCaseSelectors ?? []).filter(selector => independent.includes(selector)),
        })),
        bugReplay: { ticketId: bug.id, verdict: 'independent' },
      });
      await this.routeTicket(phase, work, routed.id, routed.type, routed.source.correlationId);
    }
    if (repeated.length > 0) {
      const routed = await this.options.controller.routeFailure({
        ...common,
        summary: `Original failure recurred during ${bug.name} verification: ${repeated.join(', ')}`,
        failure,
        bugReplay: { ticketId: bug.id, verdict: 'recurrence' },
      });
      await this.routeTicket(phase, work, routed.id, routed.type, routed.source.correlationId);
    }
    return { action: 'continue', integrate: false };
  }

  private async routeOwnedCorrection(work: ScheduledWork, target: Step, finding: DeliveryGateFinding): Promise<ObjectId> {
    const request = await this.options.controller.routeWorkCorrection({
      requestingTicketId: work.ticket.id, reportingStepId: work.step.id, targetStepId: target.id,
      creatorActorId: await this.options.tickets.ownerActorId(work.ticket.id), finding,
    });
    return request.id;
  }

  private async routeDeferredSourceFindings(work: ScheduledWork, steps: readonly Step[], result: AttemptResult) {
    if (work.ticket.type !== 'change-request' || result.assessment?.scope !== 'source-delivery') return;
    const findings = deduplicateGateFindings(result.deferredSourceFindings ?? []);
    for (const finding of findings) {
      const target = resolveFindingTarget(steps, work.step, finding);
      await this.options.controller.routeWorkCorrection({
        requestingTicketId: work.ticket.id, reportingStepId: work.step.id, targetStepId: target.id,
        creatorActorId: await this.options.tickets.ownerActorId(work.ticket.id), finding, independentSourceDelivery: true,
      });
    }
  }

  private async routeGateFindings(
    phase: Phase,
    work: ScheduledWork,
    steps: readonly Step[],
    result: AttemptResult,
    findings: readonly DeliveryGateFinding[],
  ): Promise<void> {
    const mode = workModeFor(work.ticket);
    const creatorActorId = await this.options.tickets.ownerActorId(work.ticket.id);
    const diagnosedGate = diagnosedTestGate(result, work.step.type);
    const queued: Array<{ id: ObjectId; order: number }> = [];
    for (const finding of findings) {
      const target = resolveFindingTarget(steps, work.step, finding);
      if (finding.category === 'change-request') {
        const routed = await this.options.controller.routeContractChange({
          reportingStepId: work.step.id,
          targetStepId: target.id,
          summary: finding.summary,
          evidence: finding.evidence,
          expected: finding.scene?.scenario.expected ?? finding.summary,
          affectedArtifacts: finding.affectedArtifacts ?? [],
          creatorActorId,
          correlationId: work.ticket.source.correlationId,
          sourceKind: work.ticket.source.kind,
          sourceExternalId: work.ticket.source.externalId,
        });
        queued.push({ id: routed.id, order: STEP_TYPE_ORDER[target.type] });
        continue;
      }
      if (finding.category === 'dependency') {
        const routed = await this.options.controller.routeDependencyChange({
          requestingStepId: work.step.id,
          requestingTicket: work.ticket,
          packages: finding.dependencyPackages,
          reason: [finding.summary, ...finding.evidence].join('\n'),
          creatorActorId,
          correlationId: work.ticket.source.correlationId,
        });
        queued.push({ id: routed.id, order: Number.MAX_SAFE_INTEGER });
        continue;
      }
      if (finding.category === 'test-defect' || finding.category === 'product-defect') {
        const findingMessage = renderFindingMessage(finding.summary, finding.evidence);
        const diagnosedCases = diagnosedGate && diagnosedFailureSelectors(diagnosedGate, finding.testSelectors);
        const routed = await this.options.controller.routeFailure({
          creatorActorId,
          failedStepId: work.step.id,
          targetStepId: target.id,
          discoveringStepId: work.step.id,
          message: findingMessage,
          summary: finding.summary,
          failure: {
            kind: 'execution',
            category: finding.category === 'test-defect' ? 'contract' : 'test',
            code: finding.category === 'test-defect'
              ? `${VALIDATION_CONTRACT_DEFECT_CODE}:${finding.code}`
              : finding.code,
            message: findingMessage,
            retryable: true,
            switchProvider: false,
            details: { findingCategory: finding.category, findingTarget: finding.target,
              ...(diagnosedGate ? { diagnosedTestCallId: diagnosedGate.callId, diagnosedTestSelectors: diagnosedCases } : {}) },
          },
          correlationId: work.ticket.source.correlationId,
          causationId: work.ticket.id,
          parentChangeRequestId: mode === 'change-request' ? work.ticket.id : undefined,
          workspaceBinding: result.workspaceBinding,
          bugKind: 'quality-gate',
          ...(diagnosedCases?.length ? { verificationSelectors: diagnosedCases } : {}),
          testOutcomes: diagnosedGate
            ? [{ ...diagnosedGate, failedTests: diagnosedGate.failedCaseSelectors?.length
              ? diagnosedGate.failedCaseSelectors : diagnosedGate.failedTests }]
            : result.testOutcomes,
          affectedArtifacts: finding.affectedArtifacts ?? result.changedFiles,
        });
        queued.push({ id: routed.id, order: STEP_TYPE_ORDER[target.type] });
        continue;
      }
      const routed = await this.options.controller.routeQualityGap({
        creatorActorId,
        sourceStepId: work.step.id,
        targetStepId: target.id,
        finding: renderFindingMessage(finding.summary, finding.evidence),
        affectedArtifacts: finding.affectedArtifacts ?? [],
        kind: finding.category === 'test-incomplete'
          ? 'test-incomplete'
          : finding.category === 'deliverable-defect'
            ? 'functional-gap'
            : 'quality-shortfall',
        qualityAssessmentId: result.assessment?.id,
        sourceBugTicketId: work.ticket.type === 'bug' ? work.ticket.id : undefined,
        correlationId: work.ticket.source.correlationId,
        causationId: work.ticket.id,
        parentChangeRequestId: mode === 'change-request' ? work.ticket.id : undefined,
        workspaceBinding: result.workspaceBinding,
      });
      queued.push({ id: routed.id, order: STEP_TYPE_ORDER[target.type] });
    }
    await this.options.tickets.registerGateBatch(
      queued.sort((left, right) => left.order - right.order).map((item) => item.id),
    );
  }

  /**
   * Turns a merge gate's verdict into the repair the gate discovered.
   *
   * The gate runs the project's own build and tests against what would actually land, so a failure
   * here is a defect in the delivered change even though the Step's own attempt passed — the two
   * judge different things, and only this one judges the merged result. Halting the run instead left
   * the one finding that most clearly describes a broken project with nowhere to go.
   *
   * The evidence is the gate's own failing checks, verbatim. PM registers and routes; it does not
   * author the technical content — the same division that applies to every other discovering actor.
   */
  async processIntegrationFailure(input: {
    phase: Phase;
    work: ScheduledWork;
    reason: string;
    failureLog?: string;
    workspaceBinding?: TicketWorkspaceBinding;
  }): Promise<AttemptDisposition> {
    const { phase, work } = input;
    await this.options.audit.event('note', `${work.step.name} merge gate rejected the change`, {
      messageId: 'domain.merge_gate_rejected',
      projectId: work.step.projectId,
      phaseId: phase.id,
      stepId: work.step.id,
      stepName: work.step.name,
      ticketId: work.ticket.id,
      reason: input.reason,
      failureLog: input.failureLog,
      workspaceBinding: input.workspaceBinding,
    });
    // Without a paired Step there is no Step to route the repair to, and inventing one would attach
    // the defect to whatever happened to be nearby.
    if (!work.step.pairedStepId) {
      return { action: 'stop', reason: input.reason };
    }
    const current = await this.options.repository.read(work.ticket.id);
    if (current.objectType !== 'ticket') throw new Error('Merge rejection source must be a Ticket');
    await this.options.controller.intakeProblems({
      projectId: phase.projectId, phaseId: phase.id, origin: 'merge-gate',
      correlationId: work.ticket.source.correlationId, sourceTicketId: work.ticket.id,
      candidateIdentity: input.workspaceBinding?.revision ?? current.commits.at(-1)?.revision ?? current.id,
      workspaceBinding: input.workspaceBinding,
      reports: [{
        category: 'product-defect', code: 'merge_gate_failed', target: 'code',
        summary: input.reason, evidence: [input.failureLog ?? input.reason, ...(input.workspaceBinding ? [JSON.stringify(input.workspaceBinding)] : [])],
        affectedArtifacts: work.step.outputs, dependencyPackages: [],
      }],
    });
    return { action: 'continue' };
  }

  /**
   * Whether this Change Request's diagnosis has already been disproved once.
   *
   * The first contradiction is a finding: the verifier disproved the diagnosis and the original
   * failed gate still needs repair, so it escalates. A second contradiction of the *same* CR is not
   * a new fact — it is the same verifier disproving the same premise again, and escalating it opens
   * another Bug that resolves nothing. A live run produced six of them against one Change Request
   * that never closed, each carrying slightly different evidence text so the recurrence breaker
   * never recognised them.
   */
  private async alreadyContradicted(ticket: ScheduledWork['ticket']): Promise<boolean> {
    const objects = await this.options.repository.list({
      objectType: 'ticket',
      projectId: ticket.projectId,
    });
    return objects.some((object) =>
      object.objectType === 'ticket' &&
      object.type === 'bug' &&
      object.failure.code === VALIDATION_CONTRACT_DEFECT_CODE &&
      object.parentTicketId === ticket.id);
  }

  private async routeTicket(
    _phase: Phase,
    _source: ScheduledWork,
    ticketId: ObjectId,
    _ticketType: string,
    _correlationId: ObjectId,
  ): Promise<void> {
    // Corrective work enters PM's registered queue first. The orchestrator's scheduler selects the
    // next dependency-ready Ticket and only then calls routeAndAssign. Reserving actor capacity here
    // can deadlock when another queued correction has higher scheduling priority.
    await this.options.tickets.register(ticketId);
  }
}

export function isAgentExecutionStall(result: AttemptResult): boolean {
  return result.failure?.category === 'internal' &&
    result.failure.code === 'agent_execution_stalled';
}

function downstreamStepIds(steps: readonly Step[], source: Step): ObjectId[] {
  const sourceOrder = STEP_TYPE_ORDER[source.type];
  return steps
    .filter((step) => STEP_TYPE_ORDER[step.type] > sourceOrder)
    .sort((left, right) => STEP_TYPE_ORDER[left.type] - STEP_TYPE_ORDER[right.type])
    .map((step) => step.id);
}

function bugKindForFailure(failure: AttemptResult['failure']):
  'stage-execution' | 'test-failure' | 'quality-gate' | 'infrastructure' | 'exception' {
  if (!failure) return 'exception';
  if (failure.category === 'llm-provider') return 'infrastructure';
  if (failure.category === 'test' || failure.category === 'contract') return 'test-failure';
  if (failure.category === 'quality') return 'quality-gate';
  if (failure.category === 'tool') return 'stage-execution';
  return failure.code === 'unclassified_execution_failure' ? 'exception' : 'stage-execution';
}

function resolveFindingTarget(
  steps: readonly Step[],
  current: Step,
  finding: DeliveryGateFinding,
): Step {
  if (finding.target === 'current-step') return current;
  if (finding.target === 'paired-source') {
    const paired = current.pairedStepId
      ? steps.find((step) => step.id === current.pairedStepId)
      : undefined;
    if (!paired) throw new Error(`Gate finding for ${current.name} requires a paired source Step`);
    return paired;
  }
  const type = FINDING_TARGET_STEP_TYPE[finding.target];
  const target = steps.find((step) => step.type === type);
  if (!target) throw new Error(`Gate finding target ${type} is not materialized in this Phase`);
  return target;
}

function diagnosedTestGate(result: AttemptResult, stepType: Step['type']) {
  const callId = result.failure?.details?.diagnosedTestCallId;
  if (result.failure?.category !== 'test' || result.failure.code !== 'test_command_failed' || typeof callId !== 'string') {
    return undefined;
  }
  return result.testOutcomes.find(outcome => outcome.callId === callId && outcome.stepType === stepType &&
    outcome.tool === 'run_tests' && outcome.status === 'failed' && outcome.exitCode === 1);
}

function isQualityGapFinding(finding: DeliveryGateFinding): boolean {
  return finding.category === 'test-incomplete' ||
    finding.category === 'quality-shortfall' ||
    finding.category === 'deliverable-defect';
}

function deduplicateGateFindings(findings: readonly DeliveryGateFinding[]): DeliveryGateFinding[] {
  const grouped = new Map<string, DeliveryGateFinding>();
  for (const finding of findings) {
    const key = JSON.stringify({
      category: finding.category,
      code: finding.code,
      target: finding.target,
    });
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, finding);
      continue;
    }
    grouped.set(key, {
      ...existing,
      evidence: [...new Set([...existing.evidence, ...finding.evidence])],
      testSelectors: existing.testSelectors?.length && finding.testSelectors?.length
        ? [...new Set([...existing.testSelectors, ...finding.testSelectors])]
        : undefined,
      affectedArtifacts: [
        ...new Set([...(existing.affectedArtifacts ?? []), ...(finding.affectedArtifacts ?? [])]),
      ],
      dependencyPackages: [
        ...new Set([...existing.dependencyPackages, ...finding.dependencyPackages]),
      ],
      scene: existing.scene ?? finding.scene,
    });
  }
  return [...grouped.values()];
}

/** Keeps Ticket evidence complete without repeating detail already embedded in the summary. */
export function renderFindingMessage(summary: string, evidence: readonly string[]): string {
  const parts: string[] = [];
  for (const candidate of [summary, ...evidence]) {
    const value = candidate.trim();
    if (!value) continue;
    const normalized = value.replace(/\s+/gu, ' ');
    if (parts.some((part) => part.replace(/\s+/gu, ' ').includes(normalized))) continue;
    parts.push(value);
  }
  return parts.join('\n');
}

/** Uses changed files, or an explicitly validated deferred disposition, as the CR's exact scope. */
export function correctiveAffectedArtifacts(
  _steps: readonly Step[],
  source: Step,
  result: AttemptResult,
): string[] {
  const artifacts = [...result.changedFiles, ...(result.bugResolutionDisposition?.outcome === 'deferred' ? result.bugResolutionDisposition.affectedArtifacts : [])];
  if (artifacts.length > 0) return [...new Set(artifacts)];
  return [...source.outputs];
}

function correctiveSolution(
  work: ScheduledWork,
  plan: string | undefined,
  changedFiles: readonly string[],
  commit?: string,
): TicketSolution {
  return {
    status: 'proposed',
    approach: plan ?? `Repair ${work.ticket.description}`,
    rationale: `Corrective work passed its own delivery gate in ${work.step.name}.`,
    changes: [...changedFiles, ...(commit ? [`commit:${commit}`] : [])],
    verification: [],
    updatedAt: new Date().toISOString(),
  };
}

function qualityGapKind(step: Step): 'functional-gap' | 'test-incomplete' | 'quality-shortfall' {
  if (
    step.type === 'UNIT_TEST' ||
    step.type === 'INTEGRATION_TEST' ||
    step.type === 'MODULE_TEST' ||
    step.type === 'FUNCTIONAL_TEST'
  ) return 'test-incomplete';
  return step.type === 'CODE' ? 'functional-gap' : 'quality-shortfall';
}

function fallbackExecutionFailure(reason?: string) {
  return {
    kind: 'execution' as const,
    category: 'internal' as const,
    code: 'unclassified_execution_failure',
    message: reason ?? 'Step execution failed.',
    retryable: true,
    switchProvider: false,
  };
}

/** A stop for one of the processor's own reasons: the typed fact, with the English rendering records keep. */
function stopFor(stop: RunStop): AttemptDisposition {
  return { action: 'stop', reason: recordedRunStop(stop), stop };
}
