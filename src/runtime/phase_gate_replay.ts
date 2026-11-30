import { createHash } from 'node:crypto';
import { constants, createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { redactCredentialText } from '../audit/audit.js';
import { isProjectFileArgument } from '../application/delivery/inspection_files.js';
import { executeDeliveryScenario, inspectDeliveryScenario } from '../application/delivery/project_audit.js';
import type { PhaseGateCorrectionCandidate } from '../application/project_management/phase_gate_correction_service.js';
import { createObjectId } from '../domain/identity/object_id.js';
import type { DeliveryGateScene, ScenarioArtifactSnapshot } from '../domain/quality/delivery_gate.js';
import type { PhaseGateCorrectionRequest } from '../domain/quality/phase_gate_execution.js';
import type { GitRepositoryService } from '../infrastructure/git/git_repository_service.js';
import { assertArtifactRoot } from '../infrastructure/persistence/immutable_json_artifact.js';
import { releaseSandboxTempLink } from '../sandbox/subprocess.js';
import type { Sandbox } from '../sandbox/types.js';
import type { GitService } from '../workspace/git.js';
import type { ProjectContainer } from '../workspace/project_container.js';
import type { Workspace } from '../workspace/workspace.js';

export async function withFrozenWorkspace<T>(input: {
  container: ProjectContainer;
  git: GitService;
  repositoryGit: GitRepositoryService;
  ownerId: string;
  revision: string;
  signal?: AbortSignal;
  run(workspace: Workspace): Promise<T>;
}): Promise<T> {
  const { container, git, repositoryGit, ownerId, revision, signal } = input;
  const candidate = container.gate(ownerId, createObjectId(), '').workspace;
  const parent = path.dirname(candidate.root);
  await assertArtifactRoot(parent, container.root);
  await container.control.ensure(path.relative(container.root, parent));
  await assertArtifactRoot(parent, container.root);
  signal?.throwIfAborted();
  await git.raw().raw(['worktree', 'add', '--detach', candidate.root, revision]);
  try {
    return await input.run(candidate);
  } finally {
    await repositoryGit.removeWorktree(candidate.root, { force: true });
  }
}

// Only a detached gate worktree and this run's private sandbox environment may be
// restored. Keeping the same paths also preserves virtualenvs and relative links.
export async function withInspectionEnvironment<T>(workspace: Workspace, run: (environment: string) => Promise<T>): Promise<T> {
  const environment = await fs.mkdtemp(path.join(path.dirname(workspace.root), 'inspection-env-'));
  try {
    return await run(environment);
  } finally {
    await Promise.all([releaseSandboxTempLink(environment), fs.rm(environment, { recursive: true, force: true })]);
  }
}

async function withInspectionBaseline<T>(workspace: Workspace, environment: string, run: () => Promise<T>): Promise<T> {
  const checkpoint = await fs.mkdtemp(path.join(path.dirname(workspace.root), 'inspection-baseline-'));
  const directories = [workspace.root, environment];
  try {
    for (const [index, directory] of directories.entries()) {
      await fs.cp(directory, path.join(checkpoint, String(index)), {
        recursive: true, preserveTimestamps: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
      });
    }
    const original = await run();
    // Discard the original arm's writes only after its receipts are captured.
    for (const [index, directory] of directories.entries()) {
      const used = path.join(checkpoint, 'observed-' + index);
      await fs.rename(directory, used);
      try {
        await fs.rename(path.join(checkpoint, String(index)), directory);
      } catch (error) {
        await fs.rename(used, directory);
        throw error;
      }
    }
    return original;
  } finally {
    await fs.rm(checkpoint, { recursive: true, force: true });
  }
}

export async function comparePhaseGateInspection(input: {
  workspace: Workspace;
  sandbox: Sandbox;
  environment: string;
  candidate: PhaseGateCorrectionCandidate;
  request: PhaseGateCorrectionRequest;
}): Promise<{
  originalScene: DeliveryGateScene;
  correctedScene: DeliveryGateScene;
  artifactDigest: string;
  before: ScenarioArtifactSnapshot[];
}> {
  const { workspace, sandbox, candidate, request } = input;
  const scenario = candidate.originalScene.scenario;
  const before = await snapshotReplayArtifact(workspace, request.artifactPath);
  const scene = await executeDeliveryScenario(sandbox, scenario);
  if (scene.timedOut || scene.exitCode !== (scenario.execution?.expectExitCode ?? 0)) {
    throw new Error('The frozen scenario did not complete with its declared exit code');
  }
  const after = await snapshotReplayArtifact(workspace, request.artifactPath);
  if (!after || (before?.mtimeMs === after.mtimeMs && before.digest === after.digest)) {
    throw new Error('The frozen scenario did not produce the named inspection artifact');
  }
  const inspect = async (commands: typeof scenario.inspect) => {
    const receipts = [];
    for (const command of commands ?? []) {
      receipts.push(await inspectDeliveryScenario(sandbox, command, workspace, scenario.inputs));
      await requireSameArtifact();
    }
    return receipts;
  };
  const original = await withInspectionBaseline(workspace, input.environment, () => inspect(scenario.inspect));
  const corrected = await inspect(candidate.correctedScenario.inspect);
  return {
    originalScene: redactPhaseGateScene({ ...scene, inspections: original }),
    correctedScene: redactPhaseGateScene({ ...scene, scenario: candidate.correctedScenario, inspections: corrected }),
    artifactDigest: after.digest,
    before: before ? [{ path: request.artifactPath, mtimeMs: before.mtimeMs }] : [],
  };

  async function requireSameArtifact(): Promise<void> {
    if ((await snapshotReplayArtifact(workspace, request.artifactPath))?.digest !== after?.digest) {
      throw new Error('The inspection changed the scenario artifact used in the comparison');
    }
  }
}

async function snapshotReplayArtifact(workspace: Workspace, relative: string): Promise<{ digest: string; mtimeMs: number } | undefined> {
  const file = await confinedReplayPath(workspace, relative);
  if (!file) return undefined;
  const stat = await fs.stat(file);
  if (!stat.isFile()) throw new Error('The declared inspection artifact is not a file');
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return { digest: `sha256:${hash.digest('hex')}`, mtimeMs: stat.mtimeMs };
}

export async function confinedReplayPath(workspace: Workspace, relative: string): Promise<string | undefined> {
  if (!isProjectFileArgument(relative)) {
    throw new Error('A frozen replay requires a confined project-relative path');
  }
  const root = await fs.realpath(workspace.root);
  const resolved = await fs.realpath(workspace.abs(relative)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!resolved) return undefined;
  const suffix = path.relative(root, resolved);
  if (!suffix || !isProjectFileArgument(suffix.split(path.sep).join('/'))) {
    throw new Error('A frozen replay cannot read outside the project');
  }
  return resolved;
}

export function redactPhaseGateScene(scene: DeliveryGateScene): DeliveryGateScene {
  const redact = <T extends Pick<DeliveryGateScene, 'command' | 'stdoutTail' | 'stderrTail'>>(value: T): T => ({
    ...value,
    command: redactCredentialText(value.command),
    ...(value.stdoutTail === undefined ? {} : { stdoutTail: redactCredentialText(value.stdoutTail) }),
    ...(value.stderrTail === undefined ? {} : { stderrTail: redactCredentialText(value.stderrTail) }),
  });
  return {
    ...redact(scene),
    ...(scene.inspections ? { inspections: scene.inspections.map(redact) } : {}),
  };
}
