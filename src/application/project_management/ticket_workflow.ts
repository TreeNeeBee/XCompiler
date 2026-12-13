import { createObjectEnvelope, reviseObjectEnvelope } from '../../domain/objects/object_envelope.js';
import { createObjectId, type ObjectId } from '../../domain/identity/object_id.js';
import { TicketAcceptanceVerdictSchema, type TicketAcceptanceVerdict } from '../../domain/tickets/ticket_review.js';
import { xcompilerBuildId } from '../identity/build_identity.js';
import {
  STEP_TYPE_ORDER,
  VERIFICATION_STEP_TYPES,
  stepDependsOn,
  stepSatisfiesDependency,
  type Step,
  type StepType,
} from '../../domain/steps/step.js';
import {
  TICKET_PRIORITY,
  TicketSchema,
  transitionTicket,
  type BugTicket,
  type BugVerificationContract,
  type ChangeRequestApplicationDecision,
  type ChangeRequestTicket,
  type EnhancementTicket,
  type Ticket,
  type TicketSource,
  type TicketSolution,
  type TicketWorkspaceBinding,
  type WorkTicket,
  type FailureIdentity,
  changeRequestHopKey,
  failureIdentityKey,
  isChangeRequestPropagationPending,
  isDiagnosisWithdrawn,
  linkDuplicateBugs,
} from '../../domain/tickets/ticket.js';
import { ChangelistSchema, type Changelist } from '../../domain/evidence/evidence.js';
import type { DomainObjectRepositoryPort } from '../../domain/ports/repository.js';
import { capabilitiesForStep } from '../../domain/workflow/role_profile.js';
import { RoleRegistry } from './role_registry.js';
import { ProjectStateService } from './project_state_service.js';
import { TicketLifecycleService, releaseCapacityFor } from './ticket_lifecycle_service.js';
import { TicketTraceService } from './ticket_trace_service.js';
import { createDomainEvent } from '../observability/domain_event_factory.js';
import type { ActorRegistration } from '../../domain/project_management/index.js';
import type { PersistedDomainObject } from '../../domain/objects/persisted.js';
import { TicketCatalog } from './ticket_catalog.js';
import { TicketBlockerService } from './ticket_blocker_service.js';
import type { TestOutcome } from '../execution/test_outcome.js';
import {
  bugVerificationSatisfied,
  isPhaseDeliveryGateBug,
  isBugVerificationPrerequisite,
  passedTestSelectors,
} from './bug_verification.js';

export class TicketWorkflow {
  private readonly lifecycle: TicketLifecycleService;
  private readonly traces: TicketTraceService;
  private readonly catalog: TicketCatalog;
  private readonly blockers: TicketBlockerService;

  constructor(private readonly repository: DomainObjectRepositoryPort) {
    this.lifecycle = new TicketLifecycleService(repository);
    this.traces = new TicketTraceService(repository);
    this.catalog = new TicketCatalog(repository);
    this.blockers = new TicketBlockerService(repository);
  }

  async list(): Promise<Ticket[]> {
    return this.catalog.list();
  }

  async bugVerificationRequests(bug: BugTicket, tickets?: readonly Ticket[]): Promise<ChangeRequestTicket[]> {
    const requests = sourceChangeRequests(bug, tickets ?? await this.list());
    const state = new ProjectStateService(this.repository);
    const prerequisites = await Promise.all(requests.map(async (request) =>
      isBugVerificationPrerequisite(bug, await state.requireStep(request.targetStepId)) ? request : undefined));
    return prerequisites.filter((request): request is ChangeRequestTicket => request !== undefined);
  }

  async storyForStep(stepId: ObjectId): Promise<WorkTicket> {
    return this.catalog.storyForStep(stepId);
  }

  /** Applies PM's recorded duplicate decision without comparing or merging technical context. */
  async parkDuplicateBug(
    ticketId: ObjectId,
    originalTicketId: ObjectId,
    pmActorId: ObjectId,
    governanceObjects: readonly PersistedDomainObject[] = [],
  ): Promise<BugTicket> {
    const incoming = await this.requireTicket(ticketId);
    if (incoming.type !== 'bug') throw new Error(`Ticket ${incoming.name} is not a Bug`);
    if (incoming.duplicateOfTicketId) return incoming;
    const original = await this.requireTicket(originalTicketId);
    if (original.type !== 'bug') throw new Error(`Ticket ${original.name} is not a Bug`);
    if (!original.registeredAt || !incoming.registeredAt) {
      throw new Error('Duplicate Bugs must be registered before PM can link them');
    }
    if (original.state === 'closed' || original.state === 'cancelled' || original.duplicateOfTicketId) {
      throw new Error(`Bug ${original.name} is not an active authoritative duplicate target`);
    }
    const pm = await this.repository.read(pmActorId);
    if (pm.objectType !== 'actor-registration' || pm.roleId !== 'project-manager') {
      throw new Error(`Routing duplicate ${incoming.name} requires a registered Project Manager`);
    }
    const prepared = await this.lifecycle.prepareTransition(incoming, 'pending', {
      initiatorActorId: pm.id,
      pendingReason: 'duplicate',
      reasonCode: 'pm.duplicate_bug_parked',
      reason: `Project Manager linked ${incoming.name} to authoritative Bug ${original.name}.`,
      evidenceRefs: [original.id, ...governanceObjects.map((object) => object.id)],
    });
    const linked = linkDuplicateBugs(original, prepared.ticket as BugTicket);
    const tickets = await this.list();
    const edits: PersistedDomainObject[] = [];
    let updatedOriginal = linked.original;
    for (const waiter of tickets.filter(ticket => ticket.blockedByTicketIds.includes(incoming.id))) {
      const waitsForRepair = waiter.type === 'change-request' && waiter.id === incoming.parentTicketId &&
        !requiresCorrectiveHop(original, waiter.id, tickets);
      const changes = await this.blockers.prepareReleaseFrom(waiter, incoming.id,
        { replacementId: waitsForRepair ? original.id : undefined });
      for (const change of changes) {
        // Reporter replay can have parked the original itself on the incoming Bug.
        // Apply both edits to its single revision; it must never wait on itself.
        if (change.objectType === 'ticket' && change.type === 'bug' && change.id === original.id) {
          updatedOriginal = { ...change, duplicateTicketIds: linked.original.duplicateTicketIds };
        } else {
          edits.push(change);
        }
      }
    }
    await this.repository.commit(await mergeActorCapacityEdits(this.repository, [
      ...governanceObjects,
      updatedOriginal,
      ...edits,
      ...replaceTicket(prepared.objects, linked.duplicate),
      createDomainEvent({
        projectId: incoming.projectId,
        aggregate: { id: incoming.id, objectType: 'ticket' },
        eventType: 'ticket.duplicate_linked',
        payload: { originalTicketId: original.id },
        phaseId: incoming.phaseId,
        stepId: incoming.stepId,
        ticketId: incoming.id,
        correlationId: incoming.source.correlationId,
        causationId: original.id,
        objectRevision: linked.duplicate.revision,
      }),
    ]));
    return linked.duplicate;
  }

  async openBug(input: {
    creatorActorId: ObjectId;
    failedStep: Step;
    targetStep: Step;
    verificationStep: Step;
    kind: BugTicket['bugKind'];
    severity: BugTicket['severity'];
    message: string;
    summary: string;
    category: BugTicket['failure']['category'];
    code: string;
    retryable: boolean;
    switchProvider: boolean;
    details?: Record<string, unknown>;
    rawEvidenceRef?: string;
    tool?: string;
    exitCode?: number;
    statusCode?: number;
    correlationId: ObjectId;
    causationId?: ObjectId;
    parentChangeRequestId?: ObjectId;
    routingObjects?: readonly PersistedDomainObject[];
    sourceKind?: TicketSource['kind'];
    sourceExternalId?: string;
    workspaceBinding?: TicketWorkspaceBinding;
    identity: FailureIdentity;
    verificationContract: BugVerificationContract;
    awaitingVerification?: BugTicket;
  }): Promise<BugTicket> {
    assertBugContractInput(input);
    const creator = await this.repository.read(input.creatorActorId);
    if (creator.objectType !== 'actor-registration' || creator.projectId !== input.failedStep.projectId || creator.state !== 'active' ||
      creator.roleId === 'project-manager') throw new Error('Bug creator must be the registered verification Actor');
    const creatorProfile = (await new RoleRegistry(this.repository).resolve(creator.id)).profile;
    if (!capabilitiesForStep(input.failedStep.type).every(capability => creatorProfile.capabilities.includes(capability))) {
      throw new Error('Bug creator does not own the discovering verification work');
    }
    const targetStory = await this.storyForStep(input.targetStep.id);
    const parentChangeRequest = input.parentChangeRequestId
      ? await this.requireTicket(input.parentChangeRequestId)
      : undefined;
    if (parentChangeRequest && parentChangeRequest.type !== 'change-request') {
      throw new Error(`Bug parent ${parentChangeRequest.id} is not a Change Request`);
    }
    const causationTicket = input.causationId
      ? await this.ticketIfPresent(input.causationId)
      : undefined;
    const envelope = createObjectEnvelope({
      name: await this.nextName('BUG', input.targetStep.name.split('-')[0] ?? 'P'),
      objectType: 'ticket',
      projectId: input.targetStep.projectId,
    });
    const workspaceBinding = inheritedWorkspaceBinding(
      input.workspaceBinding ?? parentChangeRequest?.workspaceBinding ??
        causationTicket?.workspaceBinding ?? targetStory.workspaceBinding,
      envelope.createdAt,
    );
    const bug = TicketSchema.parse({
      ...envelope,
      type: 'bug',
      phaseId: input.targetStep.phaseId,
      stepId: input.failedStep.id,
      creatorActorId: input.creatorActorId,
      reporterActorId: input.creatorActorId,
      requiredCapabilities: capabilitiesForStep(input.targetStep.type, 'bug'),
      priority: severityPriority(input.severity),
      parentTicketId: parentChangeRequest?.id ?? targetStory.id,
      rootTicketId: targetStory.rootTicketId,
      description: input.summary,
      acceptance: [
        `Repair ${input.targetStep.name} without unrelated rewrites.`,
        `Propagate the accepted correction through Change Requests until ${input.verificationStep.name} passes.`,
        'Persist the verified solution to debug-wiki.',
      ],
      relatedTicketIds: [targetStory.id, ...(parentChangeRequest ? [parentChangeRequest.id] : []),
        ...(input.awaitingVerification ? [input.awaitingVerification.id] : [])],
      ...(workspaceBinding
        ? { workspaceBinding, workspaceBindingHistory: [workspaceBinding] }
        : {}),
      state: 'created',
      submittedAt: envelope.createdAt,
      source: {
        kind: input.sourceKind ?? 'runtime',
        correlationId: input.correlationId,
        causationId: input.causationId,
        externalId: input.sourceExternalId ?? input.failedStep.name,
      },
      bugKind: input.kind,
      maxAttempts: input.targetStep.maxAttempts,
      severity: input.severity,
      failure: {
        category: input.category,
        code: input.code,
        message: input.message,
        summary: input.summary,
        retryable: input.retryable,
        switchProvider: input.switchProvider,
        details: input.details,
        rawEvidenceRef: input.rawEvidenceRef,
        failedStepId: input.failedStep.id,
        failedStepType: input.failedStep.type,
        targetStepId: input.targetStep.id,
        targetStepType: input.targetStep.type,
        verificationStepId: input.verificationStep.id,
        verificationStepType: input.verificationStep.type,
        tool: input.tool,
        exitCode: input.exitCode,
        statusCode: input.statusCode,
        identity: input.identity,
      },
      verificationContract: input.verificationContract,
    }) as BugTicket;
    const blockedStory = await this.blockers.prepareWorkIfLive(targetStory, bug.id, 'defect');
    // A defect found by a verification Step blocks that Step's own Story too: its verdict cannot be
    // trusted until the repair lands. Leaving it in progress would also keep the verifying actor's
    // capacity held while the correction is routed back through the very same Step.
    const failedStory = input.failedStep.id === input.targetStep.id
      ? undefined
      : await this.storyForStep(input.failedStep.id);
    const blockedFailedStory = failedStory
      ? await this.blockers.prepareWorkIfLive(failedStory, bug.id, 'defect')
      : undefined;
    const blockedParent = parentChangeRequest
      ? await this.blockers.prepare(parentChangeRequest, bug.id, 'defect')
      : undefined;
    const blockedVerification = input.awaitingVerification
      ? await this.blockers.prepare(input.awaitingVerification, bug.id, 'defect') : [];
    await this.repository.commit([
      ...(input.routingObjects ?? []),
      bug,
      ...await mergeActorCapacityEdits(this.repository, [
        ...blockedStory, ...(blockedFailedStory ?? []), ...(blockedParent ?? []), ...blockedVerification,
      ]),
    ]);
    return bug;
  }

  async openEnhancement(input: {
    creatorActorId: ObjectId;
    sourceStep: Step;
    targetStep: Step;
    verificationStep: Step;
    kind: EnhancementTicket['enhancementKind'];
    finding: string;
    affectedArtifacts?: string[];
    sourceQualityAssessmentId?: ObjectId;
    modelFeedbackExcluded?: true;
    sourceBugTicketId?: ObjectId;
    parentChangeRequestId?: ObjectId;
    correlationId: ObjectId;
    causationId?: ObjectId;
    routingObjects?: readonly PersistedDomainObject[];
    sourceKind?: TicketSource['kind'];
    sourceExternalId?: string;
    workspaceBinding?: TicketWorkspaceBinding;
  }): Promise<EnhancementTicket> {
    const targetStory = await this.storyForStep(input.targetStep.id);
    const parentChangeRequest = input.parentChangeRequestId
      ? await this.requireTicket(input.parentChangeRequestId)
      : undefined;
    if (parentChangeRequest && parentChangeRequest.type !== 'change-request') {
      throw new Error(`Enhancement parent ${parentChangeRequest.id} is not a Change Request`);
    }
    const sourceBug = input.sourceBugTicketId
      ? await this.requireTicket(input.sourceBugTicketId)
      : undefined;
    if (sourceBug && sourceBug.type !== 'bug') {
      throw new Error(`Enhancement source ${sourceBug.id} is not a Bug`);
    }
    const tickets = await this.list();
    const causationTicket = tickets.find(ticket => ticket.id === input.causationId);
    const existing = tickets.find((ticket): ticket is EnhancementTicket =>
      ticket.type === 'enhancement' &&
      ticket.state !== 'closed' &&
      ticket.state !== 'cancelled' &&
      ticket.projectId === input.targetStep.projectId &&
      ticket.parentTicketId === (parentChangeRequest?.id ?? targetStory.id) &&
      ticket.stepId === input.sourceStep.id &&
      ticket.targetStepId === input.targetStep.id &&
      ticket.enhancementKind === input.kind &&
      ticket.sourceQualityAssessmentId === input.sourceQualityAssessmentId &&
      ticket.modelFeedbackExcluded === input.modelFeedbackExcluded &&
      ticket.sourceBugTicketId === input.sourceBugTicketId &&
      ticket.finding === input.finding,
    );
    if (existing) {
      const reporter = await this.prepareEnhancementReporter(existing, causationTicket, input.sourceStep, input.targetStep);
      if (reporter.length) await this.repository.commit([...(input.routingObjects ?? []), ...reporter]);
      return existing;
    }
    const envelope = createObjectEnvelope({
      name: await this.nextName('ENH', input.targetStep.name.split('-')[0] ?? 'P'),
      objectType: 'ticket',
      projectId: input.targetStep.projectId,
    });
    const workspaceBinding = inheritedWorkspaceBinding(
      input.workspaceBinding ?? parentChangeRequest?.workspaceBinding ??
        causationTicket?.workspaceBinding ?? targetStory.workspaceBinding,
      envelope.createdAt,
    );
    const enhancement = TicketSchema.parse({
      ...envelope,
      type: 'enhancement',
      phaseId: input.targetStep.phaseId,
      stepId: input.sourceStep.id,
      creatorActorId: input.creatorActorId,
      reporterActorId: input.creatorActorId,
      requiredCapabilities: capabilitiesForStep(input.targetStep.type, 'enhancement'),
      priority: TICKET_PRIORITY.high,
      parentTicketId: parentChangeRequest?.id ?? targetStory.id,
      rootTicketId: targetStory.rootTicketId,
      description: input.finding,
      acceptance: [input.finding, `Pass ${input.verificationStep.name}.`],
      relatedTicketIds: [
        targetStory.id,
        ...(parentChangeRequest ? [parentChangeRequest.id] : []),
        ...(sourceBug ? [sourceBug.id] : []),
      ],
      ...(workspaceBinding
        ? { workspaceBinding, workspaceBindingHistory: [workspaceBinding] }
        : {}),
      maxAttempts: input.targetStep.maxAttempts,
      state: 'created',
      submittedAt: envelope.createdAt,
      source: {
        kind: input.sourceKind ?? 'quality-gate',
        correlationId: input.correlationId,
        causationId: input.causationId,
        externalId: input.sourceExternalId ?? input.sourceStep.name,
      },
      enhancementKind: input.kind,
      finding: input.finding,
      affectedArtifacts: input.affectedArtifacts ?? [],
      sourceQualityAssessmentId: input.sourceQualityAssessmentId,
      modelFeedbackExcluded: input.modelFeedbackExcluded,
      sourceBugTicketId: input.sourceBugTicketId,
      targetStepId: input.targetStep.id,
      verificationStepId: input.verificationStep.id,
    }) as EnhancementTicket;
    const blockedStory = await this.blockers.prepareWorkIfLive(
      targetStory,
      enhancement.id,
      'quality-gap',
    );
    const blockedParent = parentChangeRequest
      ? await this.blockers.prepare(parentChangeRequest, enhancement.id, 'quality-gap')
      : undefined;
    const blockedSourceBug = sourceBug
      ? await this.blockers.prepare(sourceBug, enhancement.id, 'quality-gap')
      : undefined;
    const reporter = await this.prepareEnhancementReporter(enhancement, causationTicket, input.sourceStep, input.targetStep);
    await this.repository.commit([
      ...(input.routingObjects ?? []),
      enhancement,
      ...await mergeActorCapacityEdits(this.repository, [
        ...blockedStory, ...(blockedParent ?? []), ...(blockedSourceBug ?? []), ...reporter,
      ]),
    ]);
    return enhancement;
  }

  /** The Story that actually reported the gap yields to its upstream repair. Other callers have their own hand-off. */
  private async prepareEnhancementReporter(
    enhancement: EnhancementTicket, reporter: Ticket | undefined, source: Step, target: Step,
  ): Promise<PersistedDomainObject[]> {
    if (enhancement.solution || enhancement.changeRequestTicketIds.length ||
        !['created', 'in_progress', 'reopened'].includes(enhancement.state) ||
        reporter?.type !== 'story' || reporter.workKind !== 'v-model-step' ||
        reporter.stepId !== source.id ||
        reporter.phaseId !== enhancement.phaseId || reporter.projectId !== enhancement.projectId ||
        source.id === target.id || source.phaseId !== target.phaseId || source.projectId !== target.projectId ||
        (reporter.state !== 'in_progress' && !(reporter.state === 'pending' && reporter.pendingReason === 'quality-gap')) ||
        reporter.blockedByTicketIds.includes(enhancement.id)) return [];
    const steps = (await this.repository.list({ objectType: 'step', projectId: enhancement.projectId }))
      .filter((object): object is Step => object.objectType === 'step' && object.phaseId === source.phaseId);
    if (stepDependsOn(target, source.id, new Map(steps.map(step => [step.id, step])))) return [];
    return this.blockers.prepareWorkIfLive(reporter, enhancement.id, 'quality-gap');
  }

  /** Recover the missing hand-off of an unstarted repair before an exhausted Story can be dispatched again. */
  async restoreEnhancementReportingStories(phaseId: ObjectId): Promise<void> {
    const state = new ProjectStateService(this.repository);
    const phase = await state.requirePhase(phaseId);
    const tickets = (await this.repository.list({ objectType: 'ticket', projectId: phase.projectId }))
      .filter((object): object is Ticket => object.objectType === 'ticket' && object.phaseId === phaseId);
    const storyIds = new Set(tickets.filter(ticket => ticket.type === 'story').map(ticket => ticket.id));
    for (const ticket of tickets) {
      if (ticket.type !== 'enhancement' || ticket.state !== 'created' || ticket.attempts !== 0 ||
          !ticket.stepId || !ticket.source.causationId || !storyIds.has(ticket.source.causationId)) continue;
      const reporter = await this.requireTicket(ticket.source.causationId);
      if (reporter.blockedByTicketIds.includes(ticket.id)) continue;
      const source = await state.requireStep(ticket.stepId);
      const target = await state.requireStep(ticket.targetStepId);
      const blocked = await this.prepareEnhancementReporter(ticket, reporter, source, target);
      if (!blocked.length) continue;
      const routing = reporter.state === 'in_progress' ? state.prepareCorrectiveRouting(source, target, 'quality-gap').objects : [];
      await this.repository.commit([...routing, ...blocked]);
    }
  }

  /**
   * A Change Request that asks HIGH_LEVEL_DESIGN for packages a later Step turned out to need.
   *
   * Distinct from the corrective chain: nothing failed and nothing is being repaired. The Step
   * discovered a requirement the accepted design did not anticipate, so this opens against the
   * design directly rather than descending from a Bug, and its source is the Step that asked.
   */
  async openDependencyChangeRequest(input: {
    creatorActorId: ObjectId;
    requestingStepId: ObjectId;
    /** The Ticket whose attempt raised the request; parked so it stops holding its role's capacity. */
    requestingTicket?: Ticket;
    /**
     * `request` asks the manifest owner to change the dependency set. `recheck` tells a downstream
     * Step the set already changed and asks whether its own work still holds — it owns no part of
     * the manifest and must not be handed the request's instructions.
     */
    kind?: 'request' | 'recheck';
    targetStep: Step;
    packages: string[];
    reason: string;
    correlationId: ObjectId;
    sourceKind?: TicketSource['kind'];
    sourceExternalId?: string;
    /** Previous downstream re-check in the same dependency-change chain. */
    parentChangeRequestId?: ObjectId;
  }): Promise<ChangeRequestTicket> {
    const existing = await this.findOpenDependencyRequest(
      input.targetStep,
      input.packages,
      input.requestingStepId,
    );
    if (existing) return existing;
    // The work that discovered the need is the source; the request stands on its own rather than
    // descending from a defect, so it is also the root of its own thread.
    const requester = await this.storyForStep(input.requestingStepId);
    const requestingTicket = input.requestingTicket
      ? await this.requireTicket(input.requestingTicket.id)
      : undefined;
    const envelope = createObjectEnvelope({
      name: await this.nextName('DEP', input.targetStep.name.split('-')[0] ?? 'P'),
      objectType: 'ticket',
      projectId: input.targetStep.projectId,
    });
    const summary = `Dependencies required downstream: ${input.packages.join(', ')}`;
    const workspaceBinding = inheritedWorkspaceBinding(
      requestingTicket?.workspaceBinding ?? requester.workspaceBinding,
      envelope.createdAt,
    );
    const request = TicketSchema.parse({
      ...envelope,
      type: 'change-request',
      changeKind: 'dependency',
      phaseId: input.targetStep.phaseId,
      stepId: input.targetStep.id,
      creatorActorId: input.creatorActorId,
      requiredCapabilities: capabilitiesForStep(input.targetStep.type, 'change-request'),
      priority: TICKET_PRIORITY.high,
      parentTicketId: requester.id,
      description: `${summary}. ${input.reason}`,
      acceptance: input.kind === 'recheck'
        ? [
            `Confirm ${input.targetStep.name} still holds against the changed dependency set.`,
            'Record an explicit not-applicable disposition when nothing here is affected.',
          ]
        : [
            'Check the requested packages against the accepted dependency set for compatibility.',
            'Update the manifest through add_dependency so the sandbox is rebuilt with them.',
          ],
      dependencyTicketIds: [],
      state: 'created',
      submittedAt: envelope.createdAt,
      source: {
        kind: input.sourceKind ?? 'runtime',
        correlationId: input.correlationId,
        causationId: requester.id,
        externalId: input.sourceExternalId,
      },
      rootTicketId: requester.rootTicketId,
      relatedTicketIds: [requester.id],
      ...(workspaceBinding
        ? { workspaceBinding, workspaceBindingHistory: [workspaceBinding] }
        : {}),
      sourceTicketIds: [requester.id],
      parentChangeRequestId: input.parentChangeRequestId,
      triggerStepId: input.requestingStepId,
      sourceStepId: input.requestingStepId,
      targetStepId: input.targetStep.id,
      propagationStepIds: [input.targetStep.id],
      contractDelta: {
        summary,
        before: [],
        after: input.packages.map((name) => `${name} is available to the project`),
        affectedArtifacts: ['package.json'],
      },
      // A re-check hop owns none of the manifest and cannot call add_dependency. Handing it the
      // request's plan told a CODE Step to "add cron after a compatibility check" when cron was
      // already installed — nothing to do, no stated way to conclude, and it listed directories
      // until the no-progress guard stopped it.
      implementationPlan: input.kind === 'recheck'
        ? [
            `Check this Step's artifacts and tests against the accepted dependency change (${input.packages.join(', ')}).`,
            'Apply only what this Step owns; if nothing here is affected, record that as the outcome.',
          ]
        : [`Add ${input.packages.join(', ')} after a compatibility check.`],
      verificationGate: input.kind === 'recheck'
        ? [`${input.targetStep.name} still holds against the changed dependency set.`]
        : ['The sandbox rebuilds and the requesting Step can resolve the packages.'],
    }) as ChangeRequestTicket;
    await this.repository.insert(request, request.state);
    // The work that raised the request cannot proceed until the design answers, and a Ticket that
    // cannot proceed must not hold its role's capacity. A CODE Bug left `in_progress` here kept the
    // developer's only slot, and the re-check Change Request the answer arrives as targets that same
    // Step — so the run aborted with no actor able to take it.
    if (requestingTicket) {
      await this.repository.commit(
        await this.blockers.prepare(requestingTicket, request.id, 'dependency'),
      );
    }
    return request;
  }

  private async findOpenDependencyRequest(
    target: Step,
    packages: readonly string[],
    requestingStepId: ObjectId,
  ): Promise<ChangeRequestTicket | undefined> {
    const wanted = new Set(packages);
    const objects = await this.repository.list({ objectType: 'ticket', projectId: target.projectId });
    return objects.find((object): object is ChangeRequestTicket =>
      object.objectType === 'ticket' &&
      object.type === 'change-request' &&
      object.targetStepId === target.id &&
      object.sourceStepId === requestingStepId &&
      object.state !== 'closed' &&
      object.state !== 'cancelled' &&
      object.contractDelta.after.every((line) => wanted.has(line.split(' ')[0] ?? '')) &&
      object.contractDelta.after.length === wanted.size);
  }

  async openChangeRequest(input: {
    changeKind?: Exclude<ChangeRequestTicket['changeKind'], 'dependency'>;
    independentSourceDelivery?: true;
    creatorActorId: ObjectId;
    sourceTicketIds: ObjectId[];
    triggerStepId: ObjectId;
    sourceStepId: ObjectId;
    /** The one Step this CR is applied to; the chain grows a child per Step, not a list. */
    targetStepId: ObjectId;
    propagationStepIds: ObjectId[];
    contractDelta: ChangeRequestTicket['contractDelta'];
    implementationPlan: string[];
    verificationGate: string[];
    parentChangeRequestId?: ObjectId;
    dependencyTicketIds?: ObjectId[];
    restoredStageRecheck?: true;
    sourceKind?: TicketSource['kind'];
    sourceExternalId?: string;
    correlationId?: ObjectId;
  }): Promise<ChangeRequestTicket> {
    const changeKind = input.changeKind ?? 'corrective';
    if (input.restoredStageRecheck && changeKind !== 'step-recheck') {
      throw new Error('Only a Step recheck can restore missed verification');
    }
    if (input.propagationStepIds.length === 0 || input.propagationStepIds[0] !== input.targetStepId) {
      throw new Error('Change Request propagation must start with its target Step');
    }
    const sourceTickets = await Promise.all(input.sourceTicketIds.map((id) => this.requireTicket(id)));
    const validSource = changeKind === 'corrective'
      ? (ticket: Ticket) => ticket.type === 'bug' || ticket.type === 'enhancement'
      : changeKind === 'step-recheck'
        ? (ticket: Ticket) => ticket.type === 'change-request' && ticket.state === 'closed' &&
          ticket.stageClosure !== undefined && ticket.id === input.parentChangeRequestId
      : changeKind === 'work-correction'
        ? (ticket: Ticket) => ticket.type !== 'epic'
        : (ticket: Ticket) => ticket.type === 'story' || ticket.type === 'task';
    if (sourceTickets.length === 0 || sourceTickets.some((ticket) => !validSource(ticket))) {
      throw new Error(changeKind === 'corrective'
        ? 'Corrective Change Request sources must be Bug or Enhancement Tickets'
        : 'Capability Change Request sources must be Story or Task Tickets');
    }
    const sources = sourceTickets;
    const correctiveSources = sources.filter((candidate): candidate is BugTicket | EnhancementTicket =>
      candidate.type === 'bug' || candidate.type === 'enhancement');
    const source = sources[0]!;
    if (sources.some((candidate) => candidate.projectId !== source.projectId || candidate.phaseId !== source.phaseId)) {
      throw new Error('Change Request sources must belong to the same Project and Phase');
    }
    const target = await this.validateChangeRequestScope(input, source);
    const state = new ProjectStateService(this.repository);
    if (input.independentSourceDelivery && (changeKind !== 'work-correction' || source.type !== 'change-request' ||
      STEP_TYPE_ORDER[(await state.requireStep(input.sourceStepId)).type] >= STEP_TYPE_ORDER[target.type])) {
      throw new Error('An independent source finding must correct a later Step from a Change Request');
    }
    if (changeKind === 'step-recheck' && source.type === 'change-request' &&
      (sources.length !== 1 || source.targetStepId !== input.sourceStepId ||
        STEP_TYPE_ORDER[(await state.requireStep(input.sourceStepId)).type] >= STEP_TYPE_ORDER[target.type])) {
      throw new Error('Step recheck must follow its accepted source delivery');
    }
    const parent = changeKind === 'contract-change' || changeKind === 'work-correction' || changeKind === 'step-recheck'
      ? source
      : source.parentTicketId
        ? await this.requireTicket(source.parentTicketId)
        : undefined;
    if (!parent || (changeKind !== 'work-correction' && !['story', 'task', 'change-request'].includes(parent.type))) {
      throw new Error(`Source Ticket ${source.id} does not belong to executable work`);
    }
    const hopKey = changeRequestHopKey({
      sourceStepId: input.sourceStepId,
      targetStepId: input.targetStepId,
      originFailedStepId: sources.find((candidate): candidate is BugTicket => candidate.type === 'bug')
        ?.failure.failedStepId,
      parentChangeRequestId: input.parentChangeRequestId,
    });
    const tickets = await this.list();
    const dependencies = [...new Set(input.dependencyTicketIds ?? [])];
    for (const dependencyId of dependencies) {
      const dependency = tickets.find(ticket => ticket.id === dependencyId);
      if (changeKind === 'step-recheck' && source.type === 'change-request' && dependency?.type === 'bug' &&
        source.sourceTicketIds.includes(dependency.id) &&
        STEP_TYPE_ORDER[(await state.requireStep(dependency.verificationContract.verificationStepId)).type] < STEP_TYPE_ORDER[target.type]) {
        continue;
      }
      if (dependency?.type !== 'change-request' || dependency.changeKind !== 'step-recheck' ||
        dependency.projectId !== source.projectId || dependency.phaseId !== source.phaseId ||
        dependency.parentChangeRequestId !== input.parentChangeRequestId ||
        STEP_TYPE_ORDER[(await state.requireStep(dependency.targetStepId)).type] >= STEP_TYPE_ORDER[target.type]) {
        throw new Error('Change Request replay dependency must be an earlier recheck of the same delivery');
      }
    }
    if (input.sourceExternalId && input.parentChangeRequestId) {
      const previous = tickets.find((ticket): ticket is ChangeRequestTicket => ticket.type === 'change-request' &&
        ticket.projectId === source.projectId && ticket.phaseId === source.phaseId &&
        ticket.source.externalId === input.sourceExternalId && ticket.parentChangeRequestId === input.parentChangeRequestId);
      if (previous) {
        if (previous.targetStepId !== input.targetStepId || previous.changeKind !== changeKind ||
          previous.creatorActorId !== input.creatorActorId || !sameIds(previous.sourceTicketIds, input.sourceTicketIds) ||
          canonicalJson(previous.contractDelta) !== canonicalJson(input.contractDelta) ||
          !sameIds(previous.dependencyTicketIds, dependencies)) {
          throw new Error('Change Request identity is already bound to a different contract');
        }
        return previous;
      }
    }
    const open = tickets.filter((ticket): ticket is ChangeRequestTicket =>
      ticket.type === 'change-request' && ticket.state !== 'closed' && ticket.state !== 'cancelled',
    );
    const sameSource = open.find((ticket) =>
      ticket.changeKind === changeKind &&
      sameIds(ticket.sourceTicketIds, sources.map((candidate) => candidate.id)) &&
      ticket.parentChangeRequestId === input.parentChangeRequestId &&
      (changeKind === 'work-correction' || changeKind === 'step-recheck'
        ? ticket.source.externalId === input.sourceExternalId
        : changeKind === 'corrective' ||
        (ticket.targetStepId === input.targetStepId &&
          ticket.contractDelta.summary === input.contractDelta.summary)),
    );
    if (sameSource) {
      if (input.independentSourceDelivery && !sameSource.independentSourceDelivery && sameSource.attempts === 0) {
        // The same finding may already have been queued by an older Runtime as a blocking correction.
        // It has never run, so its inherited candidate is not evidence of work by the later owner.
        const independent = TicketSchema.parse({
          ...sameSource, ...reviseObjectEnvelope(sameSource), independentSourceDelivery: true, workspaceBinding: undefined,
        }) as ChangeRequestTicket;
        await this.repository.commit([
          independent,
          ...await this.blockers.prepareReleaseFrom(source, sameSource.id, { resume: false }),
        ]);
        return independent;
      }
      if (changeKind === 'corrective' && sameSource.state !== 'rejected') {
        for (const candidate of correctiveSources) {
          if (candidate.state !== 'in_progress') continue;
          await this.repository.commit(await this.prepareSourceChangeRequest(candidate, sameSource));
          await this.blockers.releaseFrom(await this.requireTicket(sameSource.id), candidate.id, { resume: false });
        }
      }
      return await this.requireTicket(sameSource.id) as ChangeRequestTicket;
    }
    const sameHop = open.find((ticket) =>
      ticket.changeKind === changeKind && ticket.state !== 'deliver' && ticket.state !== 'rejected' &&
      // Folding a source into a hop that waits on that source would park both sides.
      !correctiveSources.some(source => ticket.blockedByTicketIds.includes(source.id)) &&
      ticket.creatorActorId === input.creatorActorId &&
      changeRequestHopKey({
        sourceStepId: ticket.sourceStepId,
        targetStepId: ticket.targetStepId,
        originFailedStepId: ticket.originFailures[0]?.failedStepId,
        parentChangeRequestId: ticket.parentChangeRequestId,
      }) === hopKey,
    );
    if (sameHop && changeKind === 'corrective') {
      return await this.mergeChangeRequestHop(
        sameHop,
        correctiveSources,
        input.contractDelta,
        input.propagationStepIds,
      );
    }
    const phaseName = changeKind === 'step-recheck'
      ? (await state.requirePhase(source.phaseId)).name
      : parent.name.split('-')[0] ?? 'P';
    const envelope = createObjectEnvelope({
      name: await this.nextName('CR', phaseName),
      objectType: 'ticket',
      projectId: source.projectId,
    });
    const workspaceBinding = changeKind === 'step-recheck' || input.independentSourceDelivery
      ? undefined
      : inheritedWorkspaceBinding(source.workspaceBinding, envelope.createdAt);
    const request = TicketSchema.parse({
      ...envelope,
      type: 'change-request',
      changeKind,
      independentSourceDelivery: input.independentSourceDelivery,
      restoredStageRecheck: input.restoredStageRecheck,
      phaseId: source.phaseId,
      // The CR works on its target Step, so it is routed to whoever owns that Step — not to the
      // role that happened to open it. A chain crosses roles by design.
      stepId: input.targetStepId,
      creatorActorId: input.creatorActorId,
      requiredCapabilities: capabilitiesForStep(target.type, 'change-request'),
      priority: source.priority,
      parentTicketId: parent.id,
      rootTicketId: source.rootTicketId,
      description: input.contractDelta.summary,
      acceptance: input.verificationGate,
      dependencyTicketIds: dependencies,
      relatedTicketIds: sources.map((candidate) => candidate.id),
      ...(workspaceBinding
        ? { workspaceBinding, workspaceBindingHistory: [workspaceBinding] }
        : {}),
      state: 'created',
      submittedAt: envelope.createdAt,
      source: {
        kind: changeKind === 'contract-change'
          ? input.sourceKind ?? source.source.kind
          : 'runtime',
        correlationId: input.correlationId ?? source.source.correlationId,
        causationId: source.id,
        externalId: input.sourceExternalId,
      },
      sourceTicketIds: sources.map((candidate) => candidate.id),
      maxAttempts: source.maxAttempts,
      parentChangeRequestId: input.parentChangeRequestId,
      triggerStepId: input.triggerStepId,
      sourceStepId: input.sourceStepId,
      targetStepId: input.targetStepId,
      propagationStepIds: [...input.propagationStepIds],
      originFailures: sources
        .filter((candidate): candidate is BugTicket => candidate.type === 'bug')
        .map((candidate) => candidate.failure),
      contractDelta: input.contractDelta,
      implementationPlan: input.implementationPlan,
      verificationGate: input.verificationGate,
    }) as ChangeRequestTicket;
    // Handing the source over happens once, at the head of the chain. A child CR carries the same
    // delta one Step further; by then the source is already blocked behind the chain and is not
    // in progress to hand off again.
    //
    // `parentChangeRequestId` alone cannot decide that, because it carries two relationships. It is
    // the previous hop of this chain only when the parent CR was opened against this same source
    // Ticket. When a Bug is raised inside a failing CR, that CR is recorded as the Bug's parent too
    // — but the Bug is a source in its own right, and the CR it propagates is the head of a new
    // chain whose source has never been handed off. Skipping the hand-off there also skips the
    // `changeRequestTicketIds` back-link, which is what keeps the Bug schedulable forever.
    const chainParent = input.parentChangeRequestId
      ? await this.requireTicket(input.parentChangeRequestId)
      : undefined;
    const continuesChain = chainParent?.type === 'change-request' &&
      sameIds(chainParent.sourceTicketIds, sources.map((candidate) => candidate.id));
    const sourceObjects = continuesChain || changeKind !== 'corrective' ? [] : (await Promise.all(
      correctiveSources.map((candidate) => this.prepareSourceChangeRequest(candidate, request)),
    )).flat();
    const workBlocks = changeKind === 'work-correction' && !input.independentSourceDelivery
      ? (await Promise.all(sources.filter(candidate => !continuesChain || candidate.type !== 'bug' ||
        isBugVerificationPrerequisite(candidate, target))
        .map((candidate) => candidate.type === 'story' || candidate.type === 'task'
        ? this.blockers.prepareWorkIfLive(candidate, request.id, 'quality-gap')
        : this.blockers.prepare(candidate, request.id, 'quality-gap')))).flat()
      : [];
    await this.repository.commit([request, ...sourceObjects, ...workBlocks]);
    return request;
  }

  /**
   * Fold a second Bug's propagation into the hop that already carries it.
   *
   * The two chains are the same correction arriving at the same Step from the same failure, so the
   * target Step should verify the combined contract once rather than twice. Nothing is discarded:
   * the incoming source is cross-referenced, its changelists join the union the target will apply,
   * and its summary is kept alongside the existing one when the two disagree — two Bugs can reach
   * one Step for reasons that are not the same reason, and the Step needs both to know what it is
   * verifying. When they agree, repeating the sentence would only cost context.
   */
  private async mergeChangeRequestHop(
    existing: ChangeRequestTicket,
    sources: readonly (BugTicket | EnhancementTicket)[],
    incoming: ChangeRequestTicket['contractDelta'],
    incomingPropagationStepIds: readonly ObjectId[],
  ): Promise<ChangeRequestTicket> {
    const summaries = dedupeStrings([existing.contractDelta.summary, incoming.summary]);
    const propagationStepIds = await this.orderStepIds([
      ...existing.propagationStepIds,
      ...incomingPropagationStepIds,
    ]);
    const merged = TicketSchema.parse({
      ...existing,
      ...reviseObjectEnvelope(existing),
      relatedTicketIds: dedupeStrings([...existing.relatedTicketIds, ...sources.map((source) => source.id)]),
      sourceTicketIds: dedupeStrings([...existing.sourceTicketIds, ...sources.map((source) => source.id)]),
      changelistIds: dedupeStrings([
        ...existing.changelistIds,
        ...sources.flatMap((source) => source.changelistIds),
      ]),
      originFailures: dedupeFailures([
        ...existing.originFailures,
        ...sources.filter((source): source is BugTicket => source.type === 'bug').map((source) => source.failure),
      ]),
      propagationStepIds,
      contractDelta: {
        ...existing.contractDelta,
        summary: summaries.join('\n'),
        before: dedupeStrings([...existing.contractDelta.before, ...incoming.before]),
        after: dedupeStrings([...existing.contractDelta.after, ...incoming.after]),
        affectedArtifacts: dedupeStrings([
          ...existing.contractDelta.affectedArtifacts,
          ...incoming.affectedArtifacts,
        ]),
      },
    }) as ChangeRequestTicket;
    // The incoming source still has to be handed off. Its Bug is blocked behind this hop exactly as
    // it would be behind a hop of its own, and the `changeRequestTicketIds` back-link is what makes
    // that true — without it the Bug stays schedulable forever and the merge trades one redundant
    // CR for one immortal Bug.
    const incomingSources = sources.filter((source) => !existing.sourceTicketIds.includes(source.id));
    const sourceObjects = (await Promise.all(
      incomingSources.map((source) => this.prepareSourceChangeRequest(source, merged)),
    )).flat();
    await this.repository.commit([merged, ...sourceObjects]);
    return merged;
  }

  private async orderStepIds(ids: readonly ObjectId[]): Promise<ObjectId[]> {
    const steps = await Promise.all([...new Set(ids)].map((id) => this.repository.read(id)));
    return steps
      .map((object) => {
        if (object.objectType !== 'step') throw new Error(`CR propagation target ${object.id} is not a Step`);
        return object;
      })
      .sort((left, right) => STEP_TYPE_ORDER[left.type] - STEP_TYPE_ORDER[right.type])
      .map((step) => step.id);
  }

  private async validateChangeRequestScope(
    input: {
      triggerStepId: ObjectId;
      sourceStepId: ObjectId;
      targetStepId: ObjectId;
      propagationStepIds: readonly ObjectId[];
    },
    source: Ticket,
  ): Promise<Step> {
    if (new Set(input.propagationStepIds).size !== input.propagationStepIds.length) {
      throw new Error('Change Request propagation Steps must be unique');
    }
    const ids = [...new Set([
      input.triggerStepId,
      input.sourceStepId,
      ...input.propagationStepIds,
    ])];
    const objects = await Promise.all(ids.map((id) => this.repository.read(id)));
    const steps = new Map<ObjectId, Step>();
    for (const object of objects) {
      if (object.objectType !== 'step') {
        throw new Error(`Change Request scope object ${object.id} is not a Step`);
      }
      if (object.projectId !== source.projectId || object.phaseId !== source.phaseId) {
        throw new Error('Change Request Steps must belong to the source Project and Phase');
      }
      steps.set(object.id, object);
    }
    const propagation = input.propagationStepIds.map((id) => steps.get(id)!);
    for (let index = 1; index < propagation.length; index += 1) {
      if (STEP_TYPE_ORDER[propagation[index - 1]!.type] >= STEP_TYPE_ORDER[propagation[index]!.type]) {
        throw new Error('Change Request propagation Steps must follow V-model order');
      }
    }
    return steps.get(input.targetStepId)!;
  }

  async setSolution(ticketId: ObjectId, solution: TicketSolution): Promise<Ticket> {
    let ticket = await this.requireTicket(ticketId);
    if (ticket.state === 'rejected' || isDiagnosisWithdrawn(ticket)) {
      throw new Error(`Ticket ${ticket.name} cannot accept a solution while its diagnosis is rejected or withdrawn`);
    }
    if (ticket.state === 'created' || ticket.state === 'reopened') {
      ticket = await this.saveTransition(ticket, 'in_progress');
    } else if (ticket.state === 'pending') {
      ticket = await this.saveTransition(ticket, 'in_progress');
    }
    const initiator = await this.processingActor(ticket);
    const eventType = solution.status === 'verified'
      ? 'verified'
      : solution.status === 'rejected'
        ? 'correction'
        : 'resolution_proposed';
    const built = await this.traces.build(ticket, [{
      eventType,
      initiatorActorId: initiator.id,
      initiatorRole: initiator.roleId,
      assignmentId: ticket.activeAssignmentId,
      fromOwnerActorId: initiator.id,
      toOwnerActorId: initiator.id,
      reasonCode: `ticket.solution_${solution.status}`,
      reason: `${initiator.name} recorded a ${solution.status} solution for ${ticket.name}.`,
      evidenceRefs: ticket.changelistIds,
      correlationId: ticket.source.correlationId,
      causationId: ticket.id,
    }]);
    const updated = TicketSchema.parse({ ...built.ticket, solution });
    await this.repository.commit([
      ...built.events,
      updated,
      createDomainEvent({
        projectId: ticket.projectId,
        aggregate: { id: ticket.id, objectType: 'ticket' },
        eventType: `ticket.solution_${solution.status}`,
        payload: { solutionStatus: solution.status },
        phaseId: ticket.phaseId,
        stepId: ticket.stepId,
        ticketId: ticket.id,
        correlationId: ticket.source.correlationId,
        causationId: ticket.id,
        objectRevision: updated.revision,
      }),
    ]);
    return updated;
  }

  async setDebugWikiCandidates(ticketId: ObjectId, entryIds: readonly string[]): Promise<BugTicket> {
    const ticket = await this.requireTicket(ticketId);
    if (ticket.type !== 'bug') throw new Error(`Ticket ${ticketId} is not a Bug`);
    const updated = TicketSchema.parse({
      ...ticket,
      ...reviseObjectEnvelope(ticket),
      debugWikiCandidateEntryIds: [...new Set(entryIds)],
    }) as BugTicket;
    await this.repository.update(updated, updated.state);
    return updated;
  }

  async prepareAttemptExtension(input: {
    ticket: Ticket;
    maxAttempts: number;
    pmActorId: ObjectId;
    decisionId: ObjectId;
    reason: string;
  }): Promise<{ ticket: Ticket; objects: PersistedDomainObject[] }> {
    if (input.maxAttempts <= input.ticket.maxAttempts) {
      throw new Error(`Attempt extension for ${input.ticket.name} must increase maxAttempts`);
    }
    const pm = await this.repository.read(input.pmActorId);
    if (pm.objectType !== 'actor-registration' || pm.roleId !== 'project-manager') {
      throw new Error(`Attempt extension for ${input.ticket.name} requires a registered Project Manager`);
    }
    const built = await this.traces.build(input.ticket, [{
      eventType: 'escalated',
      initiatorActorId: pm.id,
      initiatorRole: pm.roleId,
      assignmentId: input.ticket.activeAssignmentId,
      fromOwnerActorId: input.ticket.activeAssignmentId
        ? (await this.processingActor(input.ticket)).id
        : undefined,
      reasonCode: 'ticket.attempt_budget_extended',
      reason: input.reason,
      evidenceRefs: [input.decisionId],
      correlationId: input.ticket.source.correlationId,
      causationId: input.decisionId,
    }]);
    const ticket = TicketSchema.parse({
      ...built.ticket,
      maxAttempts: input.maxAttempts,
    });
    return {
      ticket,
      objects: [
        ...built.events,
        ticket,
        createDomainEvent({
          projectId: ticket.projectId,
          aggregate: { id: ticket.id, objectType: 'ticket' },
          eventType: 'ticket.attempt_budget_extended',
          payload: { previousMaxAttempts: input.ticket.maxAttempts, maxAttempts: input.maxAttempts },
          phaseId: ticket.phaseId,
          stepId: ticket.stepId,
          ticketId: ticket.id,
          correlationId: ticket.source.correlationId,
          causationId: input.decisionId,
          objectRevision: ticket.revision,
        }),
      ],
    };
  }

  async recordChange(input: {
    ticketId: ObjectId;
    stepId: ObjectId;
    summary: string;
    entries: Changelist['entries'];
    commit?: string;
    verification?: string[];
    verificationAssessmentId?: ObjectId;
    application?: ChangeRequestApplicationDecision;
  }): Promise<Changelist> {
    const ticket = await this.requireTicket(input.ticketId);
    if (ticket.state === 'rejected' || isDiagnosisWithdrawn(ticket)) {
      throw new Error(`Ticket ${ticket.name} cannot accept changes while its diagnosis is rejected or withdrawn`);
    }
    if (input.verificationAssessmentId) {
      const assessment = await this.repository.read(input.verificationAssessmentId);
      if (
        assessment.objectType !== 'quality-assessment' ||
        assessment.subject.objectType !== 'step' ||
        assessment.subject.id !== input.stepId ||
        !assessment.passed
      ) {
        throw new Error('Changelist verificationAssessmentId must reference a passing assessment for the same Step');
      }
    }
    const equivalent = await this.findEquivalentChangelist(ticket, input);
    if (equivalent) return equivalent;
    const envelope = createObjectEnvelope({
      name: `${ticket.name}-CL${String(ticket.changelistIds.length + 1).padStart(2, '0')}`,
      objectType: 'changelist',
      projectId: ticket.projectId,
    });
    const changelist = ChangelistSchema.parse({
      ...envelope,
      ticketId: ticket.id,
      stepId: input.stepId,
      entries: input.entries,
      commit: input.commit,
      summary: input.summary,
      verification: input.verification ?? [],
      toolchainBuildId: xcompilerBuildId(),
    });
    const initiator = await this.processingActor(ticket);
    const built = await this.traces.build(ticket, [{
      eventType: ticket.type === 'change-request' ? 'handed_off' : 'resolution_proposed',
      initiatorActorId: initiator.id,
      initiatorRole: initiator.roleId,
      assignmentId: ticket.activeAssignmentId,
      fromOwnerActorId: initiator.id,
      toOwnerActorId: initiator.id,
      reasonCode: 'ticket.changelist_recorded',
      reason: `${initiator.name} recorded Changelist ${changelist.name}: ${input.summary}`,
      evidenceRefs: [changelist.id, ...(input.verificationAssessmentId ? [input.verificationAssessmentId] : [])],
      correlationId: ticket.source.correlationId,
      causationId: changelist.id,
    }]);
    let updated = TicketSchema.parse({
      ...built.ticket,
      changelistIds: [...ticket.changelistIds, changelist.id],
    });
    if (updated.type === 'change-request') {
      updated = TicketSchema.parse({
        ...updated,
        applications: [
          ...updated.applications,
          {
            stepId: input.stepId,
            changelistId: changelist.id,
            verificationAssessmentId: input.verificationAssessmentId,
            appliedAt: new Date().toISOString(),
            ...(input.application ?? {
              outcome: 'applied' as const,
              reasonCategory: 'contract-applied' as const,
              inspectedArtifacts: [],
              evidence: [],
            }),
          },
        ],
      });
    }
    await this.repository.commit([
      changelist,
      ...built.events,
      updated,
      createDomainEvent({
        projectId: ticket.projectId,
        aggregate: { id: ticket.id, objectType: 'ticket' },
        eventType: 'ticket.changelist_recorded',
        payload: {
          changelistId: changelist.id,
          stepId: input.stepId,
          ...(ticket.type === 'change-request'
            ? { applicationOutcome: input.application?.outcome ?? 'applied' }
            : {}),
        },
        phaseId: ticket.phaseId,
        stepId: input.stepId,
        ticketId: ticket.id,
        correlationId: ticket.source.correlationId,
        causationId: changelist.id,
        objectRevision: updated.revision,
      }),
    ]);
    return changelist;
  }

  async deliverForReview(input: {
    ticketId: ObjectId; stepId: ObjectId; qualityAssessmentId: ObjectId;
    summary: string; entries: Changelist['entries']; commit?: string; verification?: string[];
    application?: ChangeRequestApplicationDecision;
  }): Promise<ChangeRequestTicket> {
    let ticket = await this.requireTicket(input.ticketId);
    if (ticket.type !== 'change-request') throw new Error('Only a CR records a Step gate delivery here');
    if (ticket.state === 'deliver') {
      const delivery = ticket.deliveries.at(-1);
      if (!delivery || delivery.stepId !== input.stepId || delivery.assessmentId !== input.qualityAssessmentId || delivery.candidateRevision !== input.commit) {
        throw new Error('A retained CR delivery cannot be replaced by another candidate');
      }
      return ticket;
    }
    await this.requirePassingStepAssessment(input.stepId, input.qualityAssessmentId, 'CR delivery requires its own passing assessment');
    if (ticket.changeKind === 'step-recheck') {
      const [step, assessment] = await Promise.all([
        new ProjectStateService(this.repository).requireStep(input.stepId),
        this.repository.read(input.qualityAssessmentId),
      ]);
      if (VERIFICATION_STEP_TYPES.some(type => type === step.type) &&
        (assessment.objectType !== 'quality-assessment' || assessment.scope !== 'full-step')) {
        throw new Error(`Required Step recheck ${step.name} must have a full passing verification assessment`);
      }
    }
    const change = await this.recordChange({ ...input, verificationAssessmentId: input.qualityAssessmentId });
    const actor = await this.processingActor(ticket);
    await this.setSolution(ticket.id, {
      status: 'proposed', approach: input.summary, rationale: ticket.contractDelta.summary,
      changes: input.entries.map(entry => entry.path), verification: input.verification ?? [], updatedAt: new Date().toISOString(),
    });
    ticket = await this.requireTicket(ticket.id);
    const prepared = await this.lifecycle.prepareTransition(ticket, 'deliver', {
      reasonCode: 'ticket.delivery_submitted', reason: 'Own delivery gate passed; candidate and assessment retained.',
      evidenceRefs: [change.id, input.qualityAssessmentId],
    });
    const delivered = TicketSchema.parse({ ...prepared.ticket, deliveries: [...ticket.deliveries, {
      requestId: createObjectId(), stepId: input.stepId, assessmentId: input.qualityAssessmentId,
      changelistId: change.id, candidateRevision: input.commit, submittedByActorId: actor.id, submittedAt: new Date().toISOString(),
    }] }) as ChangeRequestTicket;
    const state = new ProjectStateService(this.repository);
    const stepDelivery = state.prepareStepDelivery(await state.requireStep(input.stepId), input.qualityAssessmentId);
    await this.repository.commit([...replaceTicket(prepared.objects, delivered), ...stepDelivery]);
    return delivered;
  }

  async recordAcceptance(ticketId: ObjectId, reporterActorId: ObjectId, verdict: TicketAcceptanceVerdict): Promise<Ticket> {
    const ticket = await this.requireTicket(ticketId);
    const delivery = ticket.deliveries.at(-1);
    if (ticket.state !== 'deliver' || !delivery || ticket.reporterActorId !== reporterActorId) {
      throw new Error('Acceptance requires the current delivery and its reporter');
    }
    const previous = ticket.acceptanceRecords.find(record => record.requestId === delivery.requestId);
    if (previous) {
      if (canonicalJson(previous.verdict) !== canonicalJson(verdict)) throw new Error('A recorded reporter verdict is immutable');
      return ticket;
    }
    const reviewer = await this.repository.read(reporterActorId);
    if (reviewer.objectType !== 'actor-registration') throw new Error('Reporter is not a registered Actor');
    const built = await this.traces.build(ticket, [{ eventType: 'correction', initiatorActorId: reporterActorId, initiatorRole: reviewer.roleId,
      reasonCode: `ticket.reporter_${verdict.decision}`, reason: verdict.reason, evidenceRefs: verdict.evidenceRefs,
      correlationId: ticket.source.correlationId, causationId: ticket.id }]);
    const updated = TicketSchema.parse({ ...built.ticket, acceptanceRecords: [
      ...ticket.acceptanceRecords,
      { requestId: delivery.requestId, reporterActorId, verdict: TicketAcceptanceVerdictSchema.parse(verdict), recordedAt: new Date().toISOString() },
    ] });
    await this.repository.commit([...built.events, updated]);
    return updated;
  }

  /** Close a CR on the target Step's own retained gate; propagation has its own request. */
  async closeFromStageGate(ticketId: ObjectId): Promise<ChangeRequestTicket> {
    const ticket = await this.requireTicket(ticketId);
    if (ticket.type !== 'change-request') throw new Error('Stage closure requires a Change Request');
    if (ticket.state === 'closed') return ticket;
    const delivery = ticket.deliveries.at(-1);
    const application = ticket.applications.at(-1);
    const interrupted = ticket.state === 'pending' && ticket.pendingReason === 'interrupted';
    if ((ticket.state !== 'deliver' && !interrupted) || ticket.blockedByTicketIds.length > 0 ||
      !ticket.solution || !delivery || delivery.stepId !== ticket.targetStepId ||
      application?.stepId !== delivery.stepId || application.changelistId !== delivery.changelistId ||
      application.verificationAssessmentId !== delivery.assessmentId) {
      throw new Error(`Change Request ${ticket.name} requires its current passing Step delivery for stage closure`);
    }
    if (ticket.stageClosure) {
      if (ticket.stageClosure.deliveryRequestId !== delivery.requestId ||
        ticket.stageClosure.reporterActorId !== delivery.submittedByActorId) {
        throw new Error(`Change Request ${ticket.name} has a different stage closure delivery`);
      }
      return await this.closeVerified(ticket.id) as ChangeRequestTicket;
    }

    const [step, change, reporter] = await Promise.all([
      this.repository.read(delivery.stepId),
      this.repository.read(delivery.changelistId),
      this.repository.read(delivery.submittedByActorId),
    ]);
    if (step.objectType !== 'step' || step.projectId !== ticket.projectId || step.phaseId !== ticket.phaseId ||
      change.objectType !== 'changelist' || change.projectId !== ticket.projectId ||
      change.ticketId !== ticket.id || change.stepId !== step.id || change.commit !== delivery.candidateRevision ||
      reporter.objectType !== 'actor-registration' || reporter.projectId !== ticket.projectId) {
      throw new Error(`Change Request ${ticket.name} stage evidence does not match its Step and candidate`);
    }
    await this.requirePassingStepAssessment(step.id, delivery.assessmentId, 'CR stage closure requires its own passing assessment');

    const previousVerdict = ticket.acceptanceRecords.find(record =>
      record.requestId === delivery.requestId && record.verdict.decision === 'accept')?.verdict;
    const priorChildExists = previousVerdict?.propagation && (await this.list()).some(candidate =>
      candidate.type === 'change-request' && candidate.parentChangeRequestId === ticket.id &&
      candidate.source.externalId === `reporter-propagation:${delivery.requestId}`);
    const tookPropagationDecision = previousVerdict?.propagation === null || priorChildExists;
    const checkedAt = new Date().toISOString();
    const stageClosure = { deliveryRequestId: delivery.requestId, reporterActorId: reporter.id, checkedAt };
    const propagationReview = tookPropagationDecision ? undefined : {
      deliveryRequestId: delivery.requestId, requestId: createObjectId(), actorId: ticket.creatorActorId,
    };
    const built = await this.traces.build(ticket, [{
      eventType: 'verified',
      initiatorActorId: reporter.id,
      initiatorRole: reporter.roleId,
      reasonCode: 'ticket.cr_stage_gate_passed',
      reason: `${step.name} verified ${ticket.name} on its own delivery gate.`,
      evidenceRefs: [delivery.assessmentId, delivery.changelistId],
      correlationId: ticket.source.correlationId,
      causationId: ticket.id,
      occurredAt: checkedAt,
    }]);
    const verified = TicketSchema.parse({
      ...built.ticket,
      reporterActorId: reporter.id,
      stageClosure,
      propagationReview,
      solution: {
        ...ticket.solution,
        status: 'verified',
        verification: [...new Set([...ticket.solution.verification, delivery.assessmentId])],
        updatedAt: checkedAt,
      },
    });
    const stepDelivery = new ProjectStateService(this.repository).prepareStepDelivery(step, delivery.assessmentId);
    await this.repository.commit([...built.events, verified, ...stepDelivery, createDomainEvent({
      projectId: ticket.projectId,
      phaseId: ticket.phaseId,
      stepId: step.id,
      ticketId: ticket.id,
      aggregate: { id: ticket.id, objectType: 'ticket' },
      eventType: 'ticket.cr_stage_gate_passed',
      payload: {
        deliveryRequestId: delivery.requestId,
        assessmentId: delivery.assessmentId,
        priorReporterActorId: ticket.reporterActorId,
        reporterActorId: reporter.id,
        propagationRequestId: propagationReview?.requestId,
      },
      correlationId: ticket.source.correlationId,
      causationId: ticket.id,
      objectRevision: verified.revision,
    })]);
    return await this.closeVerified(ticket.id) as ChangeRequestTicket;
  }

  async completePropagationReview(ticketId: ObjectId, requestId: ObjectId): Promise<ChangeRequestTicket> {
    const ticket = await this.requireTicket(ticketId);
    if (ticket.type !== 'change-request' || ticket.state !== 'closed' ||
      ticket.propagationReview?.requestId !== requestId ||
      ticket.propagationReview.deliveryRequestId !== ticket.stageClosure?.deliveryRequestId) {
      throw new Error('Propagation completion requires the same closed Change Request and propagation request');
    }
    if (isChangeRequestPropagationPending(ticket)) {
      const review = ticket.propagationReview;
      const actor = await this.repository.read(review.actorId);
      if (actor.objectType !== 'actor-registration' || actor.projectId !== ticket.projectId) {
        throw new Error('Propagation reviewer is not a registered Actor of this Project');
      }
      const completedAt = new Date().toISOString();
      const built = await this.traces.build(ticket, [{
        eventType: 'correction',
        initiatorActorId: actor.id,
        initiatorRole: actor.roleId,
        reasonCode: 'ticket.cr_propagation_review_completed',
        reason: `Recorded the downstream propagation decision for ${ticket.name}.`,
        evidenceRefs: [review.requestId, review.deliveryRequestId],
        correlationId: ticket.source.correlationId,
        causationId: ticket.id,
        occurredAt: completedAt,
      }]);
      await this.repository.commit([...built.events,
        TicketSchema.parse({ ...built.ticket, propagationReview: { ...review, completedAt } }),
      ]);
    }
    return await this.closeVerified(ticket.id) as ChangeRequestTicket;
  }

  async closeVerified(
    ticketId: ObjectId,
    options: {
      verificationStep?: Step;
      testOutcomes?: readonly TestOutcome[];
      /** Passing Phase assessment that replayed a PM-intake Bug's external delivery gate. */
      phaseGateAssessmentId?: ObjectId;
    } = {},
  ): Promise<Ticket> {
    let ticket = await this.requireTicket(ticketId);
    let stepDelivery: PersistedDomainObject[] = [];
    if (isDiagnosisWithdrawn(ticket)) {
      throw new Error(`Withdrawn Ticket ${ticket.name} cannot be closed as verified`);
    }
    if (ticket.state === 'cancelled') {
      throw new Error(`Cancelled Ticket ${ticket.name} must be reopened before verified closure`);
    }
    if (ticket.state === 'rejected') {
      throw new Error(`Rejected Ticket ${ticket.name} requires a diagnosis review disposition before it can close`);
    }
    const request = ticket.type === 'change-request' ? ticket : undefined;
    if (request && request.state !== 'closed') {
      // Its own Step, and only that one. A downstream Step's evidence belongs to the child CR
      // opened for it, which closes on its own.
      const verified = request.applications.some((application) =>
        application.stepId === request.targetStepId && application.verificationAssessmentId);
      if (!verified) {
        throw new Error(
          `Change Request ${request.name} is missing a verified application for ${request.targetStepId}`,
        );
      }
      const delivery = request.deliveries.at(-1);
      const stageVerified = delivery && request.stageClosure &&
        delivery.stepId === request.targetStepId && request.stageClosure.deliveryRequestId === delivery.requestId &&
        request.stageClosure.reporterActorId === request.reporterActorId &&
        request.stageClosure.reporterActorId === delivery.submittedByActorId &&
        request.applications.some(application => application.stepId === delivery.stepId &&
          application.changelistId === delivery.changelistId && application.verificationAssessmentId === delivery.assessmentId);
      const accepted = delivery && request.acceptanceRecords.some(record =>
        record.requestId === delivery.requestId && record.reporterActorId === request.reporterActorId && record.verdict.decision === 'accept');
      if (!stageVerified && !accepted) return ticket;
    }
    if (ticket.type === 'bug' && ticket.state !== 'closed') {
      if (ticket.state !== 'deliver' || ticket.blockedByTicketIds.length > 0 ||
        (await this.processingActor(ticket)).id !== ticket.reporterActorId) return ticket;
      const prerequisites = await this.bugVerificationRequests(ticket);
      if (prerequisites.some(isUnacceptedVerificationRequest)) return ticket;
      const identity = failureIdentityKey(ticket.failure.identity);
      const latestRepair = await this.lastChangelistOn(ticket, ticket.failure.targetStepId);
      const verificationStepId = ticket.verificationContract.verificationStepId;
      const proof = [...ticket.verificationRecords].reverse().find(record =>
        record.failureIdentityKey === identity && record.reporterActorId === ticket.reporterActorId &&
        record.verificationStepId === verificationStepId &&
        prerequisites.every(request => record.acceptedChangeRequestIds.includes(request.id) && record.recordedAt >= request.updatedAt) &&
        (!latestRepair || record.recordedAt >= latestRepair.createdAt));
      if (!proof) return ticket;
      if (isPhaseDeliveryGateBug(ticket)) {
        if (!proof.phaseGateAssessmentId) return ticket;
        const phaseAssessment = await this.repository.read(proof.phaseGateAssessmentId);
        if (phaseAssessment.objectType !== 'quality-assessment' || !phaseAssessment.passed ||
          phaseAssessment.subject.objectType !== 'phase' || phaseAssessment.subject.id !== ticket.phaseId) return ticket;
        const check = phaseAssessment.phaseGateExecution?.originalCheck;
        if (check?.status !== 'passed' || check.ticketId !== ticket.id || check.failureIdentityKey !== identity) return ticket;
      }
      const assessment = await this.repository.read(proof.qualityAssessmentId);
      if (assessment.objectType !== 'quality-assessment' || !assessment.passed || assessment.scope !== 'full-step' ||
        assessment.subject.id !== ticket.verificationContract.verificationStepId) return ticket;
      const state = new ProjectStateService(this.repository);
      stepDelivery = state.prepareStepDelivery(await state.requireStep(verificationStepId), assessment.id);
    }
    if (ticket.solution?.status !== 'verified') {
      throw new Error(`Ticket ${ticket.name} cannot close without a verified solution`);
    }
    if (ticket.state !== 'closed') {
      const path: Array<'in_progress' | 'resolved' | 'closed'> = [];
      if (ticket.state === 'created' || ticket.state === 'pending' || ticket.state === 'reopened') {
        path.push('in_progress');
      }
      if (ticket.state !== 'resolved' && ticket.state !== 'deliver') path.push('resolved');
      path.push('closed');
      ticket = await this.lifecycle.transitionPath(ticket, path, {
        initiatorActorId: ticket.reporterActorId,
        reasonCode: 'ticket.verified_close',
        reason: ticket.type === 'change-request' && ticket.stageClosure
          ? `Ticket ${ticket.name} passed its target Step's verification gate and closed.`
          : `Ticket ${ticket.name} passed all verification gates and closed.`,
        evidenceRefs: [
          ...ticket.changelistIds,
          ...(ticket.solution?.verification ?? []),
          ...(options.phaseGateAssessmentId ? [options.phaseGateAssessmentId] : []),
        ],
      }, stepDelivery);
    }

    if (ticket.type === 'change-request') {
      if (isChangeRequestPropagationPending(ticket)) return ticket;
      await this.reconcileClosedRequestSources(ticket);
    }
    await this.blockers.release(ticket);
    await this.reconcileTerminalBugDuplicates(ticket);
    return ticket;
  }

  /** Parks a repaired corrective Ticket until the original verifier reruns, without blocking it. */
  /**
   * Reopens the Bug that was waiting for the gate which has just failed the same way again.
   *
   * A resolved Bug is one whose repair landed and whose verdict is outstanding. When the gate returns
   * that verdict as the same failure, the answer is no — and that belongs to the Ticket that asked,
   * not to a new one. Leaving it resolved strands it: nothing else will ever revisit a Ticket whose
   * verification already came back.
   */
  async reopenResolvedForRecurrence(input: {
    failedStep: Step;
    targetStep: Step;
    identity: FailureIdentity;
    reopenedByActorId: ObjectId;
    originalBugId?: ObjectId;
    awaitingVerification?: BugTicket;
    parentChangeRequestId?: ObjectId;
    routingObjects?: readonly PersistedDomainObject[];
  }): Promise<BugTicket | undefined> {
    const key = failureIdentityKey(input.identity);
    const parent = input.parentChangeRequestId
      ? await this.requireTicket(input.parentChangeRequestId)
      : undefined;
    if (parent && parent.type !== 'change-request') {
      throw new Error(`Bug recurrence parent ${parent.id} is not a Change Request`);
    }
    const waiting = (await this.list()).find((ticket): ticket is BugTicket =>
      ticket.type === 'bug' &&
      (!input.originalBugId || ticket.id === input.originalBugId) &&
      (ticket.state === 'resolved' || ticket.state === 'deliver' ||
        (ticket.state === 'pending' && ticket.pendingReason === 'change-request')) &&
      ticket.duplicateOfTicketId === undefined &&
      ticket.failure.targetStepId === input.targetStep.id &&
      failureIdentityKey(ticket.failure.identity) === key);
    if (!waiting) return undefined;
    // A repair that changed nothing, answered by the same failure, will be answered the same way
    // every time: the role is handed the same inputs and reaches the same conclusion. A live Phase
    // gate reopened one Bug six times this way, raising its attempt limit with each reopening, until
    // the user stopped the run. Refused before anything is written, so the Bug stays as it was.
    // Only this build's repair says so: another build's, or one that names none, is no evidence of
    // what this one will conclude, and counting it would stop a Bug for good once its cause is fixed.
    const lastRepair = await this.lastChangelistOn(waiting, input.targetStep.id);
    const prerequisites = await this.bugVerificationRequests(waiting);
    if (prerequisites.some(request => request.state === 'rejected')) return undefined;
    const changes = await Promise.all(prerequisites.flatMap(request => request.changelistIds).map(id => this.repository.read(id)));
    const changedPrerequisite = changes.some(change => change.objectType === 'changelist' && change.entries.length > 0 &&
      (!lastRepair || change.createdAt >= lastRepair.createdAt));
    if (lastRepair && lastRepair.entries.length === 0 && !changedPrerequisite && lastRepair.toolchainBuildId === xcompilerBuildId()) {
      throw new UnchangedRepairRecurrenceError({
        ticketName: waiting.name,
        targetStepName: input.targetStep.name,
        failureCode: waiting.failure.code,
        changelistName: lastRepair.name,
      });
    }

    const targetStory = await this.storyForStep(input.targetStep.id);
    const failedStory = input.failedStep.id === input.targetStep.id
      ? undefined
      : await this.storyForStep(input.failedStep.id);
    const prepared = await this.lifecycle.prepareTransition(waiting, waiting.state === 'pending' ? 'in_progress' : 'reopened', {
      initiatorActorId: input.reopenedByActorId,
      reasonCode: 'ticket.verification_returned_the_same_failure',
      reason: `${waiting.name} reopened: the gate it awaited reported the same failure again.`,
      evidenceRefs: [
        ...waiting.changelistIds,
        ...(input.routingObjects?.map((object) => object.id) ?? []),
        ...(parent ? [parent.id] : []),
      ],
    });
    const targetBlock = targetStory.blockedByTicketIds.includes(waiting.id)
      ? []
      : await this.blockers.prepareWorkIfLive(targetStory, waiting.id, 'defect');
    const failedBlock = !failedStory || failedStory.blockedByTicketIds.includes(waiting.id)
      ? []
      : await this.blockers.prepareWorkIfLive(failedStory, waiting.id, 'defect');
    const parentBlock = !parent || parent.blockedByTicketIds.includes(waiting.id)
      ? []
      : await this.blockers.prepare(parent, waiting.id, 'defect');
    const verification = input.awaitingVerification;
    const verificationBlock = verification && verification.id !== waiting.id && !verification.blockedByTicketIds.includes(waiting.id)
      ? await this.blockers.prepare(verification, waiting.id, 'defect') : [];
    await this.repository.commit([
      ...(input.routingObjects ?? []),
      ...await mergeActorCapacityEdits(this.repository,
        [...targetBlock, ...failedBlock, ...parentBlock, ...verificationBlock, ...prepared.objects]),
    ]);
    return prepared.ticket as BugTicket;
  }

  /** The most recent changelist this Ticket recorded on a Step, which is its last repair there. */
  private async lastChangelistOn(ticket: Ticket, stepId: ObjectId): Promise<Changelist | undefined> {
    for (const id of [...ticket.changelistIds].reverse()) {
      const object = await this.repository.read(id);
      if (object.objectType === 'changelist' && object.stepId === stepId) return object;
    }
    return undefined;
  }

  async awaitVerification(
    ticketId: ObjectId,
    stepVerification: { stepId: ObjectId; qualityAssessmentId: ObjectId },
  ): Promise<Ticket> {
    let ticket = await this.requireTicket(ticketId);
    if (ticket.type !== 'bug' && ticket.type !== 'enhancement') {
      throw new Error(`Ticket ${ticket.name} cannot wait for corrective verification`);
    }
    // The source proves its own delivery, then hands the original verdict to the reporter.
    await this.requirePassingStepAssessment(
      stepVerification.stepId,
      stepVerification.qualityAssessmentId,
      `${ticket.name} cannot await verification without a passing assessment of its own Step`,
    );
    if (ticket.state === 'in_progress' || ticket.state === 'resolved') {
      ticket = await this.lifecycle.transition(ticket, 'deliver', {
        reasonCode: 'ticket.awaiting_original_verification',
        reason: `${ticket.name} is repaired and awaits its original verification gate.`,
        evidenceRefs: ticket.changelistIds,
      });
    }
    if (ticket.type !== 'bug') await this.blockers.release(ticket);
    return ticket;
  }

  /** Persists the reporter's original-scope verification after its prerequisite changes are accepted. */
  async recordBugVerification(
    ticketId: ObjectId,
    step: Step,
    testOutcomes: readonly TestOutcome[],
    qualityAssessmentId: ObjectId,
    phaseGateAssessmentId?: ObjectId,
  ): Promise<BugTicket> {
    const ticket = await this.requireTicket(ticketId);
    if (ticket.type !== 'bug') throw new Error(`Ticket ${ticket.name} is not a Bug`);
    const actor = await this.processingActor(ticket);
    if (ticket.reporterActorId !== actor.id || ticket.state !== 'deliver' || !VERIFICATION_STEP_TYPES.some(type => type === step.type)) {
      throw new Error('Only the original verification reporter may accept a delivered Bug');
    }
    if (ticket.blockedByTicketIds.length > 0) return ticket;
    const assessment = await this.repository.read(qualityAssessmentId);
    if (assessment.objectType !== 'quality-assessment' || !assessment.passed || assessment.scope !== 'full-step' || assessment.subject.id !== step.id) {
      throw new Error('Bug acceptance requires a full passing assessment at its original verification Step');
    }
    const requests = await this.bugVerificationRequests(ticket);
    if (requests.some(isUnacceptedVerificationRequest)) {
      throw new Error('Bug acceptance must wait for closure and propagation of its prerequisite CRs');
    }
    const lastRepair = await this.lastChangelistOn(ticket, ticket.failure.targetStepId);
    if (requests.some(request => Date.parse(assessment.createdAt) <
      Date.parse(request.propagationReview?.completedAt ?? request.closedAt ?? request.updatedAt)) ||
      (lastRepair && step.id !== lastRepair.stepId && Date.parse(assessment.createdAt) < Date.parse(lastRepair.createdAt))) {
      throw new Error('Bug verification assessment predates the accepted repair');
    }
    if (!bugVerificationSatisfied(ticket, step, testOutcomes)) return ticket;
    const identityKey = failureIdentityKey(ticket.failure.identity);
    if (ticket.verificationRecords.some((record) =>
      record.failureIdentityKey === identityKey && record.qualityAssessmentId === qualityAssessmentId &&
      (!phaseGateAssessmentId || record.phaseGateAssessmentId === phaseGateAssessmentId))) {
      return ticket;
    }
    const updated = TicketSchema.parse({
      ...ticket,
      ...reviseObjectEnvelope(ticket),
      verificationRecords: [
        ...ticket.verificationRecords,
        {
          failureIdentityKey: identityKey,
          verificationStepId: step.id,
          verificationStepType: step.type,
          qualityAssessmentId,
          reporterActorId: actor.id,
          phaseGateAssessmentId,
          acceptedChangeRequestIds: requests.map(request => request.id).sort(),
          executedTestSelectors: passedTestSelectors(step, testOutcomes),
          recordedAt: new Date().toISOString(),
        },
      ],
    }) as BugTicket;
    await this.repository.commit([
      updated,
      createDomainEvent({
        projectId: ticket.projectId,
        aggregate: { id: ticket.id, objectType: 'ticket' },
        eventType: 'ticket.bug_verification_recorded',
        payload: {
          verificationStepId: step.id,
          qualityAssessmentId,
          failureIdentityKey: identityKey,
        },
        phaseId: ticket.phaseId,
        stepId: step.id,
        ticketId: ticket.id,
        correlationId: ticket.source.correlationId,
        causationId: qualityAssessmentId,
        objectRevision: updated.revision,
      }),
    ]);
    return updated;
  }

  /** Closes corrections discovered inside a CR only when that CR reruns their original gate. */
  /** Closes corrections discovered inside a CR only when that CR reruns their original gate. */
  /**
   * Closes Bugs parked for a verification that this Step just performed.
   *
   * A Bug handed to the Change Request under repair has no chain of its own, so no hop of its own
   * will ever prove it. Its contract names exactly one Step, and when that Step runs — whoever is
   * running it — the proof exists. Matching on the contract rather than on parentage is what lets a
   * Bug parked by one chain be closed by the chain that actually reached its gate.
   */
  async closeBugsProvenAt(
    projectId: ObjectId,
    step: Step,
    testOutcomes: readonly TestOutcome[],
    verification: readonly string[],
  ): Promise<ObjectId[]> {
    if (testOutcomes.length === 0) return [];
    const tickets = await this.list();
    const parked = tickets.filter((ticket): ticket is BugTicket =>
      ticket.type === 'bug' &&
      ticket.projectId === projectId &&
      ticket.state === 'deliver' &&
      ticket.blockedByTicketIds.length === 0 &&
      ticket.duplicateOfTicketId === undefined &&
      ticket.verificationContract.verificationStepId === step.id &&
      bugVerificationSatisfied(ticket, step, testOutcomes));
    const closed: ObjectId[] = [];
    for (let bug of parked) {
      const prerequisites = await this.bugVerificationRequests(bug, tickets);
      const solution = bug.solution;
      if (prerequisites.some(isUnacceptedVerificationRequest) || !solution) continue;
      if ((await this.processingActor(bug)).id !== bug.reporterActorId) continue;
      if (!step.qualityAssessmentId) throw new Error('Bug verification requires a real assessment');
      bug = await this.recordBugVerification(bug.id, step, testOutcomes, step.qualityAssessmentId);
      bug = await this.setSolution(bug.id, {
        ...solution,
        status: 'verified',
        verification: [...new Set([...solution.verification, ...verification])],
        updatedAt: new Date().toISOString(),
      }) as BugTicket;
      const result = await this.closeVerified(bug.id, { verificationStep: step, testOutcomes });
      if (result.state === 'closed') closed.push(bug.id);
    }
    return closed;
  }

  async verifyCorrectionsRaisedBy(
    parentChangeRequestId: ObjectId,
    step: Step,
    testOutcomes: readonly TestOutcome[],
    verification: readonly string[],
  ): Promise<ObjectId[]> {
    const candidates = (await this.list()).filter((ticket) =>
      ticket.parentTicketId === parentChangeRequestId &&
      ticket.state !== 'closed' &&
      ticket.state !== 'cancelled' &&
      (ticket.type === 'bug' || ticket.type === 'enhancement'));
    // Only the Bugs. Both types close here, but the caller feeds this list to the verified-Bug
    // knowledge base, which refuses anything else — an Enhancement id reaching it threw and took the
    // whole run down after S005 had already delivered.
    const closed: ObjectId[] = [];
    for (let ticket of candidates) {
      const solution = ticket.solution;
      if (!solution) continue;
      if (ticket.type === 'bug') {
        if (ticket.blockedByTicketIds.length > 0 || !bugVerificationSatisfied(ticket, step, testOutcomes)) continue;
        if (!step.qualityAssessmentId) {
          throw new Error(`Step ${step.name} has no Quality Assessment for Bug verification`);
        }
        ticket = await this.recordBugVerification(
          ticket.id,
          step,
          testOutcomes,
          step.qualityAssessmentId,
        );
      }
      ticket = await this.setSolution(ticket.id, {
        ...solution,
        status: 'verified',
        verification: [...new Set([...solution.verification, ...verification])],
        updatedAt: new Date().toISOString(),
      });
      const result = await this.closeVerified(ticket.id, { verificationStep: step, testOutcomes });
      if (result.type === 'bug' && result.state === 'closed') closed.push(result.id);
    }
    return closed;
  }

  /**
   * Hands back work the scheduler can no longer reach.
   *
   * Work left `in_progress` is not by itself a problem: a deferred infrastructure failure leaves its
   * Ticket exactly there so the next run resumes it. What cannot recover is a Ticket whose parent
   * has since been blocked or parked — the scheduler will not start work it believes is already
   * running, and will not descend into a parent it cannot work. A run killed mid-attempt left three
   * tasks in that position; every later pass then saw active work it could not advance, and the
   * phase stopped for lack of semantic progress with every actor idle.
   */
  async reclaimUnreachableWork(projectId: ObjectId): Promise<number> {
    const objects = await this.repository.list({ objectType: 'ticket', projectId });
    const byId = new Map(objects
      .filter((object): object is Ticket => object.objectType === 'ticket')
      .map((ticket) => [ticket.id, ticket]));
    let reclaimed = 0;
    for (const ticket of byId.values()) {
      if (ticket.state !== 'in_progress' || !ticket.parentTicketId) continue;
      const parent = byId.get(ticket.parentTicketId);
      const parentBlocked = parent !== undefined &&
        (parent.state === 'pending' || parent.blockedByTicketIds.length > 0);
      if (!parentBlocked) continue;
      const prepared = await this.lifecycle.prepareTransition(ticket, 'pending', {
        pendingReason: 'interrupted',
      });
      const released = await releaseCapacityFor(this.repository, ticket);
      await this.repository.commit([...prepared.objects, ...(released ? [released] : [])]);
      reclaimed += 1;
    }
    return reclaimed;
  }

  /**
   * Releases a Ticket parked behind a corrective hop that is itself waiting on that Ticket's Step.
   *
   * A repair chain that propagates a change forward opens hops on downstream Steps, and those Steps
   * cannot become ready until the Step that discovered the defect delivers. While its Story stays
   * parked, neither side can move: the Phase reports no semantic progress with every actor idle.
   * Prevention lives where the hop is opened; this reclaims the runs that already recorded one.
   */
  async releaseCyclicCorrectiveBlockers(projectId: ObjectId): Promise<number> {
    const objects = await this.repository.list({ projectId });
    const tickets = objects.filter((object): object is Ticket => object.objectType === 'ticket');
    const steps = new Map(objects
      .filter((object): object is Step => object.objectType === 'step')
      .map((step) => [step.id, step]));
    const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
    let released = 0;
    for (const ticket of tickets) {
      if (ticket.blockedByTicketIds.length === 0 || !ticket.stepId) continue;
      const own = steps.get(ticket.stepId);
      // A Step that already delivered satisfies its dependants, so a hop downstream of it is
      // reachable and the parking is the ordinary mid-repair hold.
      if (!own || stepSatisfiesDependency(own)) continue;
      for (const blockerId of ticket.blockedByTicketIds) {
        const blocker = byId.get(blockerId);
        if (!blocker) continue;
        // A Bug holds its Story directly and advances through Change Requests, so the hop that
        // cannot be reached is one edge further out than the blocker itself. Releasing only the
        // direct Story-to-hop edge left the same Phase idle: the Story was still parked behind the
        // Bug, and the Bug was still waiting for the hop that needed the Story.
        // Hops are found through each Change Request's own source Ticket ids, the direction the
        // closure cascade already trusts. The back-reference on the source is a denormalized copy
        // and had drifted in the live run: the hop holding the Phase was absent from it.
        const hops = blocker.type === 'change-request'
          ? [blocker]
          : tickets.filter((hop): hop is ChangeRequestTicket =>
            hop.type === 'change-request' && hop.sourceTicketIds.includes(blocker.id));
        const unreachable = hops.some((hop) => {
          if (hop.state === 'closed' || hop.state === 'cancelled' || hop.state === 'rejected') return false;
          const target = steps.get(hop.targetStepId);
          return target !== undefined &&
            (blocker.type !== 'bug' || isBugVerificationPrerequisite(blocker, target)) &&
            target.id !== ticket.stepId &&
            stepDependsOn(target, ticket.stepId!, steps);
        });
        if (!unreachable) continue;
        // Re-read: releasing commits a revision, so a Ticket parked behind two such hops would
        // offer a stale copy on the second pass.
        const current = await this.requireTicket(ticket.id);
        // Remove the cyclic edge without eagerly resuming execution. The target Step may still
        // depend on the source Step that is about to be repaired. Resuming here consumed the only
        // actor slot before the scheduler could dispatch that source, creating a fresh deadlock.
        // The ordinary scheduler will transition this pending Ticket once all Step/Ticket
        // dependencies are actually ready.
        await this.blockers.releaseFrom(current, blockerId, { resume: false });
        released += 1;
      }
    }
    return released;
  }

  async reconcileClosedCorrectiveTickets(projectId: ObjectId): Promise<void> {
    for (const ticket of await this.list()) {
      if (ticket.projectId !== projectId || ticket.duplicateOfTicketId) continue;
      if (ticket.type === 'change-request') {
        await this.resumeChangeRequestDelivery(ticket);
      }
      if (ticket.type === 'bug' && ticket.state === 'resolved' && ticket.solution) {
        const requests = await this.bugVerificationRequests(ticket);
        if (requests.some(isUnacceptedVerificationRequest)) continue;
        const source = await this.repository.read(ticket.failure.targetStepId);
        if (source.objectType !== 'step' || !source.qualityAssessmentId) throw new Error('Legacy Bug handoff requires its source delivery assessment');
        await this.awaitVerification(ticket.id, { stepId: source.id, qualityAssessmentId: source.qualityAssessmentId });
      }
    }
    const tickets = await this.list();
    // A child CR is persisted before its parent closes so source Tickets never observe a gap with no
    // active propagation. A crash between those writes leaves an applied, verified parent active and
    // the child already carrying the delta. Finish that interrupted hand-off without invoking the
    // role again; the child, not the parent, now owns every remaining verification obligation.
    const interruptedHandoffs = tickets.filter((ticket): ticket is ChangeRequestTicket =>
      ticket.projectId === projectId &&
      ticket.type === 'change-request' &&
      ticket.state !== 'closed' &&
      ticket.state !== 'cancelled' &&
      ticket.state !== 'rejected' &&
      ticket.solution?.status === 'verified' &&
      ticket.applications.some((application) =>
        application.stepId === ticket.targetStepId && application.verificationAssessmentId) &&
      tickets.some((candidate) =>
        candidate.type === 'change-request' &&
        candidate.parentChangeRequestId === ticket.id &&
        candidate.state !== 'cancelled'));
    for (const request of interruptedHandoffs) await this.closeVerified(request.id);
    const closed = tickets.filter((ticket) =>
      ticket.projectId === projectId &&
      ticket.state === 'closed' &&
      (ticket.type === 'change-request' || ticket.type === 'bug' || ticket.type === 'enhancement'));
    for (const ticket of closed) {
      await this.closeVerified(ticket.id);
    }
    const current = await this.list();
    for (const ticket of current) {
      if (ticket.projectId !== projectId || ticket.type !== 'bug') continue;
      if (ticket.state === 'pending' && !ticket.duplicateOfTicketId && ticket.pendingReason === 'change-request') {
        // A retained handoff to only later Steps may have no closed CR to resume it.
        await this.resumeCorrectiveSourceVerification(ticket, current);
      }
      await this.reconcileTerminalBugDuplicates(ticket);
    }
  }

  async reconcileTerminalBugDuplicates(original: Ticket): Promise<void> {
    if (original.type !== 'bug' || (original.state !== 'closed' && original.state !== 'cancelled')) return;
    for (const duplicateId of original.duplicateTicketIds) {
      await this.cancelDuplicate(duplicateId, original.id);
    }
  }

  /** A passing application can survive an interruption that returns its Ticket to pending. */
  private async resumeChangeRequestDelivery(ticket: ChangeRequestTicket): Promise<void> {
    if (ticket.blockedByTicketIds.length > 0) return;
    const interrupted = ticket.state === 'in_progress' ||
      (ticket.state === 'pending' && ticket.pendingReason === 'interrupted');
    const legacy = ticket.deliveries.length === 0 && ticket.solution?.status === 'verified' &&
      (ticket.state === 'in_progress' || ticket.state === 'resolved');
    if (!interrupted && !legacy) return;

    const application = ticket.applications.at(-1);
    if (!application?.verificationAssessmentId || application.stepId !== ticket.targetStepId ||
      ticket.deliveries.some(delivery => delivery.assessmentId === application.verificationAssessmentId)) return;
    const step = await new ProjectStateService(this.repository).requireStep(ticket.targetStepId);
    if (!legacy && step.state !== 'in_progress') return;
    const change = await this.repository.read(application.changelistId);
    if (change.objectType !== 'changelist' || change.ticketId !== ticket.id || change.stepId !== step.id) {
      throw new Error('CR application has no matching changelist');
    }
    // Recreate the retained passing delivery before applying the current closure policy.
    await this.deliverForReview({ ticketId: ticket.id, stepId: step.id,
      qualityAssessmentId: application.verificationAssessmentId, summary: change.summary,
      entries: change.entries, commit: change.commit, verification: change.verification });
  }

  /** Repairs an interrupted hand-off without claiming that the original failure was replayed. */
  private async reconcileClosedRequestSources(request: ChangeRequestTicket): Promise<void> {
    for (const sourceId of request.sourceTicketIds) {
      const source = await this.requireTicket(sourceId);
      if (source.type === 'bug' || source.type === 'enhancement') {
        await this.resumeCorrectiveSourceVerification(source);
      }
    }
  }

  private async resumeCorrectiveSourceVerification(
    source: BugTicket | EnhancementTicket,
    tickets?: readonly Ticket[],
  ): Promise<void> {
    if (source.duplicateOfTicketId || !source.solution ||
      !(source.state === 'resolved' || (source.state === 'pending' && source.pendingReason === 'change-request'))) return;
    const candidates = tickets ?? await this.list();
    const chain = sourceChangeRequests(source, candidates);
    if (!chain.some(request => request.changeKind === 'corrective')) return;
    const required = source.type === 'bug' ? await this.bugVerificationRequests(source, candidates) : chain;
    if (required.some(isUnacceptedVerificationRequest)) return;
    const evidenceRefs = required.map(request => request.id);
    const delivered = await this.lifecycle.transition(source, 'deliver', {
      reasonCode: source.type === 'bug' ? 'ticket.awaiting_original_verification' : 'ticket.downstream_changes_accepted',
      reason: `${source.name} is ready for its original reporter after the required corrections.`,
      evidenceRefs: evidenceRefs.length > 0 ? evidenceRefs : source.changelistIds,
    });
    if (source.type === 'enhancement') {
      await this.setSolution(source.id, { ...source.solution, status: 'verified',
        verification: [...source.solution.verification, ...evidenceRefs], updatedAt: new Date().toISOString() });
      await this.closeVerified(delivered.id);
    }
  }

  private async cancelDuplicate(ticketId: ObjectId, originalId: ObjectId): Promise<void> {
    const ticket = await this.requireTicket(ticketId);
    if (ticket.state === 'cancelled' || ticket.state === 'closed') return;
    // A stale or crossed link is skipped, not thrown over: this runs inside a sweep across every
    // corrective Ticket in the Project, and one inconsistent pair must not abort the reconciliation
    // for all the others.
    if (ticket.duplicateOfTicketId !== originalId) return;
    const actors = await this.repository.list({ objectType: 'actor-registration', projectId: ticket.projectId });
    const pm = actors.find((object) => object.objectType === 'actor-registration' &&
      object.roleId === 'project-manager' && object.state === 'active');
    if (!pm || pm.objectType !== 'actor-registration') {
      throw new Error(`Project ${ticket.projectId} has no active Project Manager for duplicate reconciliation`);
    }
    const cancelled = await this.lifecycle.transition(ticket, 'cancelled', {
      initiatorActorId: pm.id,
      reasonCode: 'pm.duplicate_followed_original_terminal',
      reason: `Duplicate ${ticket.name} cancelled after authoritative Ticket ${originalId} became terminal.`,
      evidenceRefs: [originalId],
    });
    await this.blockers.release(cancelled);
  }

  async cancelUnresolved(ticketId: ObjectId): Promise<Ticket> {
    let ticket = await this.requireTicket(ticketId);
    if (ticket.state === 'cancelled' || ticket.state === 'closed') return ticket;
    if (ticket.solution || ticket.changelistIds.length > 0) {
      throw new Error(`Ticket ${ticket.name} has implementation evidence and cannot be cancelled as unresolved`);
    }
    if (ticket.state === 'resolved') {
      throw new Error(`Resolved Ticket ${ticket.name} cannot be cancelled as unresolved`);
    }
    ticket = await this.saveTransition(ticket, 'cancelled');
    await this.blockers.release(ticket);
    await this.reconcileTerminalBugDuplicates(ticket);
    return ticket;
  }

  private async requireTicket(id: ObjectId): Promise<Ticket> {
    return this.catalog.require(id);
  }

  private async ticketIfPresent(id: ObjectId): Promise<Ticket | undefined> {
    try {
      const object = await this.repository.read(id);
      return object.objectType === 'ticket' ? object : undefined;
    } catch {
      return undefined;
    }
  }

  private async findEquivalentChangelist(
    ticket: Ticket,
    input: {
      stepId: ObjectId;
      summary: string;
      entries: Changelist['entries'];
      commit?: string;
      verification?: string[];
      verificationAssessmentId?: ObjectId;
    },
  ): Promise<Changelist | undefined> {
    if (ticket.type === 'change-request' && input.verificationAssessmentId) {
      const application = ticket.applications.find((candidate) =>
        candidate.stepId === input.stepId &&
        candidate.verificationAssessmentId === input.verificationAssessmentId,
      );
      if (application) {
        const object = await this.repository.read(application.changelistId);
        if (object.objectType !== 'changelist') {
          throw new Error(`Change Request ${ticket.name} references an invalid Changelist`);
        }
        return object;
      }
      // A replacement review can reuse the Git revision, but needs its own QA and application.
      return undefined;
    }
    for (const changelistId of ticket.changelistIds) {
      const object = await this.repository.read(changelistId);
      if (object.objectType !== 'changelist') continue;
      if (
        object.stepId === input.stepId &&
        object.summary === input.summary &&
        object.commit === input.commit &&
        canonicalJson(object.entries) === canonicalJson(input.entries) &&
        canonicalJson(object.verification) === canonicalJson(input.verification ?? [])
      ) {
        return object;
      }
    }
    return undefined;
  }

  private async processingActor(ticket: Ticket): Promise<ActorRegistration> {
    const actorId = ticket.activeAssignmentId
      ? await this.repository.read(ticket.activeAssignmentId).then((assignment) => {
          if (assignment.objectType !== 'ticket-assignment') {
            throw new Error(`Ticket ${ticket.name} has an invalid active assignment`);
          }
          return assignment.assigneeActorId;
        })
      : ticket.creatorActorId;
    const actor = await this.repository.read(actorId);
    if (actor.objectType !== 'actor-registration') {
      throw new Error(`Ticket ${ticket.name} processing actor is not registered`);
    }
    return actor;
  }

  private async prepareSourceChangeRequest(
    source: BugTicket | EnhancementTicket,
    request: ChangeRequestTicket,
  ): Promise<PersistedDomainObject[]> {
    if (source.state !== 'in_progress') {
      throw new Error(`Source Ticket ${source.name} must be in progress before handing off a Change Request`);
    }
    const qualityAssessmentId = await this.requireAttachedPassingStepAssessment(request.sourceStepId);
    const actor = await this.processingActor(source);
    const state = new ProjectStateService(this.repository);
    const waitsForChange = source.type !== 'bug' ||
      isBugVerificationPrerequisite(source, await state.requireStep(request.targetStepId)) ||
      (await this.bugVerificationRequests(source)).some(isUnacceptedVerificationRequest);
    const prepared = await this.lifecycle.prepareTransition(source, waitsForChange ? 'pending' : 'deliver', {
      ...(waitsForChange ? { pendingReason: 'change-request' as const } : {}),
      beforeTrace: [{
        eventType: 'handed_off',
        initiatorActorId: actor.id,
        initiatorRole: actor.roleId,
        assignmentId: source.activeAssignmentId,
        fromOwnerActorId: actor.id,
        toOwnerActorId: actor.id,
        reasonCode: 'ticket.change_request_handoff',
        reason: waitsForChange
          ? `Implementation is handed off through Change Request ${request.name}.`
          : `${request.name} tracks later verification; ${source.name} is ready for its original reporter.`,
        evidenceRefs: [request.id, qualityAssessmentId],
        correlationId: source.source.correlationId,
        causationId: request.id,
      }],
    });
    const linked = TicketSchema.parse({
      ...prepared.ticket,
      changeRequestTicketIds: [...new Set([...source.changeRequestTicketIds, request.id])],
      relatedTicketIds: [...new Set([...source.relatedTicketIds, request.id])],
    });
    return replaceTicket(prepared.objects, linked);
  }

  private async requireAttachedPassingStepAssessment(stepId: ObjectId): Promise<ObjectId> {
    const object = await this.repository.read(stepId);
    if (object.objectType !== 'step') {
      throw new Error(`Change Request source ${stepId} is not a Step`);
    }
    if (!object.qualityAssessmentId) {
      throw new Error(`Step ${object.name} has no attached Quality Assessment for corrective handoff`);
    }
    await this.requirePassingStepAssessment(
      object.id,
      object.qualityAssessmentId,
      `Step ${object.name} requires an attached passing Quality Assessment for corrective handoff`,
    );
    return object.qualityAssessmentId;
  }

  private async requirePassingStepAssessment(
    stepId: ObjectId,
    qualityAssessmentId: ObjectId,
    invalidMessage: string,
  ): Promise<void> {
    const assessment = await this.repository.read(qualityAssessmentId);
    if (
      assessment.objectType !== 'quality-assessment' ||
      assessment.subject.objectType !== 'step' ||
      assessment.subject.id !== stepId ||
      !assessment.passed
    ) {
      throw new Error(invalidMessage);
    }
  }

  private async saveTransition(
    ticket: Ticket,
    next: Parameters<typeof transitionTicket>[1],
    pendingReason?: 'defect' | 'quality-gap',
  ): Promise<Ticket> {
    return this.lifecycle.transition(ticket, next, { pendingReason });
  }

  private async nextName(prefix: string, phaseName: string): Promise<string> {
    return this.catalog.nextName(prefix, phaseName);
  }
}

/** Apply independent slot releases and acquisitions against the same saved Actor revision. */
async function mergeActorCapacityEdits(
  repository: DomainObjectRepositoryPort, objects: PersistedDomainObject[],
): Promise<PersistedDomainObject[]> {
  const changes: PersistedDomainObject[] = [];
  const actors = new Map<ObjectId, ActorRegistration>();
  for (const object of objects) {
    if (object.objectType !== 'actor-registration') {
      changes.push(object);
      continue;
    }
    const other = actors.get(object.id);
    if (!other) {
      actors.set(object.id, object);
      continue;
    }
    const base = await repository.read(object.id);
    if (base.objectType !== 'actor-registration') throw new Error('Cannot merge capacity edits for a missing Actor');
    const held = new Set(base.activeAssignmentIds);
    const retained = base.activeAssignmentIds.filter(id => other.activeAssignmentIds.includes(id) && object.activeAssignmentIds.includes(id));
    const added = [...other.activeAssignmentIds, ...object.activeAssignmentIds].filter(id => !held.has(id));
    actors.set(object.id, { ...other, activeAssignmentIds: [...new Set([...retained, ...added])] });
  }
  return [...changes, ...actors.values()];
}

function sourceChangeRequests(source: BugTicket | EnhancementTicket, tickets: readonly Ticket[]): ChangeRequestTicket[] {
  return tickets.filter((candidate): candidate is ChangeRequestTicket =>
    candidate.type === 'change-request' && candidate.sourceTicketIds.includes(source.id));
}

function isUnacceptedVerificationRequest(request: ChangeRequestTicket): boolean {
  return request.state !== 'closed' || isChangeRequestPropagationPending(request);
}

/** Keeps duplicate handling from adding a dependency on the source of a correction. */
function requiresCorrectiveHop(original: BugTicket, hopId: ObjectId, tickets: readonly Ticket[]): boolean {
  const phaseTickets = tickets.filter(ticket => ticket.projectId === original.projectId && ticket.phaseId === original.phaseId &&
    ticket.state !== 'cancelled' && !isDiagnosisWithdrawn(ticket));
  const byId = new Map(phaseTickets.map(ticket => [ticket.id, ticket]));
  const hops = new Map<ObjectId, ObjectId[]>();
  for (const ticket of phaseTickets) {
    if (ticket.type !== 'change-request') continue;
    for (const source of [...ticket.sourceTicketIds, ...(ticket.parentChangeRequestId ? [ticket.parentChangeRequestId] : [])]) {
      const children = hops.get(source) ?? [];
      children.push(ticket.id);
      hops.set(source, children);
    }
  }
  const pending = [original.id];
  const visited = new Set<ObjectId>();
  while (pending.length) {
    const id = pending.pop()!;
    if (id === hopId) return true;
    const ticket = byId.get(id);
    if (!ticket || visited.has(id)) continue;
    visited.add(id);
    // A closed hop may already have handed its work to an open downstream CR.
    pending.push(...(hops.get(id) ?? []));
    if (ticket.state === 'closed') continue;
    pending.push(...ticket.blockedByTicketIds, ...ticket.dependencyTicketIds);
    if (ticket.type === 'bug' || ticket.type === 'enhancement') pending.push(...ticket.changeRequestTicketIds);
  }
  return false;
}

function severityPriority(severity: BugTicket['severity']): number {
  if (severity === 'critical') return TICKET_PRIORITY.critical;
  if (severity === 'high') return TICKET_PRIORITY.high;
  if (severity === 'medium') return TICKET_PRIORITY.normal;
  return TICKET_PRIORITY.low;
}

function inheritedWorkspaceBinding(
  binding: TicketWorkspaceBinding | undefined,
  boundAt: string,
): TicketWorkspaceBinding | undefined {
  return binding ? { ...binding, reason: 'inherited', boundAt } : undefined;
}

function replaceTicket(
  objects: readonly PersistedDomainObject[],
  ticket: Ticket,
): PersistedDomainObject[] {
  return objects.map((object) =>
    object.objectType === 'ticket' && object.id === ticket.id ? ticket : object,
  );
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * The same failure came back after a repair that changed no file.
 *
 * Typed so the orchestrator can stop on the code, not the wording: nothing in the run can change
 * the outcome, and what can — the requirement, the plan or the code, by the user — is named in the
 * stop message.
 */
export class UnchangedRepairRecurrenceError extends Error {
  readonly code = 'repair_recurred_unchanged';

  constructor(readonly detail: {
    ticketName: string;
    targetStepName: string;
    failureCode: string;
    changelistName: string;
  }) {
    super(`${detail.ticketName} recurred after its repair ${detail.changelistName} on ${detail.targetStepName} changed no file`);
    this.name = 'UnchangedRepairRecurrenceError';
  }
}

export function isUnchangedRepairRecurrence(error: unknown): error is UnchangedRepairRecurrenceError {
  return error instanceof UnchangedRepairRecurrenceError;
}

export function verificationStepTypeForFailure(type: StepType): StepType {
  return type;
}

function dedupeStrings<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}

function sameIds(left: readonly ObjectId[], right: readonly ObjectId[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((id, index) => id === sortedRight[index]);
}

function dedupeFailures(
  failures: readonly ChangeRequestTicket['originFailures'][number][],
): ChangeRequestTicket['originFailures'] {
  const seen = new Set<string>();
  return failures.filter((failure) => {
    const key = failureIdentityKey(failure.identity);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function assertBugContractInput(input: {
  failedStep: Step;
  targetStep: Step;
  verificationStep: Step;
  category: BugTicket['failure']['category'];
  code: string;
  identity: FailureIdentity;
  verificationContract: BugVerificationContract;
}): void {
  const identity = input.identity;
  if (!VERIFICATION_STEP_TYPES.some(type => type === input.failedStep.type) || input.failedStep.id !== input.verificationStep.id) {
    throw new Error('New Bugs must be reported and finally verified by their original S5-S8 Step');
  }
  if (
    identity.category !== input.category ||
    identity.code !== input.code ||
    identity.failedStepId !== input.failedStep.id ||
    identity.targetStepId !== input.targetStep.id ||
    identity.verificationStepId !== input.verificationStep.id
  ) {
    throw new Error('Bug failure identity does not match its persisted failure and Step routing contract');
  }
  const verification = input.verificationContract;
  if (
    verification.verificationStepId !== input.verificationStep.id ||
    verification.verificationStepType !== input.verificationStep.type
  ) {
    throw new Error('Bug verification contract does not match its verification Step');
  }
}
