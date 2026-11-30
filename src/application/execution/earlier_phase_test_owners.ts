import type { ObjectId } from '../../domain/identity/object_id.js';
import type { DomainObjectRepositoryPort } from '../../domain/ports/repository.js';
import { pythonInspectorPaths, type TestAssetOwnerStep } from '../../domain/quality/test_assets.js';
import type { Phase } from '../../domain/phases/phase.js';
import type { Step } from '../../domain/steps/step.js';

/** In the durable graph the architecture module test paths are carried by both design and module verification. */
export function materializedInspectorPaths(phase: Phase, steps: readonly Step[]): Set<string> {
  const design = steps.find(step => step.type === 'HIGH_LEVEL_DESIGN');
  const verifier = steps.find(step => step.type === 'MODULE_TEST');
  return pythonInspectorPaths(phase.deliveryGate, design?.outputs.filter(file => verifier?.inputs.includes(file)));
}

/**
 * The Steps of every Phase before `phaseId` in its Project, as test owners: which iteration each
 * belonged to, its level, and what it declared. A Phase is read from the repository rather than
 * from its plan file, because the current plan names only the current Phase's Steps.
 */
export async function earlierPhaseTestOwners(
  repository: Pick<DomainObjectRepositoryPort, 'read'>,
  phaseId: ObjectId,
): Promise<TestAssetOwnerStep[]> {
  const phase = await repository.read(phaseId);
  if (phase.objectType !== 'phase') throw new Error(`Object ${phaseId} is not a Phase`);
  const project = await repository.read(phase.projectId);
  if (project.objectType !== 'project') throw new Error(`Object ${phase.projectId} is not a Project`);
  const index = project.phaseIds.indexOf(phase.id);
  if (index < 0) throw new Error(`Phase ${phase.name} is not part of Project ${project.name}`);
  const owners: TestAssetOwnerStep[] = [];
  for (const id of project.phaseIds.slice(0, index)) {
    const earlier = await repository.read(id);
    if (earlier.objectType !== 'phase') throw new Error(`Object ${id} is not a Phase`);
    const steps = await Promise.all(earlier.stepIds.map(async stepId => {
      const step = await repository.read(stepId);
      if (step.objectType !== 'step') throw new Error(`Object ${stepId} is not a Step`);
      return step;
    }));
    const inspectors = materializedInspectorPaths(earlier, steps);
    for (const step of steps) {
      owners.push({ iteration: earlier.name, phase: step.type, outputs: step.outputs, inspectors });
    }
  }
  return owners;
}
