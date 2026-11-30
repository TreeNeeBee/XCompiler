import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectContainer } from '../src/workspace/project_container.js';
import { GitService } from '../src/workspace/git.js';
import { GitRepositoryService } from '../src/infrastructure/git/git_repository_service.js';
import { SubprocessSandbox } from '../src/sandbox/subprocess.js';
import { comparePhaseGateInspection, withFrozenWorkspace, withInspectionEnvironment } from '../src/runtime/phase_gate_replay.js';
import { afterEach, describe, expect, it } from 'vitest';
import { QualityAssessmentService } from '../src/application/execution/quality_assessment_service.js';
import { PhaseGateCorrectionService } from '../src/application/project_management/phase_gate_correction_service.js';
import { ProjectStateService } from '../src/application/project_management/project_state_service.js';
import { createObjectId } from '../src/domain/identity/object_id.js';
import { createObjectEnvelope } from '../src/domain/objects/object_envelope.js';
import { PhaseSchema, resolvePhaseDeliveryGate } from '../src/domain/phases/phase.js';
import { ProjectSchema } from '../src/domain/projects/project.js';
import { DeliveryGateFindingSchema, phaseDeliveryGate } from '../src/domain/quality/delivery_gate.js';
import { phaseGateDigest, type PhaseGateCorrectionEvidence, type PhaseGateCorrectionRequest } from '../src/domain/quality/phase_gate_execution.js';
import { DomainObjectRepository } from '../src/infrastructure/repository/domain_object_repository.js';
import { Workspace } from '../src/workspace/workspace.js';
import { objectsOf } from './support/domain_objects.js';

const workspaces: string[] = [];
afterEach(async () => {
  await Promise.all(workspaces.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('Phase delivery gate correction', () => {
  it('compares the same exported artifact in a detached Git worktree and cleans it up', async () => {
    const { repository, service, project, phase, request } = await fixture();
    const candidate = await service.prepare(project.id, phase.id, request);
    const folder = await mkdtemp(path.join(os.tmpdir(), 'xcompiler-frozen-gate-'));
    workspaces.push(folder);
    const container = new ProjectContainer(folder);
    const workspace = container.canonical().workspace;
    await workspace.ensure('.');
    const git = new GitService(workspace);
    await git.ensureRepo();
    await workspace.writeFile('cli.js', "require('node:fs').writeFileSync(process.argv[2], JSON.stringify(['header',1,2,3,4]));");
    await workspace.writeFile('inspect.js', `
      const rows = JSON.parse(require('node:fs').readFileSync(process.argv[2]));
      const count = process.argv[3] === '--expect-envelope' ? 1 : rows.length;
      if (count !== Number(process.argv[4])) process.exitCode = 1;
    `);
    const revision = await git.snapshot(phase.id, 0, 'fixture');
    const repositoryGit = new GitRepositoryService(workspace.root);
    const result = await withFrozenWorkspace({ container, git, repositoryGit, revision, ownerId: phase.id, run: frozen => withInspectionEnvironment(frozen, async environment => {
      const sandbox = new SubprocessSandbox({ ws: frozen, environmentRoot: environment,
        limits: { cpu: 1, memory_mb: 128, wall_seconds: 10, network: 'off' } });
      const evidence = await comparePhaseGateInspection({ workspace: frozen, sandbox, environment, candidate,
        request: { ...request, candidateRevision: revision } });
      return { evidence, root: frozen.root };
    }) });
    expect(result.evidence.originalScene.inspections?.map(item => item.exitCode)).toEqual([1, 0]);
    expect(result.evidence.correctedScene.inspections?.map(item => item.exitCode)).toEqual([0, 0]);
    expect(result.evidence.artifactDigest).toMatch(/^sha256:/);
    expect(await workspace.exists('result.json')).toBe(false);
    expect((await repositoryGit.listWorktrees()).some(tree => tree.path === result.root)).toBe(false);
    expect(await repository.read(phase.id)).toEqual(phase);
  });

  it('retains changed diagnostic prose without treating it as failure identity', async () => {
    const { service, phase, project, request, evidence } = await fixture();
    const replay = { ...evidence, originalScene: { ...evidence.originalScene,
      inspections: evidence.originalScene.inspections!.map((item, i) => i === 0
        ? { ...item, stderrTail: item.stderrTail + ' (elapsed 0.003s)' } : item) } };
    const corrected = await service.apply({ projectId: project.id, phaseId: phase.id, request, evidence: replay });
    expect(corrected.deliveryGateCorrections!.at(-1)!.evidence.originalScene).toEqual(replay.originalScene);
    expect(corrected.qualityAssessmentId).toBeUndefined();
  });

  it('applies one proven inspection value correction and invalidates the old passing assessment', async () => {
    const { repository, state, quality, service, phase, project, failed, previouslyPassed, request, evidence } = await fixture();
    const original = resolvePhaseDeliveryGate(phase);
    const corrected = await service.apply({ projectId: project.id, phaseId: phase.id, request, evidence });
    const current = resolvePhaseDeliveryGate(corrected);

    expect(current).toEqual({
      ...original,
      scenarios: [evidence.correctedScene.scenario, original.scenarios[1]],
    });
    expect(corrected).toMatchObject({ state: 'in_progress', revision: phase.revision + 1 });
    expect(corrected.qualityAssessmentId).toBeUndefined();
    expect(corrected.deliveryGateCorrections).toEqual([expect.objectContaining({
      expectedGateDigest: phaseGateDigest(original),
      newGateDigest: phaseGateDigest(current),
      failedAssessmentId: failed.id,
      evidence,
    })]);
    expect(await repository.read(failed.id)).toEqual(failed);
    const events = objectsOf(await repository.list({ projectId: project.id, objectType: 'domain-event' }), 'domain-event');
    expect(events).toEqual([expect.objectContaining({
      eventType: 'phase.delivery_gate_corrected',
      payload: expect.objectContaining({ failedAssessmentId: failed.id, candidateRevision: request.candidateRevision }),
    })]);

    await expect(state.attachPhaseQuality(corrected, previouslyPassed.id)).rejects.toThrow('current delivery gate');
    const incomplete = await quality.assessPhase({
      phase: corrected, passed: true, evidence: ['The corrected requirement is satisfied.'],
      phaseGateExecution: {
        gateDigest: phaseGateDigest(current), candidateRevision: request.candidateRevision,
        scenes: [evidence.correctedScene], scenarioFindings: [],
      },
    });
    await expect(state.attachPhaseQuality(corrected, incomplete.id)).rejects.toThrow('every declared scenario');
    const newAssessment = await quality.assessPhase({
      phase: corrected, passed: true, evidence: ['Both declared scenarios passed.'],
      phaseGateExecution: { ...incomplete.phaseGateExecution!, scenes: [evidence.correctedScene,
        { ...evidence.correctedScene, scenario: current.scenarios[1]!, inspections: current.scenarios[1]!.inspect?.map(
          inspection => ({ command: [inspection.command, ...inspection.args].join(' '), exitCode: 0, timedOut: false })) }] },
    });
    expect(await state.attachPhaseQuality(corrected, newAssessment.id)).toMatchObject({ qualityAssessmentId: newAssessment.id });
    const unrelated = await quality.assessPhase({ phase: corrected, passed: true, evidence: ['A different command exited zero.'],
      phaseGateExecution: { ...newAssessment.phaseGateExecution!, scenes: [
        { ...evidence.correctedScene, inspections: evidence.correctedScene.inspections!.map(item => ({ ...item, command: 'other-inspector' })) },
        newAssessment.phaseGateExecution!.scenes[1]!,
      ] },
    });
    await expect(state.attachPhaseQuality(corrected, unrelated.id)).rejects.toThrow('every declared scenario');
  });

  it('requires the original gate, exact candidate, named failing option, and paired observed inspection results', async () => {
    const { repository, service, phase, project, request, evidence } = await fixture();
    const ids = { projectId: project.id, phaseId: phase.id };
    const invalidRequests: Partial<PhaseGateCorrectionRequest>[] = [
      { expectedPhaseRevision: phase.revision + 1 },
      { expectedGateDigest: `sha256:${'b'.repeat(64)}` },
      { candidateRevision: 'b'.repeat(40) },
      { inspectionIndex: 1 },
      { artifactPath: 'some-other.json' },
      { previousValue: '5' },
    ];
    for (const change of invalidRequests) {
      await expect(service.apply({ ...ids, request: { ...request, ...change }, evidence })).rejects.toThrow();
    }
    await expect(service.apply({
      ...ids, request,
      evidence: {
        ...evidence,
        originalScene: {
          ...evidence.originalScene,
          inspections: [{ ...evidence.originalScene.inspections![0]!, exitCode: 0 }, evidence.originalScene.inspections![1]!],
        },
      },
    })).rejects.toThrow('frozen replay');
    await expect(service.apply({
      ...ids, request,
      evidence: { ...evidence, correctedScene: { ...evidence.correctedScene, capturedAt: '2026-11-25T01:00:00.000Z' } },
    })).rejects.toThrow('frozen replay');
    expect(await repository.read(phase.id)).toEqual(phase);
    expect(await repository.list({ projectId: project.id, objectType: 'domain-event' })).toHaveLength(0);
  });
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xcompiler-gate-correction-'));
  workspaces.push(root);
  const repository = new DomainObjectRepository(new Workspace(root));
  await repository.load();

  const now = '2026-11-25T00:00:00.000Z';
  const projectEnvelope = createObjectEnvelope({ name: 'Message service', objectType: 'project', now });
  const phaseEnvelope = createObjectEnvelope({ name: 'P1', objectType: 'phase', projectId: projectEnvelope.id, now });
  const scenario = {
    name: 'write-messages', description: 'Export the accepted message records.', operation: 'export',
    environment: 'controlled', expected: 'The export contains four message records and one envelope.',
    execution: { command: 'node', args: ['cli.js', 'result.json'] },
    inspect: [
      { command: 'node', args: ['inspect.js', 'result.json', '--expect-entries', '4'] },
      { command: 'node', args: ['inspect.js', 'result.json', '--expect-envelope', '1'] },
    ],
  } as const;
  const supplementalScenario = { ...scenario, name: 'independent-read', inspect: undefined };
  const gate = {
    ...phaseDeliveryGate('P1'), scenarios: [scenario, supplementalScenario],
  };
  const project = ProjectSchema.parse({
    ...projectEnvelope, topic: { text: 'Build a message service.', digest: 'a'.repeat(64) },
    state: 'in_progress', language: 'typescript', intent: 'greenfield', projectType: 'application',
    projectPlanId: createObjectId(), managementPlanId: createObjectId(), pmActorId: createObjectId(),
    phaseIds: [phaseEnvelope.id], currentPhaseId: phaseEnvelope.id,
  });
  const initialPhase = PhaseSchema.parse({
    ...phaseEnvelope, objective: 'Export message records.', description: 'Deliver the export command.',
    state: 'in_progress', priority: 1, stepIds: [createObjectId()],
    epicTicketId: createObjectId(), planId: createObjectId(), verificationGate: ['Check the export.'],
    deliveryGate: gate,
  });
  await repository.commit([project, initialPhase]);

  const originalScenario = resolvePhaseDeliveryGate(initialPhase).scenarios[0]!;
  const originalScene = {
    scenario: originalScenario, capturedAt: now, command: 'node cli.js result.json',
    exitCode: 0, timedOut: false, stdoutTail: 'exported four records',
    inspections: [
      { command: 'node inspect.js result.json --expect-entries 4', exitCode: 1, timedOut: false, stderrTail: 'expected 4, found 5 entries',
        observedFiles: [{ path: 'result.json', digest: `sha256:${'c'.repeat(64)}` }] },
      { command: 'node inspect.js result.json --expect-envelope 1', exitCode: 0, timedOut: false, stdoutTail: 'one envelope' },
    ],
  };
  const candidateRevision = 'a'.repeat(40);
  const gateDigest = phaseGateDigest(resolvePhaseDeliveryGate(initialPhase));
  const finding = DeliveryGateFindingSchema.parse({
    category: 'test-defect', target: 'functional-test', code: 'entry-count-mismatch',
    summary: 'The inspection failed on its expected entry count.', evidence: ['The inspector counted five entries.'],
    scene: originalScene,
  });
  const quality = new QualityAssessmentService(repository);
  const failed = await quality.assessPhase({
    phase: initialPhase, passed: false, findings: [finding], evidence: finding.evidence,
    phaseGateExecution: {
      gateDigest, candidateRevision, scenes: [originalScene],
      scenarioFindings: [{ scenarioName: originalScenario.name, code: finding.code }],
    },
  });
  const previouslyPassed = await quality.assessPhase({
    phase: initialPhase, passed: true, evidence: ['An earlier gate recorded a pass.'],
    phaseGateExecution: { gateDigest, candidateRevision: 'd'.repeat(40), scenes: [], scenarioFindings: [] },
  });
  const state = new ProjectStateService(repository);
  const phase = await state.attachPhaseQuality(initialPhase, previouslyPassed.id);
  const request: PhaseGateCorrectionRequest = {
    phaseId: phase.id, expectedPhaseRevision: phase.revision, expectedGateDigest: gateDigest,
    failedAssessmentId: failed.id, findingCode: finding.code, candidateRevision,
    scenarioName: originalScenario.name, inspectionIndex: 0, argumentIndex: 3,
    artifactPath: 'result.json', previousValue: '4', replacementValue: '5',
    reason: 'The inspection counts four records and one envelope together.',
  };
  const evidence: PhaseGateCorrectionEvidence = {
    originalScene,
    correctedScene: {
      ...originalScene,
      scenario: {
        ...originalScenario,
        inspect: [{ command: 'node', args: ['inspect.js', 'result.json', '--expect-entries', '5'] }, originalScenario.inspect![1]!],
      },
      inspections: [
        { command: 'node inspect.js result.json --expect-entries 5', exitCode: 0, timedOut: false, stdoutTail: 'five entries' },
        originalScene.inspections[1]!,
      ],
    },
    artifactDigest: `sha256:${'c'.repeat(64)}`,
    judgementEvidence: ['The frozen export has four records within one envelope.'],
  };
  return { repository, state, quality, service: new PhaseGateCorrectionService(repository), phase, project, failed, previouslyPassed, request, evidence };
}
