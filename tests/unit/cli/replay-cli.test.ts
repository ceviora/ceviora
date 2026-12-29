// @vitest-environment node
// Incident definitions (validation, the shipped files) and the `ceviora-replay` command: usage, exit codes, outputs.
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { main, parseArgs } from '../../../cli/lib/replay-cli.mjs';
import {
  IncidentError,
  parseIncident,
  validateIncident,
} from '../../../cli/lib/replay-incident.mjs';

const INCIDENTS = resolve(__dirname, '../../../cli/incidents');
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'ceviora-replay-'));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

const valid = () => ({
  schema: 'ceviora-incident/1',
  id: 'x-1',
  title: 'X',
  kind: 'npm-campaign',
  period: { start: '2025-11-24T00:00:00Z', end: '2025-11-25T00:00:00Z' },
  match: { npm: ['keyv@6.0.0', '@scope/pkg@1.2.3-beta.1'] },
  variants: { readsRunnerMemory: false, wiper: false, selfPropagating: true },
  steps: [
    { text: 'Revoke', link: 'https://docs.npmjs.com/revoking-access-tokens' },
  ],
  sources: [{ url: 'https://example.com/advisory', retrievedAt: '2026-11-14' }],
});

describe('incident definitions', () => {
  it('accepts a valid definition and normalizes it', () => {
    const d = validateIncident(valid());
    expect(d).toMatchObject({
      id: 'x-1',
      drill: false,
      unverified: [],
      match: { npm: ['keyv@6.0.0', '@scope/pkg@1.2.3-beta.1'], partial: false },
    });
  });

  it.each([
    ['an unknown top-level key', (d: any) => (d.extra = 1)],
    ['a wrong schema', (d: any) => (d.schema = 'ceviora-incident/2')],
    ['a bad id', (d: any) => (d.id = 'Bad Id')],
    ['an unknown kind', (d: any) => (d.kind = 'worm')],
    [
      'a period that is not ISO 8601 UTC',
      (d: any) => (d.period.start = '2025-11-24'),
    ],
    [
      'a period with an offset',
      (d: any) => (d.period.start = '2025-11-24T00:00:00+09:00'),
    ],
    [
      'a period that ends before it starts',
      (d: any) => (d.period.end = '2025-11-23T00:00:00Z'),
    ],
    ['a missing variant', (d: any) => delete d.variants.wiper],
    ['a non-boolean variant', (d: any) => (d.variants.wiper = 'yes')],
    ['an unknown variant', (d: any) => (d.variants.other = true)],
    ['an empty package list', (d: any) => (d.match.npm = [])],
    ['a package without a version', (d: any) => (d.match.npm = ['keyv'])],
    [
      'a package spec with a range',
      (d: any) => (d.match.npm = ['keyv@^6.0.0']),
    ],
    ['no steps', (d: any) => (d.steps = [])],
    [
      'a step link that is not https',
      (d: any) => (d.steps[0].link = 'http://example.com'),
    ],
    [
      'a step link with credentials',
      (d: any) => (d.steps[0].link = 'https://u:p@example.com'),
    ],
    [
      'a javascript: link',
      (d: any) => (d.steps[0].link = 'javascript:alert(1)'),
    ],
    ['a source without a date', (d: any) => delete d.sources[0].retrievedAt],
    [
      'a source URL that is not https',
      (d: any) => (d.sources[0].url = 'file:///etc/passwd'),
    ],
    [
      'too many steps',
      (d: any) => (d.steps = Array.from({ length: 31 }, () => ({ text: 't' }))),
    ],
    ['a very long step', (d: any) => (d.steps[0].text = 'x'.repeat(501))],
  ])('rejects %s', (_n, mutate) => {
    const d = valid();
    mutate(d);
    expect(() => validateIncident(d)).toThrow(IncidentError);
  });

  it.each([
    ['null', 'null'],
    ['an array', '[]'],
    ['text', 'not json'],
  ])('rejects %s', (_n, text) =>
    expect(() => parseIncident(text)).toThrow(IncidentError)
  );

  it('validates an action definition', () => {
    const d: any = valid();
    d.kind = 'action';
    d.match = {
      action: {
        repo: 'Owner/Repo',
        maliciousShas: ['a'.repeat(40)],
        mutableRefsAffected: true,
      },
    };
    expect(validateIncident(d).match).toEqual({
      action: {
        repo: 'owner/repo',
        maliciousShas: ['a'.repeat(40)],
        mutableRefsAffected: true,
        refs: [],
      },
    });
    for (const bad of [
      { repo: 'noslash' },
      { repo: 'a/b', maliciousShas: ['abc'] },
      { repo: 'a/b', mutableRefsAffected: 'yes' },
      { repo: 'a/b', extra: 1 },
    ]) {
      d.match = { action: bad };
      expect(() => validateIncident(d)).toThrow(IncidentError);
    }
  });

  it('validates a vendor definition', () => {
    const d: any = valid();
    d.kind = 'vendor';
    d.match = { secretNames: ['CIRCLECI_*', 'AWS_KEY'] };
    expect(validateIncident(d).match.secretNames).toHaveLength(2);
    d.match = { secretNames: ['lower'] };
    expect(() => validateIncident(d)).toThrow(IncidentError);
  });

  it('a definition and its match have to agree on the kind', () => {
    const d: any = valid();
    d.match = { action: { repo: 'a/b' } };
    expect(() => validateIncident(d)).toThrow(IncidentError);
  });

  it('every shipped definition is valid, cites a source, and names what it could not verify', () => {
    const files = readdirSync(INCIDENTS).filter(f => f.endsWith('.json'));
    expect(files.sort()).toEqual([
      'ai-sdk-ollama-autotel-2026-06.json',
      'antv-2026-05.json',
      'asyncapi-2026-07.json',
      'automagik-genie-pgserve-2026-04.json',
      'axios-2026-03.json',
      'bee-js-2026-11.json',
      'beproduct-nestjs-auth-2026-05.json',
      'bitwarden-cli-2026-04.json',
      'cap-js-mbt-2026-04.json',
      'cap-js-openapi-2026-05.json',
      'cdmbase-2026-11.json',
      'checkmarx-ast-action-2026-04.json',
      'contaazul-2026-06.json',
      'drill-template.json',
      'emilgroup-2026-03.json',
      'immobiliarelabs-backstage-2026-06.json',
      'injective-sdk-2026-07.json',
      'intercom-client-2026-04.json',
      'jscrambler-2026-07.json',
      'keyv-cacheable-2026-08.json',
      'kics-action-2026-03.json',
      'leoplatform-2026-06.json',
      'mastra-2026-06.json',
      'memos-openclaw-plugin-2026-09.json',
      'mistralai-2026-05.json',
      'node-ipc-2026-05.json',
      'onereach-2026-08.json',
      'openapi-react-query-codegen-2026-08.json',
      'opensearch-2026-05.json',
      'openwebconcept-2026-04.json',
      'ornikar-2026-08.json',
      'qlik-2026-08.json',
      'react-native-phone-number-2026-03.json',
      'redhat-cloud-services-2026-06.json',
      'servicetitan-2026-08.json',
      'setup-trivy-2026-03.json',
      'squawk-2026-05.json',
      'subql-common-2026-10.json',
      'tanstack-2026-05.json',
      'tensorlake-2026-10.json',
      'tiledesk-server-2026-05.json',
      'tj-actions-changed-files-2025-03.json',
      'trivy-action-2026-03.json',
      'uipath-2026-05.json',
      'umadev-2026-08.json',
      'vapi-server-sdk-2026-06.json',
      'velora-dex-sdk-2026-04.json',
      'weavedb-wao-2026-05.json',
      'wppconnect-2026-11.json',
      'xygeni-action-2026-03.json',
    ]);
    for (const f of files) {
      const d = parseIncident(readFileSync(join(INCIDENTS, f), 'utf8'));
      expect(d.id, f).toBe(f.replace(/\.json$/, ''));
      expect(d.sources.length, f).toBeGreaterThan(0);
      expect(d.unverified.length, f).toBeGreaterThan(0);
      expect(d.steps.length, f).toBeGreaterThan(3);
    }
    expect(
      parseIncident(
        readFileSync(join(INCIDENTS, 'drill-template.json'), 'utf8')
      ).drill
    ).toBe(true);
  });
});

describe('arguments', () => {
  it.each([
    [['bogus'], /collect or card/],
    [['collect'], /--incident is required/],
    [['card', '--incident', 'a'], /--collection is required/],
    [['collect', '--incident'], /needs a value/],
    [['collect', '--incident', 'a', '--nope'], /unknown option/],
  ])('rejects %j', (argv, message) =>
    expect(() => parseArgs(argv)).toThrow(message)
  );

  it('prints usage with --help and exits 0', async () => {
    let out = '';
    expect(
      await main(['--help'], {}, { stdout: (s: string) => (out += s) })
    ).toBe(0);
    expect(out).toMatch(/Usage:/);
  });
});

describe('ceviora-replay card', () => {
  const SHA = 'a'.repeat(40);
  const workflow =
    'on: push\njobs:\n  build:\n    runs-on: x\n    steps:\n      - uses: tj-actions/changed-files@v45\n        with:\n          t: ${{ secrets.NPM_TOKEN }}\n';
  const incident = () => ({
    ...valid(),
    id: 'cli-test',
    kind: 'action',
    period: { start: '2025-03-14T00:00:00Z', end: '2025-03-15T00:00:00Z' },
    match: {
      action: { repo: 'tj-actions/changed-files', mutableRefsAffected: true },
    },
  });
  // the job exists in the API listing and the workflow sets its permissions, so the run needs no check by hand
  const workflowOk = `permissions:\n  contents: read\n${workflow}`;
  const collection = (over: Record<string, unknown> = {}) => ({
    schema: 'ceviora-replay-collection/1',
    repository: 'o/r',
    visibility: 'private',
    repoCreatedAt: '2020-01-01T00:00:00.000Z',
    incidentId: 'cli-test',
    period: { start: '2025-03-14T00:00:00Z', end: '2025-03-15T00:00:00Z' },
    window: { start: '2025-02-12T00:00:00Z', end: '2025-03-15T00:00:00Z' },
    collectedAt: '2025-03-20T00:00:00.000Z',
    durationMs: 10,
    complete: true,
    errors: [],
    apiCalls: 3,
    retention: { olderRunFound: true },
    runs: [
      {
        id: 1,
        attempt: 1,
        workflowPath: '.github/workflows/ci.yml',
        event: 'push',
        headSha: SHA,
        baseSha: null,
        createdAt: '2025-03-14T10:00:00.000Z',
        dependabot: false,
        fork: false,
      },
    ],
    jobs: {
      '1': [{ id: 1, name: 'build', conclusion: 'success', attempt: 1 }],
    },
    contents: { c1: workflowOk },
    files: { [`${SHA}:.github/workflows/ci.yml`]: 'c1' },
    ...over,
  });

  function setup(coll: unknown) {
    const dir = tmp();
    writeFileSync(join(dir, 'incident.json'), JSON.stringify(incident()));
    writeFileSync(join(dir, 'collection.json'), JSON.stringify(coll));
    return dir;
  }
  const exec = async (
    dir: string,
    extra: string[] = [],
    env: Record<string, string> = {}
  ) => {
    let out = '';
    let err = '';
    const code = await main(
      [
        'card',
        '--incident',
        join(dir, 'incident.json'),
        '--collection',
        join(dir, 'collection.json'),
        '--out',
        join(dir, 'card'),
        ...extra,
      ],
      env,
      {
        stdout: (s: string) => (out += s),
        stderr: (s: string) => (err += s),
        nowMs: () => Date.parse('2026-11-14T00:00:00Z'),
      }
    );
    return { code, out, err };
  };

  it('writes the JSON and the text card (names shown for a private repository), exit 0, and says "complete"', async () => {
    const dir = setup(collection());
    const { code, out } = await exec(dir);
    expect(code).toBe(0);
    expect(out).toMatch(/1 affected/);
    const card = JSON.parse(readFileSync(join(dir, 'card.json'), 'utf8'));
    expect(card.status).toBe('complete');
    expect(card.scope.certain[0].name).toBe('NPM_TOKEN');
    expect(card.metrics.durationMs.card).toBeTypeOf('number');
    expect(readFileSync(join(dir, 'card.txt'), 'utf8')).toContain('NPM_TOKEN');
  });

  it('writes no names for a public repository', async () => {
    const dir = setup(collection({ visibility: 'public' }));
    const { code, out } = await exec(dir);
    expect(code).toBe(0);
    expect(out).toMatch(/names hidden/);
    for (const f of ['card.json', 'card.txt'])
      expect(readFileSync(join(dir, f), 'utf8')).not.toContain('NPM_TOKEN');
  });

  it('writes no names when CI is true, and --show-names overrides', async () => {
    const dir = setup(collection());
    await exec(dir, [], { CI: 'true' });
    expect(readFileSync(join(dir, 'card.txt'), 'utf8')).not.toContain(
      'NPM_TOKEN'
    );
    await exec(dir, ['--show-names'], { CI: 'true' });
    expect(readFileSync(join(dir, 'card.txt'), 'utf8')).toContain('NPM_TOKEN');
  });

  it('--stdout prints the text (redacted the same way) and writes no file', async () => {
    const dir = setup(collection({ visibility: 'public' }));
    const { code, out } = await exec(dir, ['--stdout']);
    expect(code).toBe(0);
    expect(out).toMatch(/Revoke, in this order/);
    expect(out).not.toContain('NPM_TOKEN');
    expect(() => readFileSync(join(dir, 'card.json'))).toThrow();
  });

  it('exits 2 and says INCOMPLETE when the collection stopped (fail closed)', async () => {
    const dir = setup(
      collection({
        complete: false,
        errors: ['GET /actions/runs answered 500'],
      })
    );
    const { code } = await exec(dir);
    expect(code).toBe(2);
    const card = JSON.parse(readFileSync(join(dir, 'card.json'), 'utf8'));
    expect(card.status).toBe('incomplete');
    expect(readFileSync(join(dir, 'card.txt'), 'utf8')).toMatch(/INCOMPLETE/);
  });

  it('exits 2 for a collection made for another incident (the card says so)', async () => {
    const dir = setup(collection({ incidentId: 'other' }));
    const { code } = await exec(dir);
    expect(code).toBe(2);
    expect(
      JSON.parse(readFileSync(join(dir, 'card.json'), 'utf8')).errors.join()
    ).toMatch(/another incident/);
  });

  it('exits 2 for something that is not a collection', async () => {
    const { code, err } = await exec(setup(collection({ schema: 'nope' })));
    expect(code).toBe(2);
    expect(err).toMatch(/not a ceviora-replay collection/);
  });

  it('exits 2 for an invalid definition and says why, without a stack', async () => {
    const dir = setup(collection());
    writeFileSync(
      join(dir, 'incident.json'),
      JSON.stringify({ ...incident(), kind: 'worm' })
    );
    const { code, err } = await exec(dir);
    expect(code).toBe(2);
    expect(err).toMatch(/invalid definition: kind must be one of/);
    expect(err).not.toMatch(/\n\s+at /);
  });

  it('takes an inventory for the upper bound', async () => {
    const dir = setup(collection());
    writeFileSync(
      join(dir, 'incident.json'),
      JSON.stringify({
        ...incident(),
        variants: {
          readsRunnerMemory: true,
          wiper: false,
          selfPropagating: false,
        },
      })
    );
    writeFileSync(
      join(dir, 'inv.json'),
      JSON.stringify({
        repository: [{ name: 'OTHER', updated_at: '2025-03-20T00:00:00Z' }],
      })
    );
    await exec(dir, ['--inventory', join(dir, 'inv.json')]);
    const card = JSON.parse(readFileSync(join(dir, 'card.json'), 'utf8'));
    expect(card.scope.possible).toEqual([
      { name: 'OTHER', updatedAt: '2025-03-20T00:00:00.000Z' },
    ]);
  });
});

describe('ceviora-replay collect', () => {
  it('exits 2 and writes an incomplete collection when GitHub cannot be read', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'incident.json'), JSON.stringify(valid()));
    let out = '';
    let err = '';
    const code = await main(
      [
        'collect',
        '--incident',
        join(dir, 'incident.json'),
        '--repo',
        'o/r',
        '--out',
        join(dir, 'c.json'),
      ],
      { GITHUB_TOKEN: 't' },
      {
        stdout: (s: string) => (out += s),
        stderr: (s: string) => (err += s),
        fetchImpl: async () => new Response('{}', { status: 500 }),
        sleep: async () => {},
        nowMs: () => Date.parse('2026-11-14T00:00:00Z'),
      }
    );
    expect(code).toBe(2);
    expect(out).toMatch(/INCOMPLETE/);
    expect(err).toMatch(/answered 500/);
    const written = JSON.parse(readFileSync(join(dir, 'c.json'), 'utf8'));
    expect(written.complete).toBe(false);
    expect(JSON.stringify(written)).not.toContain('"t"');
  });

  it('exits 2 without GITHUB_TOKEN, before any request', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'incident.json'), JSON.stringify(valid()));
    let called = false;
    const code = await main(
      [
        'collect',
        '--incident',
        join(dir, 'incident.json'),
        '--repo',
        'o/r',
        '--out',
        join(dir, 'c.json'),
      ],
      {},
      {
        stdout: () => {},
        stderr: () => {},
        fetchImpl: async () => {
          called = true;
          return new Response('{}');
        },
      }
    );
    expect(code).toBe(2);
    expect(called).toBe(false);
  });
});
