import { describe, expect, it } from 'vitest';
import type { Language } from '../src/domain/planning/execution_plan.js';
import { phaseDeliveryGate } from '../src/domain/quality/delivery_gate.js';
import {
  classifyTestAsset,
  developmentBaselineTestAssetPaths,
  developmentTestSupportPaths,
  inheritedTestAssets,
  testAssetContext,
  type TestAssetKind,
} from '../src/domain/quality/test_assets.js';

describe('test asset classification', () => {
  it.each([
    ['python', 'tests/unit/test_parser.py', 'case'],
    ['python', 'tests/unit/parser_test.py', 'case'],
    ['python', 'tests/conftest.py', 'setup'],
    ['python', 'tests/unit/conftest.py', 'setup'],
    ['python', 'tests/unit/parser_helpers.py', 'helper'],
    ['python', 'pytest.ini', 'config'],
    ['typescript', 'tests/unit/parser.test.ts', 'case'],
    ['typescript', 'tests/unit/parser.spec.tsx', 'case'],
    ['typescript', 'tests/setup/dom.ts', 'setup'],
    ['typescript', 'tests/unit/setup.ts', 'helper'],
    ['typescript', 'tests/unit/globals.d.ts', 'helper'],
    ['typescript', 'vitest.config.mts', 'config'],
    ['typescript', 'tests/fixtures/sample.test.ts', 'data'],
    ['python', 'tests/data/sample.dbc', 'data'],
  ] satisfies Array<[Language, string, TestAssetKind]>)('uses the %s role of %s', (language, file, kind) => {
    expect(classifyTestAsset(file, language)).toBe(kind);
  });

  it('uses scenario and module declarations without counting runner options as selectors', () => {
    const gate = phaseDeliveryGate('P2');
    gate.scenarios = [{
      name: 'report',
      description: 'Run and inspect the report.',
      operation: 'report',
      environment: 'controlled',
      expected: 'Report is valid.',
      execution: { command: 'npm', args: ['run', 'test', '--', '--config', 'tests/shared-config.ts', '--run', 'tests/selected.ts'] },
      inspect: [{ command: 'node', args: ['tests/fixtures/inspect.ts'] }, { command: 'node', args: ['tests/dual.ts'] }],
    }];
    const context = testAssetContext(gate, ['tests/dual.ts']);

    expect(classifyTestAsset('tests/selected.ts', 'typescript', context)).toBe('case');
    expect(classifyTestAsset('tests/shared-config.ts', 'typescript', context)).toBe('helper');
    expect(classifyTestAsset('tests/fixtures/inspect.ts', 'typescript', context)).toBe('scenario');
    expect(classifyTestAsset('tests/dual.ts', 'typescript', context)).toBe('case');
    expect(context.scenarios).toContain('tests/dual.ts');
  });

  it.each(['-x', '--exitfirst', '-qx'])('keeps explicit pytest cases after %s', flag => {
    const gate = phaseDeliveryGate('P2');
    const config = 'tests/pytest.ini';
    const file = 'tests/report_contract.py';
    gate.scenarios = [{
      name: 'report',
      description: 'Check the report.',
      operation: 'report',
      environment: 'controlled',
      expected: 'Report is valid.',
      execution: { command: 'pytest', args: ['-c', config, flag, file] },
    }];

    expect(developmentBaselineTestAssetPaths({ outputs: [config, file] }, 'python', testAssetContext(gate))).toEqual([file]);
  });

  it('retains support in declared delivery and code ownership without selecting it for execution', () => {
    const unit = 'tests/unit/test_report.py';
    const setup = 'tests/unit/conftest.py';
    const data = 'tests/fixtures/report.json';
    const config = 'tests/pytest.ini';
    const step = { iteration: 'P1', phase: 'CODE' as const, outputs: [unit, setup, data, config] };

    expect(developmentBaselineTestAssetPaths(step, 'python')).toEqual([unit]);
    expect(developmentTestSupportPaths(step, 'python')).toEqual([setup, data, config]);
    expect(inheritedTestAssets('CODE', [step], 'python')).toEqual([unit, setup]);
  });

  it('does not turn write patterns into runner selectors', () => {
    const outputs = ['tests/unit/test_*.py', 'tests/unit/test_parser.py'];
    expect(developmentBaselineTestAssetPaths({ outputs }, 'python')).toEqual(['tests/unit/test_parser.py']);
  });
});
