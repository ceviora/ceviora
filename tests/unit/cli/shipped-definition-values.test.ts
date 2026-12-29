// @vitest-environment node
/** The definition of tj-actions: what it matches. And that every definition rests on public sources only. */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) =>
  JSON.parse(readFileSync(`cli/incidents/${file}`, 'utf8'));

describe('tj-actions/changed-files, March 2025', () => {
  const d = read('tj-actions-changed-files-2025-03.json');

  it('matches the period, the commit and the tags of the advisory and of CISA', () => {
    expect(d.period).toEqual({
      start: '2025-03-12T00:00:00Z',
      end: '2025-03-16T00:00:00Z',
    });
    expect(d.match).toEqual({
      action: {
        repo: 'tj-actions/changed-files',
        maliciousShas: ['0e58ed8671d6b60d0890c21b07f8835ace038e67'],
        mutableRefsAffected: true,
      },
    });
    expect(d.variants).toEqual({
      readsRunnerMemory: true,
      wiper: false,
      selfPropagating: false,
    });
  });

  it('says that its sources give different start times', () => {
    expect(d.unverified[0]).toContain('2025-03-12 00:00 UTC');
    expect(d.unverified[0]).toContain('March 14');
  });
});

it('every definition names public sources only: advisories, agencies and documentation, no article of a vendor', () => {
  const hosts = readdirSync('cli/incidents')
    .filter(f => f.endsWith('.json'))
    .flatMap(f =>
      read(f).sources.map((s: { url: string }) => new URL(s.url).host)
    );
  expect(hosts.length).toBeGreaterThan(0);
  const allowed = [
    'github.com',
    'osv.dev',
    'www.cisa.gov',
    'docs.github.com',
    'registry.npmjs.org',
    // the victims' own statements; shipped-definitions-2026.test.ts ties each host to its own incident
    'access.redhat.com',
    'anvil.servicetitan.com',
    'checkmarx.com',
    'community.bitwarden.com',
    'jaredwray.com',
    'jscrambler.com',
    'tanstack.com',
    'vapi.ai',
    'www.asyncapi.com',
  ];
  expect(hosts.filter(h => !allowed.includes(h))).toEqual([]);
});
