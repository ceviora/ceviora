// @vitest-environment node
/**
 * `parseWorkflow` checks that the keys of a mapping are unique in one pass per mapping (the parser's own check compares
 * each key with all the keys before it, which is quadratic: a mapping of 20 000 keys took seconds). A repeated key is
 * still an error, and the same one as before (ADR-0028 section 2).
 */
import { describe, expect, it } from 'vitest';
import { parseWorkflow } from '../../../cli/lib/workflow-audit.mjs';

const mapping = (n: number) =>
  'on: pull_request_target\njobs:\n  a:\n    uses: ./.github/workflows/c.yml\n    with:\n' +
  Array.from({ length: n }, (_, i) => `      k${i}: v\n`).join('');

/** CPU time of `fn` in ms (this thread only): it does not grow when other test files run at the same time. */
function cpuMs(fn: () => void) {
  const before = process.threadCpuUsage();
  fn();
  const used = process.threadCpuUsage(before);
  return (used.user + used.system) / 1000;
}

describe('parseWorkflow and the keys of a mapping', () => {
  it('parses a mapping of 20 000 keys within a second', () => {
    const source = mapping(20_000);
    let data: { jobs: { a: { with: object } } } | undefined;
    expect(
      cpuMs(() => {
        data = parseWorkflow(source).data;
      })
    ).toBeLessThan(1000);
    expect(Object.keys(data!.jobs.a.with)).toHaveLength(20_000);
  });

  it('finds a repeated key at the end of a large mapping', () => {
    const source = mapping(20_000) + '      k19999: w\n';
    let thrown: unknown;
    const used = cpuMs(() => {
      try {
        parseWorkflow(source);
      } catch (e) {
        thrown = e;
      }
    });
    expect((thrown as Error).message).toBe('YAML error DUPLICATE_KEY');
    expect(used).toBeLessThan(1000);
  });

  it.each([
    ['at the top level', 'on: push\non: pull_request\n'],
    ['in a nested mapping', 'jobs:\n  a:\n    runs-on: x\n    runs-on: y\n'],
    ['in a flow mapping', 'on: {a: 1, a: 2}\n'],
    [
      'in a step',
      'jobs:\n  a:\n    steps:\n      - uses: x\n        uses: y\n',
    ],
    ['of null', 'a:\n  ~: x\n  null: y\n'],
    ['with an anchor', 'a: 1\n&k a: 2\n'],
    ['in the second of two mappings', 'a:\n  x: 1\nb:\n  y: 1\n  y: 2\n'],
    ['next to another error', 'a: 1\na: 2\nb: [\n'],
  ])('rejects a repeated key %s', (_, source) => {
    expect(() => parseWorkflow(source)).toThrow(/^YAML error DUPLICATE_KEY/);
  });

  it.each([
    ['a number and a string', 'a:\n  1: x\n  "1": y\n'],
    ['a boolean and a string', 'a:\n  true: a\n  "true": b\n'],
    ['keys that differ in case', 'A: 1\na: 2\n'],
    ['the same key in two mappings', 'a:\n  x: 1\nb:\n  x: 2\n'],
    ['alias keys', 'x: &k 1\n*k : 2\n*k : 3\n'],
    ['.nan keys (never equal)', 'a:\n  .nan: 1\n  .nan: 2\n'],
  ])('accepts %s', (_, source) => {
    expect(() => parseWorkflow(source)).not.toThrow();
  });
});
