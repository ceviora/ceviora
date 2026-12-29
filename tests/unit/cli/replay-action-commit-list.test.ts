// @vitest-environment node
// An action whose definition lists many malicious commits (one per moved tag). The commits here are made up: these tests
// do not depend on a shipped definition.
import { describe, expect, it } from 'vitest';
import { buildCard } from '../../../cli/lib/replay-card.mjs';
import {
  NOW,
  collection,
  incident,
  run,
  usesStep,
  wfFile,
  workflow,
} from './replay-fixtures';

const REPO = 'example/action';
const COMMITS = Array.from({ length: 53 }, (_, i) =>
  (i + 1).toString(16).padStart(40, '0')
);
const UNLISTED = 'd'.repeat(40);

const definition = (maliciousShas: string[] = COMMITS) =>
  incident({
    match: {
      action: { repo: REPO, maliciousShas, mutableRefsAffected: true },
    },
  });

const cardFor = (ref: string, over: Record<string, unknown> = {}) =>
  buildCard({
    collection: collection(
      [run(1)],
      wfFile(workflow(usesStep(`${REPO}@${ref}`))),
      over
    ),
    incident: definition(),
    now: NOW,
  });

describe('a definition with many malicious commits', () => {
  it('keeps every commit, in order', () => {
    expect(definition().match.action.maliciousShas).toEqual(COMMITS);
  });

  it('accepts up to 200 commits', () => {
    const many = Array.from({ length: 200 }, (_, i) =>
      (i + 1).toString(16).padStart(40, '0')
    );
    expect(definition(many).match.action.maliciousShas).toHaveLength(200);
    expect(() => definition([...many, UNLISTED])).toThrow();
  });

  it.each([0, 1, 26, 52])('finds a run pinned to commit %i', index => {
    expect(cardFor(COMMITS[index]!).runs[0]?.status).toBe('affected');
  });
});

describe('while the files of the action cannot be read', () => {
  // the collection looked for the action's files and got none, for example because GitHub blocks the repository
  const unread = { coverage: { actions: true, lockfileDirs: true } };

  it('still finds a tag', () => {
    expect(cardFor('v45', unread).runs[0]?.status).toBe('affected');
  });

  it('asks about a commit that is not in the list, instead of leaving it out', () => {
    const found = cardFor(UNLISTED, unread).runs[0];
    expect(found?.status).toBe('needs-review');
    expect(JSON.stringify(found)).toContain('external-action-not-opened');
  });
});
