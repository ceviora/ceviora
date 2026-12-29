// @vitest-environment node
/** The title of an Issue says that a version is compromised, and only then. */
import { expect, it } from 'vitest';
import { findingsFromVerdict } from '../../../cli/lib/findings.mjs';

it.each([
  [true, 'Compromised package version keyv@5.5.1 (X-1)'],
  [false, 'keyv@5.5.1 X-1'],
])('isMalicious %s: %s', (isMalicious, title) => {
  const [entry] = findingsFromVerdict({
    findings: [
      {
        advisoryId: 'X-1',
        isMalicious,
        summary: null,
        aliases: [],
        ecosystem: 'npm',
        name: 'keyv',
        version: '5.5.1',
        direct: true,
        dev: false,
        reason: 'listed-version',
      },
    ],
  });
  expect(entry?.title).toBe(title);
});
