import { createHash } from 'node:crypto';
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';
import type { Workspace } from '../../workspace/workspace.js';

export function isProjectFileArgument(argument: string): boolean {
  return !!argument && !path.posix.isAbsolute(argument) && !path.win32.isAbsolute(argument) &&
    !argument.includes('\\') && !argument.includes('\0') && argument.split('/').every(part => part !== '..' && part !== '.git');
}

function unavailable(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '');
}

function unchanged(before: BigIntStats, after: BigIntStats): boolean {
  return before.isFile() && after.isFile() && before.dev === after.dev && before.ino === after.ino &&
    before.ctimeNs === after.ctimeNs && before.size === after.size;
}

/** Inspect metadata before execution. Read file contents only when a failed inspector needs a receipt. */
export async function prepareInspectionFiles(workspace: Workspace, args: readonly string[]) {
  const root = await fs.realpath(workspace.root);
  const files: { argument: string; real: string; stat: BigIntStats }[] = [];
  for (const argument of new Set(args)) {
    if (!isProjectFileArgument(argument) || argument.startsWith('-')) continue;
    try {
      const real = await fs.realpath(workspace.abs(argument));
      if (!isProjectFileArgument(path.relative(root, real).split(path.sep).join('/'))) continue;
      const stat = await fs.stat(real, { bigint: true });
      if (stat.isFile()) files.push({ argument, real, stat });
    } catch (error) {
      if (!unavailable(error)) throw error;
    }
  }
  return async () => {
    const observed: { path: string; digest: string }[] = [];
    for (const { argument, real, stat } of files) {
      try {
        if (await fs.realpath(workspace.abs(argument)) !== real) continue;
        const handle = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          if (!unchanged(stat, await handle.stat({ bigint: true }))) continue;
          const hash = createHash('sha256');
          for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
          if (unchanged(stat, await handle.stat({ bigint: true }))) {
            observed.push({ path: argument, digest: 'sha256:' + hash.digest('hex') });
          }
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (!unavailable(error)) throw error;
      }
    }
    return observed;
  };
}
