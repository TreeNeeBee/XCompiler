import type { ObjectId } from '../../domain/identity/object_id.js';
import type { PersistedDomainObject } from '../../domain/objects/persisted.js';
import { reviseObjectEnvelope } from '../../domain/objects/object_envelope.js';
import type { DomainObjectRepositoryPort } from '../../domain/ports/repository.js';
import type { ActorRegistration } from '../../domain/project_management/actor.js';
import { isActiveTicket, TicketSchema, type BugTicket, type Ticket, type WorkTicket } from '../../domain/tickets/ticket.js';
import { createDomainEvent } from '../observability/domain_event_factory.js';
import { TicketCatalog } from './ticket_catalog.js';
import { TicketLifecycleService, releaseCapacityFor } from './ticket_lifecycle_service.js';
import { TicketTraceService } from './ticket_trace_service.js';

type BlockReason = 'defect' | 'quality-gap' | 'dependency';

/** Owns blocker edges, pending transitions, capacity release, and deterministic unblocking. */
export class TicketBlockerService {
  private readonly catalog: TicketCatalog;
  private readonly lifecycle: TicketLifecycleService;
  private readonly traces: TicketTraceService;

  constructor(private readonly repository: DomainObjectRepositoryPort) {
    this.catalog = new TicketCatalog(repository);
    this.lifecycle = new TicketLifecycleService(repository);
    this.traces = new TicketTraceService(repository);
  }

  /**
   * Blocks canonical Step work only while that work is still live.
   *
   * A corrective Ticket opened while a Change Request is traversing the V-model can target a Step
   * whose original Story is already closed. That Story is immutable delivery history; the active
   * parent Change Request is the work that must be parked. Corrective Tickets still use `prepare`
   * directly so an invalid attempt to block a terminal Bug, Enhancement, or CR remains an error.
   */
  async prepareWorkIfLive(
    work: WorkTicket,
    blockerId: ObjectId,
    pendingReason: BlockReason,
  ): Promise<PersistedDomainObject[]> {
    if (work.state === 'closed' || work.state === 'cancelled') return [];
    return this.prepare(work, blockerId, pendingReason);
  }

  async prepare(work: Ticket, blockerId: ObjectId, pendingReason: BlockReason): Promise<PersistedDomainObject[]> {
    if (work.state === 'closed' || work.state === 'cancelled') {
      throw new Error(`Cannot block terminal Ticket ${work.name}`);
    }
    const actor = await this.processingActor(work);
    const marker = {
      eventType: 'escalated' as const,
      initiatorActorId: actor.id,
      initiatorRole: actor.roleId,
      assignmentId: work.activeAssignmentId,
      fromOwnerActorId: actor.id,
      toOwnerActorId: actor.id,
      reasonCode: `ticket.blocked_by_${pendingReason}`,
      reason: `${work.name} is blocked by corrective Ticket ${blockerId}.`,
      evidenceRefs: [blockerId],
      correlationId: work.source.correlationId,
      causationId: blockerId,
    };
    // A resolved Story is delivered source work waiting for its paired verification Step. The
    // corrective Ticket owns the repair, so blocking that Story must not make it executable normal
    // work again. Only work that is actively executing needs a state transition to park it.
    const next = work.state === 'in_progress' ? 'pending' as const : undefined;
    if (next) {
      const prepared = await this.lifecycle.prepareTransition(work, next, {
        pendingReason: next === 'pending' ? pendingReason : undefined,
        beforeTrace: [marker],
      });
      const updated = TicketSchema.parse({
        ...prepared.ticket,
        blockedByTicketIds: [...new Set([...prepared.ticket.blockedByTicketIds, blockerId])],
      });
      return replaceTicket(prepared.objects, updated);
    }
    const built = await this.traces.build(work, [marker]);
    const updated = TicketSchema.parse({
      ...built.ticket,
      blockedByTicketIds: [...new Set([...built.ticket.blockedByTicketIds, blockerId])],
    });
    const released = await releaseCapacityFor(this.repository, work);
    return [
      ...built.events,
      ...(released ? [released] : []),
      updated,
      createDomainEvent({
        projectId: work.projectId,
        aggregate: { id: work.id, objectType: 'ticket' },
        eventType: 'ticket.blocker_added',
        payload: { blockerId, pendingReason },
        phaseId: work.phaseId,
        stepId: work.stepId,
        ticketId: work.id,
        correlationId: work.source.correlationId,
        causationId: blockerId,
        objectRevision: updated.revision,
      }),
    ];
  }

  async release(blocker: Ticket): Promise<void> {
    const tickets = await this.catalog.list();
    const blocked = tickets.filter(ticket => ticket.blockedByTicketIds.includes(blocker.id));
    const duplicateWaiters = blocker.type === 'bug' ? await this.duplicateReportingWaiters(blocker, tickets) : undefined;
    const sharedBugRelease = blocker.type === 'bug' && blocker.duplicateTicketIds.length > 0 &&
      blocked.filter(ticket => ticket.state === 'pending' && ticket.blockedByTicketIds.length === 1).length > 1;
    for (const ticket of blocked) {
      // A Story, its recheck, and duplicate-reporting CRs can all use the same actor.
      await this.releaseFrom(ticket, blocker.id, { resume: !sharedBugRelease && !duplicateWaiters?.has(ticket.id) });
    }
  }

  /** Drops one blocker from one Ticket, for a blocker that is still open but must not hold it. */
  async releaseFrom(
    blocked: Ticket,
    blockerId: ObjectId,
    options: { resume?: boolean } = {},
  ): Promise<void> {
    const objects = await this.prepareReleaseFrom(blocked, blockerId, options);
    if (objects.length > 0) await this.repository.commit(objects);
  }

  async prepareReleaseFrom(
    blocked: Ticket,
    blockerId: ObjectId,
    options: { resume?: boolean; replacementId?: ObjectId } = {},
  ): Promise<PersistedDomainObject[]> {
    if (!blocked.blockedByTicketIds.includes(blockerId)) return [];
    const blockers = blocked.blockedByTicketIds.filter((id) => id !== blockerId);
    const replacementId = options.replacementId;
    const addedReplacement = replacementId !== undefined && !blockers.includes(replacementId);
    if (addedReplacement) blockers.push(replacementId);
    if (options.resume !== false && blockers.length === 0 && blocked.state === 'pending') {
      const prepared = await this.lifecycle.prepareTransition(blocked, 'in_progress', {
        reasonCode: 'ticket.blocker_cleared',
        reason: `Corrective Ticket ${blockerId} closed; ${blocked.name} can resume.`,
        evidenceRefs: [blockerId],
      });
      const resumed = TicketSchema.parse({ ...prepared.ticket, blockedByTicketIds: blockers });
      return replaceTicket(prepared.objects, resumed);
    }
    const updated = TicketSchema.parse({
      ...blocked,
      ...reviseObjectEnvelope(blocked),
      blockedByTicketIds: blockers,
    });
    return [updated, createDomainEvent({
      projectId: blocked.projectId,
      aggregate: { id: blocked.id, objectType: 'ticket' },
      eventType: replacementId ? 'ticket.blocker_replaced' : 'ticket.blocker_removed',
      payload: {
        blockerId,
        remainingBlockers: blockers.length,
        ...(replacementId ? {
          replacementId,
          addedReplacement,
          traceEventCount: blocked.traceEventCount,
        } : {}),
      },
      phaseId: blocked.phaseId,
      stepId: blocked.stepId,
      ticketId: blocked.id,
      correlationId: blocked.source.correlationId,
      causationId: blockerId,
      objectRevision: updated.revision,
    })];
  }

  /** A CR reporting a duplicate has no share of the disproved diagnosis's repair chain. */
  async duplicateReportingWaiters(bug: BugTicket, tickets: readonly Ticket[]): Promise<Set<ObjectId>> {
    const duplicateParents = new Map(tickets.flatMap(ticket =>
      ticket.type === 'bug' && ticket.duplicateOfTicketId === bug.id && ticket.parentTicketId &&
      ticket.state === 'pending' && ticket.pendingReason === 'duplicate' && bug.duplicateTicketIds.includes(ticket.id)
        ? [[ticket.id, ticket.parentTicketId] as const] : []));
    const waiters = new Set<ObjectId>();
    if (duplicateParents.size === 0) return waiters;

    const replacementTraceCounts = new Map<ObjectId, number>();
    for (const event of await this.repository.list({ objectType: 'domain-event', projectId: bug.projectId })) {
      if (event.objectType !== 'domain-event' || event.phaseId !== bug.phaseId || event.eventType !== 'ticket.blocker_replaced' ||
        event.payload.replacementId !== bug.id || event.payload.addedReplacement !== true ||
        typeof event.payload.traceEventCount !== 'number' || !event.causationId || !event.ticketId ||
        duplicateParents.get(event.causationId) !== event.ticketId) continue;
      replacementTraceCounts.set(event.ticketId, Math.max(
        replacementTraceCounts.get(event.ticketId) ?? -1, event.payload.traceEventCount,
      ));
    }
    for (const ticket of tickets) {
      if (ticket.type !== 'change-request' || !isActiveTicket(ticket) || !ticket.blockedByTicketIds.includes(bug.id) ||
        ticket.sourceTicketIds.includes(bug.id) || ticket.dependencyTicketIds.includes(bug.id) ||
        bug.changeRequestTicketIds.includes(ticket.id)) continue;
      const latestReplacement = replacementTraceCounts.get(ticket.id);
      if (latestReplacement === undefined) continue;
      const addedAgain = (await this.traces.list(ticket.id)).some(event => event.sequence > latestReplacement &&
        event.eventType === 'escalated' && event.causationId === bug.id);
      if (!addedAgain) waiters.add(ticket.id);
    }
    return waiters;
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
}

function replaceTicket(
  objects: readonly PersistedDomainObject[],
  ticket: Ticket,
): PersistedDomainObject[] {
  return objects.map((object) => object.objectType === 'ticket' && object.id === ticket.id ? ticket : object);
}
