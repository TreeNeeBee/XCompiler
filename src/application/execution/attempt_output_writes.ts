import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { verifyOutputs } from '../../agents/execution/output_verifier.js';
import type { Plan, Step } from '../../domain/planning/execution_plan.js';
import { runtimeOwnedFile } from '../../domain/workspace/runtime_owned_file.js';
import { resolveWorkspacePath } from '../../tools/path_guard.js';
import { isAllowedWrite, isPathPattern } from '../../tools/types.js';
import { isRuntimeArtifactPath } from '../../workspace/git.js';
import type { Workspace } from '../../workspace/workspace.js';
import { normalizeGitPath } from './v_model_policy.js';

export interface AttemptWriteScope {
  allowedWrites: string[];
  exactWritePaths: string[];
}

export async function preflightOutputWrites(
  ws: Workspace,
  plan: Plan,
  step: Step,
  allowedWrites: string[],
  canCompleteMissingOutputs: boolean,
  isIgnored: (path: string) => Promise<boolean>,
): Promise<{ writeScope: AttemptWriteScope; blocked: Array<{ path: string; reason: string }> }> {
  const writeScope: AttemptWriteScope = { allowedWrites: [...allowedWrites], exactWritePaths: [] };
  const blocked: Array<{ path: string; reason: string }> = [];
  // Patterns describe a result. A file selected later still goes through the tool guard.
  const outputs = step.outputs.filter((output) => !output.endsWith('/') && !isPathPattern(output));
  for (const output of outputs) {
    const target = await resolveWorkspacePath(ws, output, 'required output', {
      forWrite: true,
      relativePathHints: [...step.outputs, ...allowedWrites],
    });
    if (!target.ok) {
      blocked.push({ path: output, reason: target.error });
      continue;
    }
    // Runtime-managed outputs have their own creation paths, such as dependency setup.
    if (runtimeOwnedFile(target.rel, plan.language)) continue;
    try {
      const existing = await statIfPresent(target.abs);
      if (existing?.isFile() && (await verifyOutputs({ step: { outputs: [target.rel] }, ctx: { ws } })).ok) continue;
      const allowed = isAllowedWrite(target.rel, allowedWrites);
      const mayCreate = !allowed && !existing && canCompleteMissingOutputs &&
        target.rel === normalizeGitPath(output).replace(/^\.\//u, '') &&
        !plan.steps.some((other) => other.id !== step.id &&
          (isAllowedWrite(target.rel, other.outputs) || other.outputs.some((file) =>
            normalizeGitPath(file).replace(/^\.\//u, '').startsWith(`${target.rel}/`))));
      if (!allowed && !mayCreate) {
        blocked.push({ path: output, reason: 'outside the current ticket write scope' });
        continue;
      }
      if (mayCreate && (isRuntimeArtifactPath(target.rel) || await isIgnored(target.rel))) {
        blocked.push({ path: output, reason: 'ignored by the candidate repository and cannot be committed' });
        continue;
      }
      await checkWritableDestination(target.abs, existing);
      if (mayCreate) {
        writeScope.allowedWrites.push(target.rel);
        writeScope.exactWritePaths.push(target.rel);
      }
    } catch (error) {
      blocked.push({ path: output, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { writeScope, blocked };
}

async function statIfPresent(file: string) {
  return fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

async function checkWritableDestination(file: string, existing: Awaited<ReturnType<typeof statIfPresent>>): Promise<void> {
  if (existing) {
    if (!existing.isFile()) throw new Error('target is not a regular file');
    await fs.access(file, constants.W_OK);
    return;
  }
  let parent = path.dirname(file);
  let entry = await statIfPresent(parent);
  while (!entry) {
    parent = path.dirname(parent);
    entry = await statIfPresent(parent);
  }
  if (!entry.isDirectory()) throw new Error('parent is not a directory');
  await fs.access(parent, constants.W_OK | constants.X_OK);
}
