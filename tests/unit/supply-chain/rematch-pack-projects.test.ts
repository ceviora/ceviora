// @vitest-environment node
/** The groups of light projects of a re-match (ADR-0023 section 5, SEC-9): rows and component sets are capped. */
import { describe, expect, it } from 'vitest';
import { packProjects } from '@/app/lib/supply-chain/rematch-heads';

const c = (projectId: string, n: number, sets = 1) => ({ projectId, n, sets });

describe('packProjects', () => {
  it('packs by rows in id order and sends the projects over a page to the heavy path', () => {
    expect(
      packProjects([c('d', 2), c('a', 3), c('b', 3), c('c', 9)], 6)
    ).toEqual({ light: [['a', 'b'], ['d']], heavy: ['c'] });
  });

  it('closes a group when the sets of its projects would pass the set limit', () => {
    const counts = [c('a', 1, 3), c('b', 1, 3), c('c', 1, 3), c('d', 1, 1)];
    expect(packProjects(counts, 1000, 6).light).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('keeps a project with more sets than the limit as a group of its own', () => {
    expect(
      packProjects([c('a', 1, 1), c('b', 1, 50), c('c', 1, 1)], 1000, 6).light
    ).toEqual([['a'], ['b'], ['c']]);
  });

  it('puts a project exactly at the row limit in a group and the next one in the next', () => {
    expect(packProjects([c('a', 6), c('b', 1)], 6).light).toEqual([
      ['a'],
      ['b'],
    ]);
  });
});
