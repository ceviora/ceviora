// @vitest-environment node
/**
 * `locator` answers with the line of the nearest part of a path that exists: a path that goes through an alias or a
 * scalar gets the line of its parent, and one that exists nowhere gets line 1.
 */
import { describe, expect, it } from 'vitest';
import { locator, parseWorkflow } from '../../../cli/lib/workflow-audit.mjs';

const source = `on: push
base: &x
  k: 1
copy: *x
scalar: 1
list:
  - a
  - b
`;
const { doc, lineCounter } = parseWorkflow(source);
const { loc, isLiteral } = locator(doc, lineCounter);

describe('locator', () => {
  it('gives the line of the key for a path that exists', () => {
    expect(loc(['scalar'])).toBe(5);
    expect(loc(['base', 'k'])).toBe(3);
  });

  it('gives the line of the parent when the path goes through an alias', () => {
    expect(loc(['copy', 'k'])).toBe(4);
  });

  it('gives the line of the parent when the path goes through a scalar', () => {
    expect(loc(['scalar', 'x', 'y'])).toBe(5);
  });

  it('gives the line of the list item, and of the list for an index that is not there', () => {
    expect(loc(['list', 1])).toBe(8);
    expect(loc(['list', 9])).toBe(6);
  });

  it('gives line 1 for a path that exists nowhere, and for the empty path', () => {
    expect(loc(['nothing', 'here'])).toBe(1);
    expect(loc([])).toBe(1);
  });

  it('knows that nothing at these paths is a block literal', () => {
    expect(isLiteral(['copy', 'k'])).toBe(false);
    expect(isLiteral(['scalar', 'x'])).toBe(false);
  });
});
