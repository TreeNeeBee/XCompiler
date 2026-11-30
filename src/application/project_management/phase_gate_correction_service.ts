import { createObjectId, type ObjectId } from '../../domain/identity/object_id.js';
import { reviseObjectEnvelope } from '../../domain/objects/object_envelope.js';
import { PhaseSchema, resolvePhaseDeliveryGate, type Phase } from '../../domain/phases/phase.js';
import type { DomainObjectRepositoryPort } from '../../domain/ports/repository.js';
import { DeliveryGateSchema, type DeliveryGate, type DeliveryGateScenario, type DeliveryGateScene } from '../../domain/quality/delivery_gate.js';
import {
  PhaseGateCorrectionSchema, phaseGateDigest,
  type PhaseGateCorrectionEvidence, type PhaseGateCorrectionRequest,
} from '../../domain/quality/phase_gate_execution.js';
import { createDomainEvent } from '../observability/domain_event_factory.js';
import { ProjectStateService } from './project_state_service.js';

export interface PhaseGateCorrectionCandidate {
  phase: Phase;
  correctedGate: DeliveryGate;
  originalScene: DeliveryGateScene;
  correctedScenario: DeliveryGateScenario;
}

export class PhaseGateCorrectionService {
  private readonly state: ProjectStateService;

  constructor(private readonly repository: DomainObjectRepositoryPort) {
    this.state = new ProjectStateService(repository);
  }

  async prepare(projectId: ObjectId, phaseId: ObjectId, request: PhaseGateCorrectionRequest): Promise<PhaseGateCorrectionCandidate> {
    const project = await this.state.requireProject(projectId);
    const phase = await this.state.requirePhase(phaseId);
    if (phaseId !== request.phaseId || phase.projectId !== project.id ||
      project.currentPhaseId !== phase.id || phase.state !== 'in_progress') {
      throw new Error('Delivery gate correction requires the current active Phase');
    }
    const gate = resolvePhaseDeliveryGate(phase);
    if (phase.revision !== request.expectedPhaseRevision || phaseGateDigest(gate) !== request.expectedGateDigest) {
      throw new Error('The Phase revision or delivery gate has changed since the correction was approved');
    }
    const assessment = await this.repository.read(request.failedAssessmentId);
    if (assessment.objectType !== 'quality-assessment' || assessment.subject.objectType !== 'phase' ||
      assessment.subject.id !== phase.id || assessment.projectId !== project.id || assessment.passed ||
      assessment.phaseGateExecution?.gateDigest !== request.expectedGateDigest ||
      assessment.phaseGateExecution.candidateRevision !== request.candidateRevision ||
      !assessment.phaseGateExecution.scenarioFindings.some(item =>
        item.scenarioName === request.scenarioName && item.code === request.findingCode) ||
      !assessment.findings.some(finding => finding.code === request.findingCode)) {
      throw new Error('The failed assessment does not bind the named scenario and finding to this delivery gate and candidate');
    }
    const scenarios = gate.scenarios.filter(scenario => scenario.name === request.scenarioName);
    const scenes = assessment.phaseGateExecution.scenes.filter(scene => scene.scenario.name === request.scenarioName);
    const scenario = scenarios[0];
    const originalScene = scenes[0];
    if (scenarios.length !== 1 || scenes.length !== 1 || !scenario?.execution || !originalScene ||
      JSON.stringify(scenario) !== JSON.stringify(originalScene.scenario) ||
      originalScene.exitCode !== (scenario.execution.expectExitCode ?? 0) || originalScene.timedOut) {
      throw new Error('The named scenario must have a unique recorded execution with its expected process exit');
    }
    const originalInspection = originalScene.inspections?.[request.inspectionIndex];
    const inspector = scenario.inspect?.[request.inspectionIndex];
    if (!originalInspection || originalInspection.exitCode <= 0 || originalInspection.timedOut || !inspector ||
      originalInspection.command !== [inspector.command, ...inspector.args].join(' ') ||
      !/^--[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(inspector.args[request.argumentIndex - 1] ?? '') ||
      inspector.args[request.argumentIndex] !== request.previousValue ||
      !inspector.args.some((arg, index) => index !== request.argumentIndex && arg === request.artifactPath) ||
      request.previousValue === request.replacementValue || request.previousValue.startsWith('-') ||
      request.replacementValue.startsWith('-') || Array.from(request.replacementValue).some(char => char.charCodeAt(0) < 32)) {
      throw new Error('A correction must replace one value of a failed, existing named inspection option');
    }
    if (!originalInspection.observedFiles?.some(file => file.path === request.artifactPath)) {
      throw new Error('The failed assessment has no recorded digest for the inspection artifact. Rerun the original Phase gate and reference its new failed assessment before correcting the inspection.');
    }
    const args = [...inspector.args];
    args[request.argumentIndex] = request.replacementValue;
    const correctedScenario = {
      ...scenario,
      inspect: scenario.inspect!.map((inspection, index) =>
        index === request.inspectionIndex ? { ...inspection, args } : inspection),
    };
    const correctedGate = DeliveryGateSchema.parse({
      ...gate,
      scenarios: gate.scenarios.map(item => item === scenario ? correctedScenario : item),
    });
    return { phase, correctedGate, originalScene, correctedScenario };
  }

  async apply(input: {
    projectId: ObjectId;
    phaseId: ObjectId;
    request: PhaseGateCorrectionRequest;
    evidence: PhaseGateCorrectionEvidence;
  }): Promise<Phase> {
    const { request, evidence } = input;
    const candidate = await this.prepare(input.projectId, input.phaseId, request);
    const { phase, correctedGate } = candidate;
    verifyPhaseGateComparison(candidate, request, evidence);
    const correction = PhaseGateCorrectionSchema.parse({
      ...request,
      newGateDigest: phaseGateDigest(correctedGate),
      evidence,
      approvedAt: new Date().toISOString(),
    });
    const updated = PhaseSchema.parse({
      ...phase, ...reviseObjectEnvelope(phase, { now: correction.approvedAt }),
      deliveryGate: correctedGate,
      qualityAssessmentId: undefined,
      deliveryGateCorrections: [...(phase.deliveryGateCorrections ?? []), correction],
    });
    await this.repository.commit([updated, createDomainEvent({
      projectId: phase.projectId,
      aggregate: { id: phase.id, objectType: 'phase' },
      eventType: 'phase.delivery_gate_corrected',
      correlationId: createObjectId(),
      objectRevision: updated.revision,
      now: correction.approvedAt,
      payload: {
        originalGateDigest: correction.expectedGateDigest,
        newGateDigest: correction.newGateDigest,
        candidateRevision: correction.candidateRevision,
        failedAssessmentId: correction.failedAssessmentId,
        scenarioName: correction.scenarioName,
        findingCode: correction.findingCode,
      },
    })]);
    return updated;
  }
}

export function verifyPhaseGateComparison(
  { originalScene, correctedScenario }: PhaseGateCorrectionCandidate,
  request: PhaseGateCorrectionRequest,
  evidence: Pick<PhaseGateCorrectionEvidence, 'originalScene' | 'correctedScene' | 'artifactDigest'>,
): void {
  const { inspectionIndex } = request;
  const failedInspection = originalScene.inspections![inspectionIndex]!;
  // Frozen candidate, command and outcome bind the replay; diagnostic prose may name a new worktree.
  const replayedInspection = evidence.originalScene.inspections?.[inspectionIndex];
  const recorded = failedInspection.observedFiles ?? [];
  const replayFiles = replayedInspection?.observedFiles;
  const correctedInspections = evidence.correctedScene.inspections;
  const boundInspections = (scene: DeliveryGateScene) => (scene.scenario.inspect ?? []).length === scene.inspections?.length &&
    scene.scenario.inspect?.every((item, index) => [item.command, ...item.args].join(' ') === scene.inspections?.[index]?.command);
  if (!boundInspections(evidence.originalScene) || !boundInspections(evidence.correctedScene) ||
    evidence.originalScene.inspections?.some((item, index) => index !== inspectionIndex &&
      (item.exitCode !== correctedInspections?.[index]?.exitCode || item.timedOut !== correctedInspections[index]?.timedOut)) ||
    JSON.stringify(evidence.originalScene.scenario) !== JSON.stringify(originalScene.scenario) ||
    JSON.stringify(evidence.correctedScene.scenario) !== JSON.stringify(correctedScenario) ||
    evidence.originalScene.capturedAt !== evidence.correctedScene.capturedAt ||
    evidence.originalScene.command !== evidence.correctedScene.command ||
    evidence.originalScene.exitCode !== originalScene.exitCode ||
    evidence.correctedScene.exitCode !== originalScene.exitCode ||
    evidence.originalScene.timedOut || evidence.correctedScene.timedOut ||
    replayedInspection?.exitCode !== failedInspection.exitCode || replayedInspection.timedOut ||
    correctedInspections?.length !== correctedScenario.inspect?.length ||
    correctedInspections?.some(inspection => inspection.exitCode !== 0 || inspection.timedOut)) {
    throw new Error('The frozen replay must reproduce the inspection failure and pass the corrected inspection on the same execution');
  }
  if (!recorded.some(file => file.path === request.artifactPath && file.digest === evidence.artifactDigest) ||
    !replayFiles || recorded.length !== replayFiles.length ||
    !recorded.every(file => replayFiles.some(item => item.path === file.path && item.digest === file.digest))) {
    throw new Error('Frozen inspection inputs do not match the recorded failure');
  }
}
