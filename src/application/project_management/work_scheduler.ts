import type { ObjectId } from '../../domain/identity/object_id.js';
import type { Phase } from '../../domain/phases/phase.js';
import type { DomainObjectRepositoryPort } from '../../domain/ports/repository.js';
import type { ActorRegistration } from '../../domain/project_management/index.js';
import { STEP_TYPE_ORDER, stepSatisfiesDependency, type Step } from '../../domain/steps/step.js';
import { isActiveTicket, isCorrectiveTicket, isDiagnosisWithdrawn, workStepId, type ChangeRequestTicket, type Ticket, type WorkTicket } from '../../domain/tickets/ticket.js';
import { isBugVerificationPrerequisite } from './bug_verification.js';
import { TicketRegistrationService } from './ticket_registration_service.js';
import { TicketWorkflow } from './ticket_workflow.js';

export type WorkMode = 'normal' | 'debug' | 'verification' | 'enhancement' | 'change-request';

export interface ScheduledWork {
  phase: Phase;
  step: Step;
  ticket: Ticket;
}

export class QueueCapacityError extends Error {
  constructor(readonly waiting: readonly string[]) {
    super(`Work is waiting for Actor capacity: ${waiting.join('; ')}`);
  }
}

export class WorkScheduler {
  private readonly tickets: TicketWorkflow;
  private readonly registration: TicketRegistrationService;

  constructor(private readonly repository: DomainObjectRepositoryPort) {
    this.tickets = new TicketWorkflow(repository);
    this.registration = new TicketRegistrationService(repository);
  }

  async next(phaseId: ObjectId): Promise<ScheduledWork | undefined> {
    return this.selectWork(phaseId, false);
  }

  async resume(phaseId: ObjectId): Promise<ScheduledWork | undefined> {
    return this.selectWork(phaseId, true);
  }

  private async selectWork(phaseId: ObjectId, resume: boolean): Promise<ScheduledWork | undefined> {
    const phase = await this.requirePhase(phaseId);
    const steps = await this.phaseSteps(phase);
    const inProgress = resume ? steps.filter((step) => step.state === 'in_progress') : [];
    if (inProgress.length > 1) {
      throw new Error(
        `Phase ${phase.name} has multiple in-progress Steps: ${inProgress.map((step) => step.name).join(', ')}`,
      );
    }
    const tickets = await this.tickets.list();
    const activeStep = inProgress[0];
    const recheck = firstIncompleteRecheck(phase.id, steps, tickets);
    const repairs = recheck ? recheckBlockerWork(recheck.ticket, tickets, steps) : new Set<ObjectId>();
    // Resume can expose only the active Step. Read waiting forward hops from the durable queue
    // so a first-pass Story selected on the previous run can still finish after restart.
    const prerequisites = new Map<ObjectId, { step: Step; ticket: Ticket }>();
    const deferred = new Set<ObjectId>();
    if (recheck) {
      for (const ticket of tickets) {
        if (ticket.type !== 'change-request' || !repairs.has(ticket.id) || ticket.blockedByTicketIds.length) continue;
        const target = steps.find(step => step.id === ticket.targetStepId);
        if (!target || (ticket.state !== 'in_progress' && !activeCorrectiveTickets(target, [ticket]).length) ||
          !(await this.ticketDependenciesReady(ticket, tickets))) continue;
        const source = steps.find(step => step.id === ticket.sourceStepId);
        const missing = source && steps.find(step => step.id !== recheck.step.id &&
          STEP_TYPE_ORDER[step.type] > STEP_TYPE_ORDER[source.type] &&
          STEP_TYPE_ORDER[step.type] < STEP_TYPE_ORDER[target.type] && !stepSatisfiesDependency(step));
        if (missing) {
          deferred.add(ticket.id);
          prerequisites.set(missing.id, { step: missing, ticket });
        }
      }
    }
    const waiting: { work: ScheduledWork; actors: ActorRegistration[] }[] = [];
    const seen = new Set<ObjectId>();
    for await (const work of this.orderedWork(phase, activeStep ? [activeStep] : steps, tickets, activeStep)) {
      if (seen.has(work.ticket.id)) continue;
      seen.add(work.ticket.id);
      if (deferred.has(work.ticket.id)) continue;
      if (!followsPhaseOrder(work, steps, recheck, repairs)) {
        if (!prerequisites.has(work.step.id) || work.ticket.type !== 'story' || work.step.qualityAssessmentId ||
          work.ticket.blockedByTicketIds.length || !(await this.stepDependenciesReady(work.step)) ||
          !(await this.ticketDependenciesReady(work.ticket, tickets))) continue;
      }
      const actors = await this.registration.capacityBlockers(work.ticket, work.step);
      if (actors.length === 0) return work;
      waiting.push({ work, actors });
    }
    if (waiting.length > 0) {
      throw new QueueCapacityError(await Promise.all(waiting.map(async ({ work, actors }) => {
        const blockers = await Promise.all(actors.map(async (actor) => {
          const holders = await Promise.all(actor.activeAssignmentIds.map(async (id) => {
            const assignment = await this.repository.read(id);
            if (assignment.objectType !== 'ticket-assignment') throw new Error(`Actor ${actor.name} has an invalid assignment`);
            const ticket = await this.repository.read(assignment.ticketId);
            if (ticket.objectType !== 'ticket') throw new Error(`Assignment ${id} has an invalid Ticket`);
            return ticket.name;
          }));
          return `${actor.name} (${actor.activeAssignmentIds.length}/${actor.capacity}, held by ${holders.join(', ')})`;
        }));
        return `${work.ticket.name} → ${blockers.join(', ')}`;
      })));
    }
    for (const { step, ticket } of prerequisites.values()) {
      throw new Error(`Required correction ${ticket.name} for recheck ${recheck!.ticket.name} is waiting for intermediate Step ${step.name} (${step.state})`);
    }
    if (recheck) {
      const status = recheck.ticket.state === 'closed' ? 'awaiting integration' : recheck.ticket.state;
      throw new Error(`Required Step recheck ${recheck.step.name} through ${recheck.ticket.name} has no eligible work (${status})`);
    }
    if (activeStep) throw new Error(`In-progress Step ${activeStep.name} has no active Ticket`);
    return undefined;
  }

  /**
   * Resume owned work before dispatching anything new, with reporter verification ahead of the
   * same Step's ordinary Story. The durable Tickets are the queue.
   *
   * A corrective child parks its parent Ticket and Step. Closing the child restores the parent
   * Ticket to `in_progress`; the Step intentionally remains `pending` until `ProjectController`
   * starts that Ticket again. Looking only at Step state loses this hand-off and lets an earlier
   * created Ticket compete with the parent's already-reserved actor capacity.
   */
  private async *orderedWork(
    phase: Phase,
    steps: readonly Step[],
    tickets: readonly Ticket[],
    activeStep?: Step,
  ): AsyncGenerator<ScheduledWork> {
    const stepById = new Map(steps.map((step) => [step.id, step]));
    const candidates = tickets
      .filter((ticket) => ticket.state === 'in_progress')
      .filter((ticket) => ticket.blockedByTicketIds.length === 0)
      .map((ticket) => {
        const stepId = scheduledStepId(ticket);
        return { ticket, step: stepId ? stepById.get(stepId) : undefined };
      })
      .filter((entry): entry is { ticket: Ticket; step: Step } =>
        !!entry.step && entry.step.state !== 'closed')
      .sort((left, right) =>
        STEP_TYPE_ORDER[left.step.type] - STEP_TYPE_ORDER[right.step.type] ||
        correctionRank(right.ticket) - correctionRank(left.ticket) ||
        right.ticket.priority - left.ticket.priority ||
        left.ticket.id.localeCompare(right.ticket.id));
    for (const candidate of candidates) {
      if (
        await this.stepDependenciesReady(candidate.step) &&
        await this.ticketDependenciesReady(candidate.ticket, tickets)
      ) {
        if (candidate.ticket.type === 'story') {
          for (const ticket of activeCorrectiveTickets(candidate.step, tickets)) {
            if (workModeFor(ticket) === 'verification' && await this.ticketDependenciesReady(ticket, tickets)) {
              yield { phase, step: candidate.step, ticket };
            }
          }
        }
        yield { phase, ...candidate };
      }
    }
    for (const step of steps) {
      // Corrective work can reopen a finished Step. Its own ticket dependencies are separate
      // from the Story dependencies, which can point at the work that its repair will unblock.
      for (const ticket of activeCorrectiveTickets(step, tickets)) {
        if (await this.ticketDependenciesReady(ticket, tickets)) yield { phase, step, ticket };
      }
      if (step.state === 'closed' || (!activeStep && !(await this.stepDependenciesReady(step)))) continue;
      const story = tickets.find(
        (ticket): ticket is WorkTicket =>
          ticket.type === 'story' && ticket.workKind === 'v-model-step' && ticket.stepId === step.id,
      );
      if (!story) continue;
      if (activeStep ? story.state === 'in_progress' : (
        (story.state === 'created' || story.state === 'pending' || story.state === 'reopened' || story.state === 'in_progress') &&
        story.blockedByTicketIds.length === 0 && await this.ticketDependenciesReady(story, tickets)
      )) yield { phase, step, ticket: story };
    }
  }

  async phaseSteps(phase: Phase): Promise<Step[]> {
    const steps = await Promise.all(phase.stepIds.map((id) => this.repository.read(id)));
    return steps
      .map((object) => {
        if (object.objectType !== 'step') throw new Error(`Phase ${phase.name} references non-Step ${object.id}`);
        return object;
      })
      .sort((left, right) => STEP_TYPE_ORDER[left.type] - STEP_TYPE_ORDER[right.type]);
  }

  private async stepDependenciesReady(step: Step): Promise<boolean> {
    const dependencies = await Promise.all(step.dependencyStepIds.map((id) => this.repository.read(id)));
    return dependencies.every((object) =>
      object.objectType === 'step' && stepSatisfiesDependency(object));
  }

  private async ticketDependenciesReady(ticket: Ticket, tickets: readonly Ticket[]): Promise<boolean> {
    return ticket.dependencyTicketIds.every(id => ticketDependencySatisfied(ticket, tickets.find(other => other.id === id)));
  }

  private async requirePhase(id: ObjectId): Promise<Phase> {
    const object = await this.repository.read(id);
    if (object.objectType !== 'phase') throw new Error(`Object ${id} is not a Phase`);
    return object;
  }
}

/** Readiness and PM's waiting report use the same rules for delivery, rechecks and withdrawals. */
export function ticketDependencySatisfied(ticket: Ticket, dependency: Ticket | undefined): boolean {
  if (!dependency) return false;
  if (dependency.type === 'change-request' && dependency.changeKind === 'step-recheck') return stepRecheckIntegrated(dependency);
  if (ticket.type === 'change-request' && ticket.changeKind === 'step-recheck' && dependency.type === 'bug') return dependency.state === 'closed';
  return dependency.state === 'resolved' || dependency.state === 'closed' ||
    (isCorrectiveTicket(ticket.type) && ticket.projectId === dependency.projectId &&
      ticket.phaseId === dependency.phaseId && isDiagnosisWithdrawn(dependency));
}

/** A passing stage delivery releases downstream work after integration has been reconciled. */
function stepRecheckIntegrated(ticket: ChangeRequestTicket): boolean {
  return ticket.state === 'closed' && ticket.propagationReview?.completedAt !== undefined;
}

function firstIncompleteRecheck(phaseId: ObjectId, steps: readonly Step[], tickets: readonly Ticket[]) {
  for (const step of steps) {
    const ticket = tickets.find((candidate) =>
      candidate.type === 'change-request' && candidate.phaseId === phaseId &&
      candidate.changeKind === 'step-recheck' && candidate.targetStepId === step.id && !stepRecheckIntegrated(candidate));
    if (ticket) return { step, ticket };
  }
  return undefined;
}

function followsPhaseOrder(
  { step, ticket }: ScheduledWork,
  steps: readonly Step[],
  recheck: { step: Step } | undefined,
  repairs: ReadonlySet<ObjectId>,
): boolean {
  // A recheck must let its blocking repair finish, including that repair's forward CR hops.
  if (repairs.has(ticket.id)) return true;
  const targetOrder = STEP_TYPE_ORDER[step.type];
  const sourceId = ticket.type === 'change-request' ? ticket.sourceStepId
    : ticket.type === 'bug' && ticket.state !== 'deliver' ? ticket.failure.failedStepId
    : undefined;
  const source = steps.find(candidate => candidate.id === sourceId);
  const sourceOrder = source && STEP_TYPE_ORDER[source.type];
  // Backward repair can resolve work that an earlier recheck is waiting on.
  if (sourceOrder !== undefined && sourceOrder > targetOrder) return true;
  if (recheck && STEP_TYPE_ORDER[recheck.step.type] < targetOrder) return false;
  if (ticket.type !== 'change-request' || sourceOrder === undefined || sourceOrder >= targetOrder) return true;
  return steps.every(candidate => STEP_TYPE_ORDER[candidate.type] >= targetOrder || stepSatisfiesDependency(candidate));
}

function recheckBlockerWork(recheck: Ticket, tickets: readonly Ticket[], steps: readonly Step[]): Set<ObjectId> {
  const byId = new Map(tickets.filter(ticket => ticket.projectId === recheck.projectId &&
    ticket.phaseId === recheck.phaseId).map(ticket => [ticket.id, ticket]));
  const stepsById = new Map(steps.map(step => [step.id, step]));
  const children = new Map<ObjectId, ObjectId[]>();
  for (const ticket of byId.values()) {
    if (ticket.type !== 'change-request' || !ticket.parentChangeRequestId) continue;
    const siblings = children.get(ticket.parentChangeRequestId) ?? [];
    siblings.push(ticket.id);
    children.set(ticket.parentChangeRequestId, siblings);
  }
  const visited = new Map<ObjectId, boolean>();
  const pending = recheck.blockedByTicketIds.map(id => ({ id, followPropagation: true }));
  while (pending.length) {
    const { id, followPropagation } = pending.pop()!;
    if (visited.get(id) === true || (visited.has(id) && !followPropagation)) continue;
    const ticket = byId.get(id);
    if (!ticket) continue;
    visited.set(id, followPropagation);
    const dependencies = [...ticket.blockedByTicketIds, ...ticket.dependencyTicketIds];
    if (ticket.type === 'enhancement') dependencies.push(...ticket.changeRequestTicketIds);
    if (ticket.type === 'change-request' && followPropagation) dependencies.push(...(children.get(id) ?? []));
    pending.push(...dependencies.map(dependency => ({ id: dependency, followPropagation: true })));
    if (ticket.type !== 'bug') continue;
    for (const request of byId.values()) {
      if (request.type !== 'change-request' || !request.sourceTicketIds.includes(id)) continue;
      const target = stepsById.get(request.targetStepId);
      if (target && isBugVerificationPrerequisite(ticket, target)) {
        // Direct links identify every required CR. Following its children would also pull in later stages.
        pending.push({ id: request.id, followPropagation: false });
      }
    }
  }
  return new Set(visited.keys());
}

function activeCorrectiveTickets(step: Step, tickets: readonly Ticket[]): Ticket[] {
  // Open Change Requests own the repair handoff. A delivered Bug has already passed its
  // prerequisites and can return to its reporter while later changes continue.
  const openChangeRequests = new Set(tickets
    .filter((ticket) => ticket.type === 'change-request' && isActiveTicket(ticket))
    .map((ticket) => ticket.id));
  return tickets
    .filter((ticket) => isActiveTicket(ticket))
    // Resolved work is finished and waiting for a verdict, so it is not work to hand out. Offering
    // the Step again re-runs a repair that already landed and the Ticket comes straight back: a live
    // run spent three cycles there before anyone noticed it was the same repair each time.
    .filter((ticket) => ticket.state !== 'resolved' && ticket.state !== 'rejected')
    .filter((ticket) => ticket.pendingReason !== 'change-request')
    .filter((ticket) => ticket.type !== 'change-request' || ticket.state !== 'deliver')
    .filter((ticket) => ticket.duplicateOfTicketId === undefined)
    .filter((ticket) => ticket.blockedByTicketIds.length === 0)
    .filter((ticket) =>
      // Bugs and Enhancements use the same work Step as PM routing. Each CR has one target and an
      // old application does not complete a candidate the reporter sent back for another attempt.
      ((ticket.type === 'bug' || ticket.type === 'enhancement') &&
        workStepId(ticket) === step.id &&
        (workModeFor(ticket) === 'verification' || ticket.state === 'in_progress' || ticket.state === 'reopened' ||
          !ticket.changeRequestTicketIds.some((id) => openChangeRequests.has(id)))) ||
      (ticket.type === 'change-request' &&
        ticket.targetStepId === step.id &&
        (ticket.state === 'reopened' ||
          ticket.acceptanceRecords.some(record => record.requestId === ticket.deliveries.at(-1)?.requestId && record.verdict.decision !== 'accept') ||
          !ticket.applications.some((application) => application.stepId === step.id))))
    .sort((left, right) =>
      correctionRank(right) - correctionRank(left) ||
      right.priority - left.priority ||
      left.id.localeCompare(right.id));
}

function correctionRank(ticket: Ticket): number {
  if (workModeFor(ticket) === 'verification') return 4;
  if (ticket.type === 'change-request') return 3;
  if (ticket.type === 'bug') return 2;
  if (ticket.type === 'enhancement') return 1;
  return 0;
}

function scheduledStepId(ticket: Ticket): ObjectId | undefined {
  if (ticket.type === 'change-request') return ticket.targetStepId;
  if (ticket.type === 'story' && ticket.workKind !== 'v-model-step') return undefined;
  if (ticket.type === 'epic' || ticket.type === 'task') return undefined;
  return workStepId(ticket);
}

export function workModeFor(ticket: Ticket): WorkMode {
  if (ticket.type === 'bug') return ticket.state === 'deliver' ? 'verification' : 'debug';
  if (ticket.type === 'enhancement') return 'enhancement';
  if (ticket.type === 'change-request') return 'change-request';
  return 'normal';
}
