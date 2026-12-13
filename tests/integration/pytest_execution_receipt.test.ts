import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { runProjectAudit } from '../../src/application/delivery/project_audit.js';
import { getLanguageProfile } from '../../src/application/execution/language_support.js';
import type { Plan } from '../../src/domain/planning/execution_plan.js';
import { SubprocessSandbox } from '../../src/sandbox/subprocess.js';
import { collectTestOutcomes } from '../../src/application/execution/test_outcome.js';
import { runProgramTool, runTestsTool } from '../../src/tools/sandbox.js';
import { Workspace } from '../../src/workspace/workspace.js';
import { bugVerificationSatisfied } from '../../src/application/project_management/bug_verification.js';
import type { BugTicket } from '../../src/domain/tickets/ticket.js';
import type { Step } from '../../src/domain/steps/step.js';

const pytestPython = ['python3', 'python'].map(executable => spawnSync(executable,
  ['-c', 'import sys; import pytest; print(sys.executable)'], { encoding: 'utf8', timeout: 2000 }))
  .find(result => result.status === 0)?.stdout.trim();

it.skipIf(!pytestPython)('replays the Phase finding on collected cases without crediting a skipped or missing original case', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-phase-bug-'));
  try {
    const ws = new Workspace(path.join(root, 'project'));
    const sandbox = new SubprocessSandbox({ ws, language: 'python', environmentRoot: path.join(root, 'env'),
      limits: { cpu: 1, memory_mb: 256, wall_seconds: 10, network: 'off' } });
    await fs.mkdir(path.dirname(sandbox.pythonInVenv), { recursive: true });
    await fs.symlink(pytestPython!, sandbox.pythonInVenv);
    const file = 'tests/test_contract.py', second = 'tests/test_api.py';
    await ws.writeFile(file, "import pytest\ndef test_fixed(): assert True\ndef test_other(): assert False\n@pytest.mark.skip(reason='skip')\ndef test_skipped(): pass\n");
    await ws.writeFile(second, "def test_api(): assert True\n");
    const replay = async (testSelectors: string[], artifactTargets: string[]) => {
      const bug = { failure: { identity: { testSelectors, artifactTargets } } } as BugTicket;
      const result = await runProjectAudit({ ws, sandbox, plan: { language: 'python', phaseId: 'P2', steps: [] } as unknown as Plan,
        profile: getLanguageProfile('python'), originalCheck: { name: 'tests:high-level-design', bug } });
      return result.checks[0]?.caseVerdict?.status;
    };
    expect(await replay([`${file}::test_fixed`, `${second}::test_api`], [file, second])).toBe('passed');
    expect(await replay([`${file}::test_other`], [file])).toBe('recurring');
    expect(await replay([`${file}::test_removed`], [file])).toBe('unverified');
    expect(await replay([`${file}::test_skipped`], [file])).toBe('unverified');
    expect(await replay([], [second])).toBe('passed');
    expect(await replay([], [file, second])).toBe('unverified');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it.skipIf(!pytestPython)('records an executed pytest test and keeps an all-skipped exit zero as scope only', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-pytest-receipt-'));
  try {
    const ws = new Workspace(path.join(root, 'project'));
    const sandbox = new SubprocessSandbox({ ws, language: 'python', environmentRoot: path.join(root, 'environment'),
      limits: { cpu: 1, memory_mb: 256, wall_seconds: 10, network: 'off' } });
    await fs.mkdir(path.dirname(sandbox.pythonInVenv), { recursive: true });
    await fs.symlink(pytestPython!, sandbox.pythonInVenv);
    const file = 'tests/test_evidence.py';
    await ws.writeFile(file, `import pytest

def test_exercised():
    assert 2 + 2 == 4

@pytest.mark.skip(reason='not executed')
def test_skipped():
    raise AssertionError('skipped test body was run')
`);
    const ctx = { ws, sandbox, language: 'python' as const,
      allowedWrites: [], stepId: 'S006', captureVerificationEvidence: true };
    const passed = `${file}::test_exercised`;
    const skipped = `${file}::test_skipped`;
    const run = (selector: string, capture = true) => runProgramTool.run({ args: ['-m', 'pytest', selector] },
      { ...ctx, captureVerificationEvidence: capture });

    expect(await run(passed)).toMatchObject({ ok: true, data: { exitCode: 0, testScope: {
      runner: 'pytest', cwd: '.', selectors: [passed], executedSelectors: [passed],
    } } });
    for (const [selector, capture] of [[skipped, true], [passed, false]] as const) {
      const result = await run(selector, capture);
      expect(result).toMatchObject({ ok: true, data: { exitCode: 0, testScope: { selectors: [selector] } } });
      expect(result.data?.testScope?.executedSelectors).toBeUndefined();
    }

    const declaredFile = 'tests/evidence_contract.py';
    await ws.writeFile(declaredFile, 'def test_explicit_scope():\n    assert True\n');
    const explicit = `${declaredFile}::test_explicit_scope`;
    await expect(runProgramTool.run({ args: ['-m', 'pytest', explicit] }, {
      ...ctx, testAssetContext: { cases: new Set([declaredFile]), scenarios: new Set() },
    })).resolves.toMatchObject({ ok: true, data: { testScope: { executedSelectors: [explicit] } } });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.skipIf(!pytestPython)('retains each completed pytest case when the frozen reporter suite fails', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-pytest-mixed-'));
  try {
    const ws = new Workspace(path.join(root, 'project'));
    const sandbox = new SubprocessSandbox({ ws, language: 'python', environmentRoot: path.join(root, 'environment'),
      limits: { cpu: 1, memory_mb: 256, wall_seconds: 10, network: 'off' } });
    await fs.mkdir(path.dirname(sandbox.pythonInVenv), { recursive: true });
    await fs.symlink(pytestPython!, sandbox.pythonInVenv);
    const file = 'tests/test_evidence.py';
    await ws.writeFile(file, `import pytest

def test_old_failure_fixed():
    assert 2 + 2 == 4

def test_independent_regression():
    assert False

@pytest.mark.skip(reason='not executed')
def test_skipped():
    pass

@pytest.fixture
def broken_teardown():
    yield
    raise RuntimeError('cleanup failed')

def test_passed_body_only(broken_teardown):
    assert True
`);
    await ws.writeFile('tests/other_test.py', 'def test_outside_frozen_gate():\n    assert False\n');
    const ctx = { ws, sandbox, language: 'python' as const, allowedWrites: [], stepId: 'S006',
      testGateArgs: [file], captureBugVerificationCases: true };
    const result = await runTestsTool.run({ args: ['-x', file] }, ctx);
    expect(result).toMatchObject({ ok: false, data: { effectiveArgs: [file], exitCode: 1, caseEvidenceRequested: true } });
    const outcomes = collectTestOutcomes([{ tool: 'run_tests', ...result }], 'INTEGRATION_TEST');
    expect(outcomes[0]).toMatchObject({ status: 'failed', caseEvidenceRequested: true,
      passedCaseSelectors: [`${file}::test_old_failure_fixed`], failedCaseSelectors: [`${file}::test_independent_regression`],
    });
    await expect(runTestsTool.run({ args: ['-x', 'tests/other_test.py'] }, ctx))
      .resolves.toMatchObject({ ok: false, code: 'test_scope_not_allowed' });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.skipIf(!pytestPython)('replays a delivered Bug alongside the reporter gate with supplemental fixtures', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-pytest-original-bug-'));
  try {
    const ws = new Workspace(path.join(root, 'project'));
    const sandbox = new SubprocessSandbox({ ws, language: 'python', environmentRoot: path.join(root, 'environment'),
      limits: { cpu: 1, memory_mb: 256, wall_seconds: 10, network: 'off' } });
    await fs.mkdir(path.dirname(sandbox.pythonInVenv), { recursive: true });
    await fs.symlink(pytestPython!, sandbox.pythonInVenv);
    const baseline = 'tests/test_acceptance.py';
    const original = 'tests/tools/report_reader.py';
    const supplementRoot = 'tests/verification/p2/functional-test/s008/';
    const supplement = `${supplementRoot}test_risk.py`;
    await ws.writeFile(baseline, 'def test_baseline():\n    assert True\n');
    await ws.writeFile(original, 'def test_original():\n    assert True\n');
    await ws.writeFile(`${supplementRoot}conftest.py`, 'import pytest\n\n@pytest.fixture\ndef report_value():\n    return 2\n');
    await ws.writeFile(supplement, 'def test_report_value(report_value):\n    assert report_value == 2\n');
    await ws.writeFile('tests/test_outside.py', 'def test_outside():\n    assert False\n');
    const step = { id: 'S008', type: 'FUNCTIONAL_TEST' } as Step;
    const bug = { verificationContract: { kind: 'test-gate', verificationStepId: step.id,
      verificationStepType: step.type, testSelectors: ['pytest', original] } } as BugTicket;
    const context = { ws, sandbox, language: 'python' as const, allowedWrites: [], stepId: step.id,
      testGateArgs: [baseline], originalBugTestSelectors: [original], captureBugVerificationCases: true,
      supplementalTestRoot: supplementRoot };
    const run = async () => {
      const result = await runTestsTool.run({}, context);
      expect(result.data?.effectiveArgs).toEqual([baseline, supplement, original]);
      return collectTestOutcomes([{ tool: 'run_tests', ...result }], step.type);
    };
    const outcomes = await run();
    expect(outcomes[0]).toMatchObject({ status: 'passed', caseEvidenceRequested: true,
      passedCaseSelectors: [`${baseline}::test_baseline`, `${original}::test_original`, `${supplement}::test_report_value`] });
    expect(bugVerificationSatisfied(bug, step, outcomes)).toBe(true);

    await ws.writeFile(original, 'import pytest\n\n@pytest.mark.skip\ndef test_original():\n    assert True\n');
    expect(bugVerificationSatisfied(bug, step, await run())).toBe(false);

    await fs.symlink(ws.abs(original), ws.abs('tests/tools/alias.py'));
    const denied = await runTestsTool.run({}, { ...context, originalBugTestSelectors: ['tests/tools/alias.py'] });
    expect(denied).toMatchObject({ ok: false, code: 'test_scope_not_allowed' });
    expect(await runTestsTool.run({ args: ['tests/test_outside.py'] }, context))
      .toMatchObject({ ok: false, code: 'test_scope_not_allowed' });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
