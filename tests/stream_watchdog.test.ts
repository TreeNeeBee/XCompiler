import { describe, expect, it } from 'vitest';
import { detectCyclicTokenLoop, detectRepeatedTextLoop, RepeatTokenDetector } from '../src/llm/stream_watchdog.js';

describe('stream periodic-loop watchdog', () => {
  it.each(['Markdown', 'JSON'] as const)('allows a wide separator in %s through its last column', format => {
    const columns = Array.from({ length: 16 }, (_, index) => `"Column ${index + 1}"`);
    columns[0] = 'Label \\| value';
    const header = `| ${columns.join(' | ')} |`;
    const content = `${'Context text. '.repeat(120)}\n${header}\n|`;
    const prefix = format === 'JSON' ? JSON.stringify({ content }).slice(0, -2) : content;
    const separator = ' :---: |';

    expect(detectCyclicTokenLoop(prefix + separator.repeat(15))).toBe(false);
    expect(detectCyclicTokenLoop(prefix + separator.repeat(16))).toBe(false);
    expect(detectCyclicTokenLoop(prefix + separator.repeat(17))).toBe(true);
  });

  it('detects a loop when the preceding line does not establish a matching table width', () => {
    const prefix = `${'Context text. '.repeat(120)}\n| Three | Column | Table |\n|`;
    expect(detectCyclicTokenLoop(prefix + ' --- |'.repeat(16))).toBe(true);
    expect(detectCyclicTokenLoop(prefix + '-'.repeat(100))).toBe(true);
    expect(detectCyclicTokenLoop(prefix + 'abc123'.repeat(16))).toBe(true);
  });

  it('detects repeated whole tables even when the final separator has the right width', () => {
    const table = '\n| First | Second |\n| --- | --- |';
    const prefix = 'Context text. '.repeat(120);
    expect(detectCyclicTokenLoop(prefix + table.repeat(16))).toBe(true);
  });

  it('allows identical streamed pieces only while they fill the declared table columns', () => {
    const detector = new RepeatTokenDetector();
    const header = Array.from({ length: 42 }, (_, index) => `Field ${index}`).join('|');
    let output = `${header}\n`;
    const piece = '--- |';
    for (let column = 0; column < 42; column++) {
      output += piece;
      expect(detector.feed(piece, output)).toBe(false);
    }
    expect(detector.feed(piece, output + piece)).toBe(true);
  });
});

describe('stream semantic-loop watchdog', () => {
  it('detects a regularly repeated long-form response loop', () => {
    const repeated =
      'The classifier should produce one technology item, but the failing test reports two items, ' +
      'so the same implementation hypothesis is being repeated instead of producing a patch. ';
    const output = Array.from(
      { length: 40 },
      (_, index) => `${repeated}Next I will inspect candidate ${String(index).padStart(3, '0')} and apply the smallest change. `,
    ).join('');

    expect(detectRepeatedTextLoop(output)).toBe(true);
  });

  it('does not mistake repeated TypeScript fixture fields for a response loop', () => {
    const fixturePositions = [200, 1_400, 1_608, 608, 2_400, 384, 1_912, 720, 3_104, 456];
    const objects = fixturePositions.map((padding, index) =>
      `${'x'.repeat(padding)}{ title: "item-${index}", summary: "summary-${index}", ` +
      'publishedAt: "2025-03-15T10:00:00Z", heat: 1000, tags: [] }',
    );
    const output = JSON.stringify({
      thoughts: 'write a large contract test with representative fixtures',
      actions: [{
        tool: 'write_file',
        args: { path: 'tests/modules/aggregator.test.ts', content: objects.join('\n') },
      }],
      done: false,
    });

    expect(output.length).toBeGreaterThan(6_000);
    expect(detectRepeatedTextLoop(output)).toBe(false);
  });
});
