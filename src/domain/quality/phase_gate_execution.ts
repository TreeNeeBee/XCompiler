import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ObjectIdSchema } from '../identity/object_id.js';
import { DeliveryGateSceneSchema, DeliveryGateSchema, inspectorSourcePath, type DeliveryGate, type DeliveryGateScene } from './delivery_gate.js';

export const PhaseGateDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
export const PhaseGateCandidateSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);

export function phaseGateDigest(gate: DeliveryGate): string {
  const normalized = DeliveryGateSchema.parse(gate);
  return `sha256:${createHash('sha256').update(JSON.stringify(normalized)).digest('hex')}`;
}

export const PhaseGateExecutionSchema = z.object({
  gateDigest: PhaseGateDigestSchema,
  candidateRevision: PhaseGateCandidateSchema,
  originalCheck: z.object({
    ticketId: ObjectIdSchema, failureIdentityKey: z.string().regex(/^[a-f0-9]{64}$/u),
    name: z.string().min(1), status: z.enum(['passed', 'recurring', 'unverified']),
  }).strict().optional(),
  scenes: z.array(DeliveryGateSceneSchema),
  scenarioFindings: z.array(z.object({ scenarioName: z.string().min(1), code: z.string().min(1) }).strict()),
}).strict();

export type PhaseGateExecution = z.infer<typeof PhaseGateExecutionSchema>;

export function failedPhaseFindingScene(execution: PhaseGateExecution, code: string): DeliveryGateScene | undefined {
  const findings = execution.scenarioFindings.filter(item => item.code === code);
  if (findings.length !== 1) return undefined;
  const scenes = execution.scenes.filter(scene => scene.scenario.name === findings[0]!.scenarioName);
  return scenes.length === 1 ? scenes[0] : undefined;
}

/** Source files for failed inspectors, excluding their data inputs and arbitrary shell arguments. */
export function failedInspectorSourcePaths(scene: DeliveryGateScene): string[] {
  if (!scene.scenario.execution || scene.timedOut || scene.exitCode !== (scene.scenario.execution.expectExitCode ?? 0)) return [];
  return (scene.scenario.inspect ?? []).flatMap((command, index) => {
    const receipt = scene.inspections?.[index];
    if (!receipt || receipt.timedOut || receipt.exitCode <= 0 || receipt.command !== [command.command, ...command.args].join(' ')) return [];
    const file = inspectorSourcePath(command);
    return file ? [file] : [];
  });
}

export const PhaseGateCorrectionRequestSchema = z.object({
  phaseId: ObjectIdSchema,
  expectedPhaseRevision: z.number().int().positive(),
  expectedGateDigest: PhaseGateDigestSchema,
  failedAssessmentId: ObjectIdSchema,
  findingCode: z.string().min(1),
  candidateRevision: PhaseGateCandidateSchema,
  scenarioName: z.string().min(1),
  inspectionIndex: z.number().int().nonnegative(),
  argumentIndex: z.number().int().positive(),
  /** The concrete scenario output, passed to the inspector and held fixed during the comparison. */
  artifactPath: z.string().min(1),
  previousValue: z.string().min(1),
  replacementValue: z.string().min(1),
  reason: z.string().trim().min(1),
}).strict();

export type PhaseGateCorrectionRequest = z.infer<typeof PhaseGateCorrectionRequestSchema>;

export const PhaseGateCorrectionEvidenceSchema = z.object({
  originalScene: DeliveryGateSceneSchema,
  correctedScene: DeliveryGateSceneSchema,
  artifactDigest: PhaseGateDigestSchema,
  judgementEvidence: z.array(z.string().min(1)).min(1),
}).strict();

export type PhaseGateCorrectionEvidence = z.infer<typeof PhaseGateCorrectionEvidenceSchema>;

export const PhaseGateCorrectionSchema = PhaseGateCorrectionRequestSchema.extend({
  newGateDigest: PhaseGateDigestSchema,
  evidence: PhaseGateCorrectionEvidenceSchema,
  approvedAt: z.string().datetime({ offset: true }),
}).strict();

export type PhaseGateCorrection = z.infer<typeof PhaseGateCorrectionSchema>;
