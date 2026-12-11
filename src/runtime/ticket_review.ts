import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AuditLogger } from '../audit/audit.js';
import { redactCredentialText } from '../audit/audit.js';
import { BusinessRequestInputError, TicketReviewOwnerSchema, validateBusinessRequestInput,
  assertBusinessRequestInputRecord, type BusinessRequestInput } from '../application/execution/business_request_input.js';
import { OperationActorBindingSchema } from '../application/execution/execution_turn_request.js';
import {
  buildTicketReviewMessages, consumeTicketReview, ticketReviewProtocol, TICKET_PROPAGATION_TEMPLATE_VERSION,
  TICKET_REVIEW_RULE_ID, TicketReviewEvidenceReferenceError, type TicketReviewInput,
} from '../application/execution/ticket_review_request.js';
import { canonicalRuleJson } from '../application/rules/rule_evidence_encoding.js';
import type { RecordReplayController } from '../application/record_replay/controller.js';
import type { XCompilerRuleConfig } from '../config/config.js';
import type { ObjectId } from '../domain/identity/object_id.js';
import type { DomainObjectRepositoryPort } from '../domain/ports/repository.js';
import type { ChangeRequestTicket } from '../domain/tickets/ticket.js';
import type { TicketDelivery } from '../domain/tickets/ticket_review.js';
import { roleProfile } from '../domain/workflow/role.js';
import type { GitRepositoryService } from '../infrastructure/git/git_repository_service.js';
import { FileBusinessRequestAttemptStore } from '../infrastructure/llm/file_business_request_attempt_store.js';
import { FileBusinessRequestInputStore } from '../infrastructure/llm/file_business_request_input_store.js';
import { readFailedTicketReviewAttempt } from '../infrastructure/llm/file_ticket_review_failure.js';
import { assertTicketReviewRetryProof, FileTicketReviewRetryStore } from '../infrastructure/llm/file_ticket_review_retry_store.js';
import { assertArtifactRoot } from '../infrastructure/persistence/immutable_json_artifact.js';
import type { ChatMessage } from '../llm/types.js';
import type { LLMRouter } from '../llm/router.js';
import { GitService } from '../workspace/git.js';
import type { ProjectContainer } from '../workspace/project_container.js';
import { Workspace } from '../workspace/workspace.js';
import { createRuntimeBusinessRequestInputs } from './business_request_inputs.js';
import { createRuntimeBusinessRequestRecovery, sendRuntimeBusinessResponse } from './business_request_recovery.js';
import { correctRuntimeProtocolResponse, recoverRuntimeProtocolCorrection } from './protocol_correction.js';
import { prepareRuntimeRuleRequest } from './rules.js';

/** Read only immutable Git blobs; a candidate symlink is evidence, never a filesystem traversal. */
export async function readTicketReviewArtifacts(input: {
  revision: string; paths: readonly string[];
  filesAt(revision: string): Promise<string[]>;
  readAt(revision: string, file: string): Promise<string>;
}) {
  if (!/^(?:[a-f0-9]{7,40}|[a-f0-9]{64})$/u.test(input.revision)) throw new Error('Review candidate must be a commit identity');
  const paths = [...new Set(input.paths)];
  if (paths.some(file => !file || file.startsWith('/') || file.includes('\\') || file.includes('\0') || file.split('/').includes('..'))) {
    throw new Error('Review evidence paths must be project-relative');
  }
  const files = await input.filesAt(input.revision);
  const selected = [...new Set(paths.flatMap(file => {
    const prefix = `${file.replace(/\/$/u, '')}/`;
    const matches = files.filter(candidate => candidate === file || candidate.startsWith(prefix));
    return matches.length ? matches : [file];
  }))].sort();
  return Promise.all(selected.map(async file => ({
    ref: `${input.revision}:${file}`,
    content: files.includes(file) ? redactCredentialText(await input.readAt(input.revision, file)) : '[Absent from this candidate revision]',
  })));
}

/** A retained legacy result counts only while its entire checked-out candidate remains current. */
export async function isRuntimeRetainedCrCandidateCurrent(
  container: ProjectContainer,
  repositoryGit: Pick<GitRepositoryService, 'listWorktrees'>,
  ticket: Pick<ChangeRequestTicket, 'workspaceBinding'>,
  delivery: Pick<TicketDelivery, 'candidateRevision'>,
): Promise<boolean> {
  const binding = ticket.workspaceBinding;
  const candidate = delivery.candidateRevision;
  if (!binding || !candidate || !binding.relativePath.startsWith('worktrees/') || binding.relativePath.includes('\\')) return false;
  const boundRoot = path.resolve(container.root, binding.relativePath);
  if (!boundRoot.startsWith(container.worktreesRoot + path.sep)) return false;
  if (binding.kind === 'canonical' &&
    (boundRoot !== container.canonical().workspace.root || binding.branch !== container.canonicalBranch)) return false;
  try {
    await assertArtifactRoot(boundRoot, container.root);
    const root = await fs.realpath(boundRoot);
    const known = (await repositoryGit.listWorktrees()).find(worktree => worktree.path === root);
    if (!known || known.branch !== binding.branch || known.head !== candidate) return false;
    const git = new GitService(new Workspace(root)).raw();
    const status = await git.raw(['--no-optional-locks', 'status', '--porcelain']);
    return status.length === 0 && (await git.revparse(['HEAD'])).trim() === candidate &&
      (await git.raw(['symbolic-ref', '--short', 'HEAD'])).trim() === binding.branch;
  } catch {
    return false;
  }
}

/** Scope an explicit retry to the pending propagation request of a locally closed CR. */
export async function resolveRuntimeCrReviewRetry(input: {
  requestId: string; container: ProjectContainer; repository: Pick<DomainObjectRepositoryPort, 'read'>;
  projectId: ObjectId; phaseId: ObjectId;
}) {
  const { requestId, container, repository, projectId, phaseId } = input;
  const root = container.state.abs('llm', 'business-inputs');
  const inputs = new FileBusinessRequestInputStore(root, container.root);
  const record = await inputs.read(requestId);
  const owner = record?.owner;
  if (!record || owner?.kind !== 'ticket-review' || owner.projectId !== projectId || owner.phaseId !== phaseId ||
    record.templateVersion !== TICKET_PROPAGATION_TEMPLATE_VERSION) {
    throw unfinishedReview(requestId, 'ticket_review_retry_scope');
  }
  const phase = await repository.read(phaseId);
  const project = await repository.read(projectId);
  if (phase.objectType !== 'phase' || phase.state !== 'in_progress' || phase.projectId !== projectId ||
    project.objectType !== 'project' || project.currentPhaseId !== phaseId) {
    throw unfinishedReview(requestId, 'ticket_review_retry_scope');
  }
  const ticket = await repository.read(owner.subjectId);
  if (ticket.objectType !== 'ticket' || ticket.type !== 'change-request' || ticket.state !== 'closed' ||
    ticket.projectId !== projectId || ticket.phaseId !== phaseId || ticket.creatorActorId !== owner.actorId) {
    throw unfinishedReview(requestId, 'ticket_review_retry_scope');
  }
  const propagation = ticket.propagationReview;
  const delivery = ticket.deliveries.at(-1);
  if (!propagation || propagation.completedAt || !delivery || propagation.actorId !== owner.actorId ||
    propagation.deliveryRequestId !== delivery.requestId || ticket.stageClosure?.deliveryRequestId !== delivery.requestId) {
    throw unfinishedReview(requestId, 'ticket_review_retry_scope');
  }
  const retries = new FileTicketReviewRetryStore(root, container.root);
  const visited = new Set<string>();
  const selected = requestId.toLowerCase();
  let current = propagation.requestId.toLowerCase();
  while (!visited.has(current)) {
    if (current === selected) return ticket.id;
    visited.add(current);
    const previous = await inputs.read(current);
    const receipt = previous && await retries.read(propagation.requestId, previous);
    if (!receipt) break;
    current = receipt.retryRequestId;
  }
  throw unfinishedReview(requestId, 'ticket_review_retry_scope');
}

/** Authorize the current failed attempt of this CR's still-pending propagation. */
export async function resolveRuntimeCrTicketRetry(input: {
  ticketRef: string; container: ProjectContainer; repository: Pick<DomainObjectRepositoryPort, 'read' | 'list'>;
  projectId: ObjectId; phaseId: ObjectId;
}) {
  const { ticketRef, container, repository, projectId, phaseId } = input;
  const matches = (await repository.list({ objectType: 'ticket', projectId }))
    .filter((ticket): ticket is ChangeRequestTicket => ticket.objectType === 'ticket' &&
      ticket.type === 'change-request' && ticket.phaseId === phaseId &&
      (ticket.name === ticketRef || ticket.id === ticketRef.toLowerCase()));
  const [ticket] = matches;
  if (matches.length !== 1 || !ticket?.propagationReview || ticket.propagationReview.completedAt) {
    throw unfinishedReview(ticketRef, 'ticket_review_retry_scope');
  }
  const { requestId: propagationRequestId } = ticket.propagationReview;
  const root = container.state.abs('llm', 'business-inputs');
  const inputs = new FileBusinessRequestInputStore(root, container.root);
  const retries = new FileTicketReviewRetryStore(root, container.root);
  const visited = new Set<string>();
  let current: string = propagationRequestId;
  let requestId = current;
  for (;;) {
    if (visited.has(current)) throw unfinishedReview(current, 'ticket_review_retry_cycle');
    visited.add(current);
    const record = await inputs.read(current);
    // A recorded authorization can be resumed before its successor's first send.
    if (!record) break;
    requestId = current;
    const receipt = await retries.read(propagationRequestId, record);
    if (!receipt) break;
    current = receipt.retryRequestId;
  }
  const ticketId = await resolveRuntimeCrReviewRetry({ requestId, container, repository, projectId, phaseId });
  if (ticketId !== ticket.id) throw unfinishedReview(ticketRef, 'ticket_review_retry_scope');
  return { ticketId, requestId };
}

/** A transport retry keeps the existing diagnosis round; it never adds another evidence round. */
export async function resolveRuntimeCrDiagnosisRetry(input: {
  requestId: string; container: ProjectContainer; repository: Pick<DomainObjectRepositoryPort, 'read'>;
  projectId: ObjectId; phaseId: ObjectId;
}) {
  const { requestId, container, repository, projectId, phaseId } = input;
  const root = container.state.abs('llm', 'business-inputs');
  const inputs = new FileBusinessRequestInputStore(root, container.root);
  const record = await inputs.read(requestId);
  const owner = record?.owner;
  const phase = await repository.read(phaseId);
  const project = await repository.read(projectId);
  if (phase.objectType !== 'phase' || phase.state !== 'in_progress' || phase.projectId !== projectId ||
    project.objectType !== 'project' || project.currentPhaseId !== phaseId ||
    owner?.kind !== 'ticket-review' || owner.projectId !== projectId || owner.phaseId !== phaseId) {
    throw unfinishedReview(requestId, 'diagnosis_retry_scope');
  }
  const review = phase.problemReviews.find(item => item.id === owner.subjectId);
  const round = review?.rounds.at(-1);
  const source = review?.sourceTicketId && await repository.read(review.sourceTicketId);
  const investigation = round?.investigation && !round.investigation.verdict ? round.investigation : undefined;
  const reviewerId = investigation ? review?.rejection?.submittedByActorId : review?.reporterActorId;
  if (!review || review.origin !== 'change-request-contradiction' || !round || round.verdict ||
    reviewerId !== owner.actorId || !source || source.objectType !== 'ticket' ||
    source.type !== 'change-request' || source.phaseId !== phaseId || source.state === 'closed' || source.state === 'cancelled' ||
    source.workspaceBinding?.revision !== review.candidateIdentity) throw unfinishedReview(requestId, 'diagnosis_retry_scope');
  const retries = new FileTicketReviewRetryStore(root, container.root);
  const visited = new Set<string>();
  const roundRequestId = investigation?.requestId ?? round.requestId;
  let current = roundRequestId.toLowerCase();
  while (!visited.has(current)) {
    if (current === requestId.toLowerCase()) return review.id;
    visited.add(current);
    const previous = await inputs.read(current);
    const receipt = previous && await retries.read(roundRequestId, previous);
    if (!receipt) break;
    current = receipt.retryRequestId;
  }
  throw unfinishedReview(requestId, 'diagnosis_retry_scope');
}

/** The request id belongs to a persisted delivery/report, never to a transient run invocation. */
export async function judgeRuntimeTicketReview(input: TicketReviewInput & {
  config: XCompilerRuleConfig; container: ProjectContainer; recordReplay: RecordReplayController;
  router: LLMRouter; audit: AuditLogger; signal?: AbortSignal; retryFailedRequestId?: string;
  retryRejectedReferences?: boolean;
}) {
  const { container, audit, router, signal, payload } = input;
  const deliveryRequestId = input.logicalRequestId.toLowerCase();
  const actor = OperationActorBindingSchema.parse(input.actor);
  const messages = buildTicketReviewMessages(payload);
  const { templateVersion, outputProtocol } = ticketReviewProtocol(payload.kind);
  const recovery = createRuntimeBusinessRequestRecovery(container, audit);
  const inputs = createRuntimeBusinessRequestInputs(container, audit);
  const root = container.state.abs('llm', 'business-inputs');
  const diagnosis = payload.kind === 'problem-confirmation' && (payload.confirmationMode === 'change-request-contradiction' || payload.confirmationMode === 'rejected-diagnosis-review' || payload.confirmationMode === 'rejected-diagnosis-investigation');
  const retries = payload.kind === 'ticket-propagation' || diagnosis ? new FileTicketReviewRetryStore(root, container.root) : undefined;
  const requested = input.retryFailedRequestId?.toLowerCase();
  let logicalRequestId = deliveryRequestId;
  let authorizedBy: string | undefined;
  const visited = new Set<string>();
  for (;;) {
    if (visited.has(logicalRequestId)) {
      throw new BusinessRequestInputError('identity_conflict', { logicalRequestId, field: 'ticket_review_retry_cycle' });
    }
    visited.add(logicalRequestId);
    const restored = await recovery.resume({ logicalRequestId, signal });
    if (restored.status !== 'not-retained') {
      assertReviewInput(restored.source.input, actor, payload, messages);
      let correction = restored.assessment.outcome === 'unresolved'
        ? await recoverRuntimeProtocolCorrection({ container, logicalRequestId, signal, originalProviderAttemptId: restored.source.response.providerAttemptId })
        : undefined;
      if (restored.assessment.outcome === 'unresolved' && !correction) {
        correction = await correctRuntimeProtocolResponse({ container, audit, router, response: restored.source.response, protocol: outputProtocol, signal });
      }
      try {
        return consumeTicketReview(restored.assessment, payload, correction?.text);
      } catch (error) {
        if (!(error instanceof TicketReviewEvidenceReferenceError) || payload.kind !== 'ticket-propagation' ||
          !retries || restored.status !== 'processed' ||
          (restored.assessment.outcome !== 'valid' && restored.assessment.outcome !== 'normalized')) throw error;
        const record = restored.source.inputRecord;
        const proof = {
          providerAttemptId: restored.record.providerAttemptId,
          attemptDigest: restored.source.attemptRecord.digest,
          rejectedResponse: { responseDigest: restored.record.digest, protocolResultDigest: restored.result.digest },
        };
        let receipt = await retries.read(deliveryRequestId, record);
        if (!receipt && input.retryRejectedReferences && requested === logicalRequestId) {
          signal?.throwIfAborted();
          receipt = await retries.create(deliveryRequestId, record, proof);
        }
        if (!receipt) throw error;
        assertTicketReviewRetryProof(receipt, proof);
        authorizedBy = logicalRequestId;
        logicalRequestId = receipt.retryRequestId;
        continue;
      }
    }

    if (diagnosis && retries) {
      const record = await new FileBusinessRequestInputStore(root, container.root).read(logicalRequestId);
      let receipt = record && await retries.read(deliveryRequestId, record);
      if (record && (receipt || requested === logicalRequestId)) {
        const original = validateBusinessRequestInput({ schemaVersion: record.schemaVersion, logicalRequestId,
          owner: record.owner, templateVersion: record.templateVersion, outputProtocol: record.outputProtocol,
          snapshotDigest: record.snapshotDigest, messages });
        assertBusinessRequestInputRecord(record, original);
        assertReviewInput(original, actor, payload, messages);
        const proof = await readFailedTicketReviewAttempt({ root: container.state.abs('audit'), containerRoot: container.root,
          inputRecord: record, originalInput: original, attemptStore: new FileBusinessRequestAttemptStore(root, container.root) }, signal);
        if (!proof) throw unfinishedReview(logicalRequestId, 'ticket_review_failure_unproven');
        if (receipt) assertTicketReviewRetryProof(receipt, proof);
        if (!receipt) {
          if (proof.restoredFromRetainedInput) await audit.event('note', 'Verified failed diagnosis evidence against its retained original digests', {
            messageId: 'llm.diagnosis_retry_evidence_verified', logicalRequestId, inputDigest: record.inputDigest,
            providerAttemptId: proof.providerAttemptId, attemptDigest: proof.attemptDigest,
            source: 'retained-diagnosis-round',
          }, { persistence: 'required' });
          receipt = await retries.create(deliveryRequestId, record,
            { providerAttemptId: proof.providerAttemptId, attemptDigest: proof.attemptDigest });
        }
        authorizedBy = logicalRequestId;
        logicalRequestId = receipt.retryRequestId;
        continue;
      }
    }
    const retained = await inputs.resume({ logicalRequestId, signal });
    if (retained.status === 'not-found') {
      if (authorizedBy === requested) break;
      throw unfinishedReview(logicalRequestId, 'ticket_review_retry_authorization', authorizedBy);
    }
    assertReviewInput(retained.input, actor, payload, messages);
    let receipt = await retries?.read(deliveryRequestId, retained.record);
    if (receipt?.rejectedResponse) throw unfinishedReview(logicalRequestId, 'ticket_review_retry_failure');
    if (!receipt && retries && requested === logicalRequestId) {
      const proof = await readFailedTicketReviewAttempt({
        root: container.state.abs('audit'), containerRoot: container.root, inputRecord: retained.record,
        attemptStore: new FileBusinessRequestAttemptStore(root, container.root),
      }, signal);
      if (!proof) throw unfinishedReview(logicalRequestId, 'ticket_review_failure_unproven');
      signal?.throwIfAborted();
      receipt = await retries.create(deliveryRequestId, retained.record, proof);
    }
    if (!receipt) {
      // A retained input without a terminal failure or caller adoption cannot grant a send.
      throw unfinishedReview(logicalRequestId, 'ticket_review_unfinished_request');
    }
    authorizedBy = logicalRequestId;
    logicalRequestId = receipt.retryRequestId;
  }
  const pool = router.resolvePool(actor.modelPool ?? roleProfile(actor.role).defaultPool, { inheritFallbacks: actor.modelPool === undefined });
  const owner = TicketReviewOwnerSchema.parse({
    kind: 'ticket-review', projectId: payload.projectId, phaseId: payload.phaseId,
    subjectId: payload.subjectId, executionId: logicalRequestId,
    actorId: actor.actorId, role: actor.role, roleVersion: actor.roleVersion, work: 'review.ticket', ...pool,
  });
  const snapshot = await prepareRuntimeRuleRequest({
    config: input.config, container, recordReplay: input.recordReplay, router, modelPool: pool, logicalRequestId,
    context: { projectId: payload.projectId, role: actor.role, work: 'review.ticket', locale: 'en' },
    bind: { role: actor.role, work: 'review.ticket' }, taskSummary: payload.kind, signal,
  });
  if (!snapshot.requiredRuleIds.includes(TICKET_REVIEW_RULE_ID)) {
    throw new BusinessRequestInputError('snapshot_mismatch', { logicalRequestId, field: 'ticket_review_rule' });
  }
  const processed = await sendRuntimeBusinessResponse({ container, audit, router, request: {
    logicalRequestId, owner, templateVersion, outputProtocol, messages, signal,
  } });
  const correction = processed.assessment.outcome === 'unresolved'
    ? await correctRuntimeProtocolResponse({ container, audit, router, response: processed.source.response, protocol: outputProtocol, signal })
    : undefined;
  return consumeTicketReview(processed.assessment, payload, correction?.text);
}

function assertReviewInput(original: BusinessRequestInput, actor: TicketReviewInput['actor'],
  payload: TicketReviewInput['payload'], messages: readonly ChatMessage[]) {
  const { owner, logicalRequestId } = original;
  const { templateVersion, outputProtocol } = ticketReviewProtocol(payload.kind);
  if (owner.kind !== 'ticket-review' || owner.executionId !== logicalRequestId || owner.actorId !== actor.actorId ||
    owner.role !== actor.role || owner.roleVersion !== actor.roleVersion || owner.projectId !== payload.projectId ||
    owner.phaseId !== payload.phaseId || owner.subjectId !== payload.subjectId ||
    original.templateVersion !== templateVersion ||
    canonicalRuleJson(original.outputProtocol) !== canonicalRuleJson(outputProtocol) ||
    canonicalRuleJson(original.messages) !== canonicalRuleJson(messages)) {
    throw new BusinessRequestInputError('identity_conflict', { logicalRequestId, field: 'ticket_review_delivery' });
  }
}

function unfinishedReview(logicalRequestId: string, field: string, authorizedBy?: string) {
  const error = new BusinessRequestInputError('identity_conflict', { logicalRequestId, field, authorizedBy });
  error.message = `Ticket review recovery stopped for request ${logicalRequestId} (${field})${authorizedBy ? `, following request ${authorizedBy}` : ''}`;
  return error;
}
