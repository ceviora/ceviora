// @vitest-environment node
/**
 * The lists that two places of the rules read must say the same: a user switch that runs the command after it is read
 * with its options by `commandsOf` (a `WRAPPERS` key), and the one that starts a shell is not a wrapper.
 */
import { describe, expect, it } from 'vitest';
import { USER_SWITCHES } from '../../../cli/lib/workflow-rules.mjs';
import { WRAPPERS } from '../../../cli/lib/workflow-shell.mjs';

describe('the user switches and the wrappers', () => {
  it('a switch that runs a command is a wrapper, one that starts a shell is not', () => {
    for (const [name, kind] of Object.entries(USER_SWITCHES))
      expect(Object.hasOwn(WRAPPERS, name), name).toBe(kind === 'runs');
  });
  it('the kinds are the two the rules read', () => {
    expect(new Set(Object.values(USER_SWITCHES))).toEqual(
      new Set(['runs', 'shell'])
    );
  });
});
