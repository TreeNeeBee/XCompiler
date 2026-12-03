import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { SimpleGit } from 'simple-git';
import type { Workspace } from './workspace.js';

/**
 * Where Runtime puts what a gate or a product run leaves in the working copy.
 *
 * A live Phase gate ran its scenario in the canonical working copy and overwrote a file a Step had
 * committed; every merge after it was refused for uncommitted changes and the run stopped. What a
 * run produces is evidence, not a deliverable: it is moved here, one subdirectory per gate or
 * attempt, which git ignores. Runtime never deletes it; clearing it is the user's call.
 */
export const RUNTIME_TEMP_DIR = '.xc-tmp';

/** One Phase delivery gate run. */
export function phaseGateTempDir(phaseName: string, at: string): string {
  return `${RUNTIME_TEMP_DIR}/gates/${segment(phaseName)}-delivery/${timestamp(at)}`;
}

/** One Step attempt. */
export function stepAttemptTempDir(stepName: string, attempt: number): string {
  return `${RUNTIME_TEMP_DIR}/steps/${segment(stepName)}/attempt-${attempt}`;
}

export interface WorkingChange {
  path: string;
  /** Whether HEAD has this path, so its committed content can be put back. */
  tracked: boolean;
  stagedAddition?: boolean;
}

/** Every path that differs from HEAD, untracked files one by one; ignored files are not listed. */
export async function workingChanges(git: SimpleGit): Promise<WorkingChange[]> {
  // Check the source and destination of a rename separately against the write scope.
  const raw = await git.raw(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  const entries = raw.split('\0').filter(Boolean);
  return entries.map((entry) => {
    const code = entry.slice(0, 2);
    const stagedAddition = code.startsWith('A');
    return { path: entry.slice(3), tracked: code !== '??' && !stagedAddition, ...(stagedAddition ? { stagedAddition } : {}) };
  });
}

/**
 * Moves these changes into `tempDir`, keeping their relative paths.
 *
 * An untracked file is moved. A tracked file's changed content is saved there and its committed
 * content restored, so nothing a run produced is lost and nothing committed is left altered.
 */
export async function moveIntoRuntimeTemp(
  ws: Workspace,
  git: SimpleGit,
  changes: readonly WorkingChange[],
  tempDir: string,
): Promise<string[]> {
  const moved: string[] = [];
  for (const change of changes) {
    const source = ws.abs(change.path);
    const target = ws.abs(path.posix.join(tempDir, change.path));
    const entry = await fs.lstat(source).catch(() => undefined);
    if (entry?.isFile() || entry?.isSymbolicLink()) {
      await fs.mkdir(path.dirname(target), { recursive: true });
      if (change.tracked) await fs.cp(source, target, { verbatimSymlinks: true });
      else await fs.rename(source, target);
    }
    if (change.tracked) await git.raw(['--literal-pathspecs', 'checkout', 'HEAD', '--', change.path]);
    if (change.stagedAddition) await git.raw(['--literal-pathspecs', 'reset', 'HEAD', '--', change.path]);
    moved.push(change.path);
  }
  return moved;
}

function segment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/gu, '-');
}

function timestamp(at: string): string {
  return at.replace(/[:.]/gu, '-');
}
