import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Language } from '../domain/planning/execution_plan.js';
import { isExecutableTestPath, VERIFICATION_SUPPLEMENT_DIR } from '../domain/quality/test_assets.js';
import type { Workspace } from './workspace.js';

/** Find the actual case files inside a Runtime-owned supplement root. */
export async function discoverSupplementalTestPaths(
  workspace: Workspace,
  root: string,
  language: Language,
): Promise<string[]> {
  const relativeRoot = path.posix.normalize(root).replace(/\/$/u, '');
  if (!relativeRoot.startsWith(`${VERIFICATION_SUPPLEMENT_DIR}/`)) return [];
  const workspaceRoot = await fs.realpath(workspace.root).catch(() => undefined);
  if (!workspaceRoot) return [];
  const expected = path.join(workspaceRoot, relativeRoot);
  const real = await fs.realpath(expected).catch(() => undefined);
  if (real !== expected) return [];

  const cases: string[] = [];
  await walkTestCases(expected, relativeRoot, language, cases);
  return cases.sort();
}

async function walkTestCases(abs: string, rel: string, language: Language, cases: string[]): Promise<void> {
  const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const childRel = `${rel}/${entry.name}`;
    if (entry.isDirectory()) await walkTestCases(path.join(abs, entry.name), childRel, language, cases);
    else if (entry.isFile() && isExecutableTestPath(childRel, language)) cases.push(childRel);
  }
}
