// @vitest-environment node
/**
 * A repeated key is the error whichever mapping holds it, however many repeats there are and whether another error
 * follows: a nested repeat that comes before an outer one, and a syntax error after the repeat (ADR-0028 section 2).
 */
import { describe, expect, it } from 'vitest';
import { parseWorkflow } from '../../../cli/lib/workflow-audit.mjs';

describe('parseWorkflow and several repeated keys', () => {
  it.each([
    ['a nested repeat before an outer repeat', 'a:\n  x: 1\n  x: 2\na: 3\n'],
    [
      'a nested repeat, an outer repeat and a syntax error after them',
      'a:\n  x: 1\n  x: 2\na: 3\nb: [\n',
    ],
    [
      'a repeat followed by an error that is not a syntax error of the repeat (an invalid character)',
      'a:\n  x: 1\n  x: 2\nc: @x\na: 3\n',
    ],
    ['an outer repeat before a nested one', 'a: 1\na:\n  x: 1\n  x: 2\n'],
    ['repeats in two flow mappings', 'a: {p: 1, p: 2}\nb: {q: 1, q: 2}\n'],
    ['a repeat in a mapping inside a list', 'a:\n  - {p: 1, p: 2}\n'],
  ])('rejects %s as DUPLICATE_KEY', (_, source) => {
    expect(() => parseWorkflow(source)).toThrow(/^YAML error DUPLICATE_KEY/);
  });

  it('reports a syntax error that comes before the repeat as that error', () => {
    expect(() => parseWorkflow('b: [\na: 1\na: 2\n')).toThrow(
      /^YAML error (?!DUPLICATE_KEY)/
    );
  });

  it('accepts a document without a repeat', () => {
    expect(parseWorkflow('a:\n  x: 1\nb:\n  x: 2\n').data).toEqual({
      a: { x: 1 },
      b: { x: 2 },
    });
  });
});
