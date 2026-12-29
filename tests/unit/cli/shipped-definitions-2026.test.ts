// @vitest-environment node
/** The definitions of 2026 that ship: what each one matches, and that none claims more than its sources. */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseIncident } from '../../../cli/lib/replay-incident.mjs';

const read = (id: string) =>
  parseIncident(readFileSync(`cli/incidents/${id}.json`, 'utf8'));

const NPM: Array<[string, number, string[]]> = [
  ['axios-2026-03', 4, ['axios@0.30.4', 'axios@1.14.1']],
  ['bitwarden-cli-2026-04', 1, ['@bitwarden/cli@2026.4.0']],
  ['cap-js-mbt-2026-04', 4, ['@cap-js/sqlite@2.2.2', 'mbt@1.2.48']],
  ['intercom-client-2026-04', 1, ['intercom-client@7.0.4']],
  ['tanstack-2026-05', 84, ['@tanstack/history@1.161.9']],
  [
    'redhat-cloud-services-2026-06',
    96,
    ['@redhat-cloud-services/chrome@2.3.1'],
  ],
  ['jscrambler-2026-07', 9, ['jscrambler@8.14.0', 'grunt-jscrambler@8.5.2']],
  ['opensearch-2026-05', 4, ['@opensearch-project/opensearch@3.8.0']],
  ['mistralai-2026-05', 9, ['@mistralai/mistralai@2.2.4']],
  ['asyncapi-2026-07', 5, ['@asyncapi/specs@6.11.2']],
  ['tensorlake-2026-10', 1, ['tensorlake@0.5.144']],
  [
    'openapi-react-query-codegen-2026-08',
    10,
    ['@7nohe/openapi-react-query-codegen@3.0.4'],
  ],
];
const ACTIONS: Array<[string, string, string[], boolean]> = [
  ['trivy-action-2026-03', 'aquasecurity/trivy-action', [], true],
  ['setup-trivy-2026-03', 'aquasecurity/setup-trivy', [], true],
  ['xygeni-action-2026-03', 'xygeni/xygeni-action', ['v5'], false],
  ['kics-action-2026-03', 'checkmarx/kics-github-action', [], true],
  [
    'checkmarx-ast-action-2026-04',
    'checkmarx/ast-github-action',
    ['2.3.35'],
    false,
  ],
];

describe('the npm definitions of 2026', () => {
  it.each(NPM)('%s lists %i versions, without a duplicate', (id, n, some) => {
    const { match } = read(id);
    expect(match.npm).toHaveLength(n);
    expect(new Set(match.npm).size).toBe(n);
    expect(match.npm).toEqual(expect.arrayContaining(some));
    expect(match.partial).toBe(false);
  });

  it('does not list the clean releases next to the malicious ones', () => {
    for (const clean of ['jscrambler@8.15.0', 'jscrambler@8.22.0'])
      expect(read('jscrambler-2026-07').match.npm).not.toContain(clean);
    for (const clean of ['axios@1.14.0', 'axios@0.30.3'])
      expect(read('axios-2026-03').match.npm).not.toContain(clean);
  });
});

describe('the action definitions of 2026', () => {
  it.each(ACTIONS)('%s matches %s', (id, repo, refs, mutable) => {
    const { action } = read(id).match;
    expect(action.repo).toBe(repo);
    expect(action.refs).toEqual(refs);
    expect(action.mutableRefsAffected).toBe(mutable);
  });

  it('never lists the commit it tells you to pin as malicious', () => {
    for (const [id] of ACTIONS) {
      const d = read(id);
      const pins = d.steps.flatMap(
        (s: { text: string }) => s.text.match(/\b[0-9a-f]{40}\b/g) ?? []
      );
      expect(pins, id).toHaveLength(1);
      expect(d.match.action.maliciousShas, id).not.toContain(pins[0]);
    }
  });
});

const ids = readdirSync('cli/incidents')
  .filter(f => f.endsWith('.json') && f !== 'drill-template.json')
  .map(f => f.replace(/\.json$/, ''));

it('a page of a company is a source of its own incident only', () => {
  const own: Record<string, RegExp> = {
    'access.redhat.com': /^redhat-/,
    'anvil.servicetitan.com': /^servicetitan-/,
    'checkmarx.com': /^(checkmarx|kics)-/,
    'community.bitwarden.com': /^bitwarden-/,
    'jaredwray.com': /^keyv-/,
    'jscrambler.com': /^jscrambler-/,
    'tanstack.com': /^tanstack-/,
    'vapi.ai': /^vapi-/,
    'www.asyncapi.com': /^asyncapi-/,
    'www.cisa.gov': /^tj-actions-/,
  };
  const shared = ['github.com', 'osv.dev', 'registry.npmjs.org'];
  for (const id of ids)
    for (const { url } of read(id).sources) {
      const { host } = new URL(url);
      if (!shared.includes(host))
        expect(id, `${host} in ${id}`).toMatch(own[host] ?? /^$/);
    }
});

const at = (d: { steps: { text: string }[] }, re: RegExp) =>
  d.steps.findIndex(s => re.test(s.text));

it('every npm definition speaks of gh-token-monitor before it revokes anything', () => {
  for (const id of ids) {
    const d = read(id);
    if (!d.match.npm) continue;
    expect(at(d, /gh-token-monitor/), id).toBeGreaterThan(-1);
    expect(at(d, /gh-token-monitor/), id).toBeLessThan(at(d, /^Revoke/));
  }
});

it('a definition with a wiper says not to revoke yet, right after the runs are stopped', () => {
  const wipers = ids.filter(id => read(id).variants.wiper);
  expect(wipers).toEqual(
    expect.arrayContaining([
      'keyv-cacheable-2026-08',
      'onereach-2026-08',
      'ornikar-2026-08',
      'qlik-2026-08',
      'servicetitan-2026-08',
      'tensorlake-2026-10',
      'umadev-2026-08',
    ])
  );
  for (const id of wipers)
    expect(at(read(id), /^Do not revoke a GitHub token yet\./), id).toBe(1);
});

it.each(ids)('%s says so when a behaviour is only not known', id => {
  const d = read(id);
  const notes = d.unverified.join('\n');
  expect(notes).toMatch(/period/);
  if (!d.variants.readsRunnerMemory)
    expect(notes).toContain('variants.readsRunnerMemory is false because');
  const days =
    (Date.parse(d.period.end) - Date.parse(d.period.start)) / 86_400_000;
  expect(days).toBeGreaterThan(0);
  expect(days).toBeLessThanOrEqual(32);
});

it('a definition that is careful about the memory of the runner stays so, and says no source says it', () => {
  const careful = ids.filter(id =>
    read(id).unverified.some((note: string) =>
      note.includes('readsRunnerMemory is true as a precaution:')
    )
  );
  expect(careful).toEqual(
    expect.arrayContaining([
      'ai-sdk-ollama-autotel-2026-06',
      'antv-2026-05',
      'beproduct-nestjs-auth-2026-05',
      'cap-js-openapi-2026-05',
      'contaazul-2026-06',
      'intercom-client-2026-04',
      'leoplatform-2026-06',
      'opensearch-2026-05',
      'redhat-cloud-services-2026-06',
      'squawk-2026-05',
      'tensorlake-2026-10',
      'uipath-2026-05',
      'vapi-server-sdk-2026-06',
    ])
  );
  for (const id of careful) {
    const d = read(id);
    expect(d.variants.readsRunnerMemory, id).toBe(true);
    expect(d.unverified.join('\n'), id).toContain(
      'No source says it for this one.'
    );
  }
});
