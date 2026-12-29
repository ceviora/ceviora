// @vitest-environment node
/**
 * One advisory and version listed both as compromised and as only vulnerable: the findings file has one entry for it, the
 * compromised one, whatever the order of the list. Otherwise ceviora-issues would close its critical Issue.
 */
import { expect, it } from 'vitest';
import { findingsFromVerdict } from '../../../cli/lib/findings.mjs';

const finding = (isMalicious: boolean, over = {}) => ({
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
  ...over,
});
const bad = finding(true, { summary: 'first' });
const known = finding(false);
const again = finding(true, { summary: 'second' });
const elsewhere = finding(false, { advisoryId: 'X-2' });

it.each<[string, object[], string[]]>([
  ['the compromised one last', [known, bad], ['critical']],
  ['the compromised one first', [bad, known], ['critical']],
  ['between two others', [known, bad, known], ['critical']],
  [
    'compromised twice: the first text stays',
    [known, bad, again],
    ['critical'],
  ],
  ['another advisory: its own entry', [elsewhere, bad], ['critical', 'medium']],
])('%s', (_name, findings, severities) => {
  const entries = findingsFromVerdict({ findings });
  expect(entries.map(e => e.severity).sort()).toEqual(severities);
  const compromised = entries.find(e => e.severity === 'critical');
  expect(compromised?.body).toContain('Summary: first');
  expect(compromised).not.toHaveProperty('group');
});
