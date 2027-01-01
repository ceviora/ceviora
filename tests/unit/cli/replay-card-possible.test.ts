// @vitest-environment node
/** The secrets that could have been read, the lists that are missing, and what the definitions assume. */
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { redactNames, renderText } from '../../../cli/lib/replay-card.mjs';
import { main } from '../../../cli/lib/replay-cli.mjs';
import {
  END,
  SHA2,
  card,
  collection,
  incident,
  run,
  usesStep,
  wfFile,
  workflow,
} from './replay-fixtures';

const AFTER = '2025-04-01T00:00:00Z';
const BEFORE = '2025-01-01T00:00:00Z';
const list = (name: string, updated_at = AFTER) => [{ name, updated_at }];
const memory = () =>
  incident({
    variants: { readsRunnerMemory: true, wiper: false, selfPropagating: false },
  });
const step = `${usesStep('tj-actions/changed-files@v45')}        with:\n          t: \${{ secrets.K }}\n`;
const make = (inventory: unknown, over = {}, environment = '') =>
  card(
    [run(1, over)],
    wfFile(
      workflow(step).replace(
        '    runs-on',
        `${environment ? `    environment: ${environment}\n` : ''}    runs-on`
      )
    ),
    memory(),
    { inventory }
  );
const byDependabot = { dependabot: true };
type Item = { name?: string; source?: string };
const of = (c: { verification: Item[] }, name: string) =>
  c.verification.find(v => v.name === name);

describe('a run of Dependabot', () => {
  const lists = { repository: [], organization: [] };
  it.each([
    [AFTER, true],
    [BEFORE, false],
  ])('a secret that only Dependabot has (%s)', (at, rotated) => {
    const c = make(
      { ...lists, dependabot: [...list('K'), ...list('ONLY', at)] },
      byDependabot
    );
    expect(of(c, 'ONLY')).toMatchObject({
      source: 'both',
      updatedAt: new Date(at).toISOString(),
      rotatedAfterPeriod: rotated,
    });
    expect(c.status).toBe('complete');
  });
  it('an old copy at Dependabot decides over a new one in the repository', () => {
    const c = make(
      {
        ...lists,
        repository: list('P'),
        dependabot: [...list('K'), ...list('P', BEFORE)],
      },
      byDependabot
    );
    expect(of(c, 'P')).toMatchObject({
      source: 'both',
      rotatedAfterPeriod: false,
    });
  });
  it('the list of Dependabot is missing', () => {
    const c = make({ ...lists, repository: list('P') }, byDependabot);
    for (const name of ['K', 'P'])
      expect(of(c, name)).toMatchObject({
        rotatedAfterPeriod: null,
        unknownIn: ['Dependabot'],
      });
    expect(c.scope.possibleNote).toContain('Dependabot');
    expect(c.status).toBe('needs-review');
  });
});

describe('a run of Dependabot whose jobs refer to no secret', () => {
  const plain = wfFile(workflow(usesStep('tj-actions/changed-files@v45')));
  const inventory = {
    repository: list('P'),
    organization: [],
    dependabot: [...list('P', BEFORE), ...list('Q', BEFORE)],
  };
  it.each([
    ['alone', [run(1, byDependabot)]],
    ['next to another run', [run(1), run(2, byDependabot)]],
  ])('its secrets are in the upper bound: %s', (_name, runs) => {
    const c = card(runs, plain, memory(), { inventory });
    for (const name of ['P', 'Q'])
      expect(of(c, name)).toMatchObject({ rotatedAfterPeriod: false });
    expect(c.scope.possible!.map((s: Item) => s.name)).toEqual(['P', 'Q']);
  });
  it('without such a run they are not', () => {
    const c = card([run(1)], plain, memory(), { inventory });
    expect(of(c, 'P')).toMatchObject({ rotatedAfterPeriod: true });
    expect(of(c, 'Q')).toBeUndefined();
  });
});

it('another run does not make an unknown update a known one', () => {
  const inventory = {
    repository: list('K'),
    organization: list('SHARED'),
    dependabot: list('OTHER'),
  };
  for (const runs of [[run(1, byDependabot)], [run(1, byDependabot), run(2)]]) {
    const c = card(runs, wfFile(workflow(step)), memory(), { inventory });
    expect(of(c, 'K')).toMatchObject({
      rotatedAfterPeriod: null,
      unknownIn: ['Dependabot secrets of the organization'],
    });
    expect(c.status).toBe('needs-review');
  }
});

it('a name that runs of both kinds used is known when Dependabot has it, or when there is no organization', () => {
  const both = (inventory: unknown) =>
    card([run(1, byDependabot), run(2)], wfFile(workflow(step)), incident(), {
      inventory,
    });
  const unknown = { unknownIn: ['Dependabot secrets of the organization'] };
  const lists = { repository: list('K'), organization: list('OTHER') };
  expect(of(both({ ...lists, dependabot: [] }), 'K')).toMatchObject(unknown);
  expect(of(both({ ...lists, dependabot: list('OTHER') }), 'K')).toMatchObject(
    unknown
  );
  for (const inventory of [
    { ...lists, dependabot: list('K') },
    { ...lists, organization: [], dependabot: [] },
  ]) {
    const c = both(inventory);
    expect(of(c, 'K')).toMatchObject({ rotatedAfterPeriod: true });
    expect(c.status).toBe('complete');
  }
});

it('a run of Dependabot that is not on the card changes nothing', () => {
  const inventory = {
    repository: list('K'),
    organization: list('SHARED'),
    dependabot: [...list('K', BEFORE), ...list('ONLY')],
  };
  const files = {
    ...wfFile(workflow(step)),
    ...wfFile(workflow('      - run: true\n'), SHA2),
  };
  const other = run(2, { ...byDependabot, headSha: SHA2 });
  for (const runs of [[run(1)], [run(1), other]]) {
    const c = card(runs, files, memory(), { inventory });
    expect(c.runs).toHaveLength(1);
    expect(of(c, 'K')).toMatchObject({ rotatedAfterPeriod: true });
    expect(of(c, 'ONLY')).toBeUndefined();
    expect(c.scope.inventoryNote).toBeNull();
  }
});

it('tells what an empty list of the organization is taken for, when Dependabot started a run', () => {
  const inventory = { repository: list('K'), organization: [], dependabot: [] };
  const alone = make(inventory, byDependabot);
  expect(renderText(alone)).toContain(
    'repository for one of a personal account'
  );
  expect(renderText(alone)).toContain(
    'K (certain, Dependabot): no Dependabot secret of this name in the inventory'
  );
  expect(renderText(make(inventory))).not.toContain('personal account');
});

it('the environment of a job that refers to no secret is in the upper bound', () => {
  const plain = wfFile(
    workflow(usesStep('tj-actions/changed-files@v45')).replace(
      '    runs-on',
      '    environment: prod\n    runs-on'
    )
  );
  const make2 = (environments: unknown) =>
    card([run(1)], plain, memory(), {
      inventory: { repository: list('X'), organization: [], environments },
    });
  const c = make2({ prod: list('DEPLOY', BEFORE) });
  expect(of(c, 'DEPLOY')).toMatchObject({ rotatedAfterPeriod: false });
  expect(of(make2({}), 'X')).toMatchObject({ unknownIn: ['environment prod'] });
});

it('an update at the very end of the incident is not one after it', () => {
  const at = (ms: number) =>
    of(
      make({
        repository: list('K', new Date(Date.parse(END) + ms).toISOString()),
        organization: [],
      }),
      'K'
    );
  expect(at(0)).toMatchObject({ rotatedAfterPeriod: false });
  expect(at(1)).toMatchObject({ rotatedAfterPeriod: true });
});

it('the upper bound shows no time for a secret when one copy has none', () => {
  const c = make({
    repository: list('X'),
    organization: [{ name: 'X' }, ...list('Y')],
  });
  expect(c.scope.possible).toEqual([
    { name: 'X', updatedAt: null },
    { name: 'Y', updatedAt: new Date(AFTER).toISOString() },
  ]);
});

describe('the environments of several jobs', () => {
  const job = (name: string, environment: string) =>
    `  ${name}:\n    environment: ${environment}\n    runs-on: ubuntu-latest\n    steps:\n${step}`;
  const wf = (first: string, second: string) =>
    wfFile(`on: push\njobs:\n${job('a', first)}${job('b', second)}`);
  const make2 = (files: Record<string, string>, environments: unknown) =>
    card([run(1)], files, memory(), {
      inventory: { repository: [], organization: [], environments },
    });
  it('every one of them counts, whatever the order and the case', () => {
    for (const files of [wf('prod', 'dev'), wf('dev', 'prod')]) {
      const old = make2(files, { PROD: list('K', BEFORE), Dev: list('K') });
      expect(of(old, 'K')).toMatchObject({ rotatedAfterPeriod: false });
      expect(of(make2(files, { Dev: list('K') }), 'K')).toMatchObject({
        unknownIn: ['environment prod'],
      });
      const more = make2(files, { PROD: list('X'), Dev: list('Y') });
      expect(more.scope.possible!.map((s: Item) => s.name)).toEqual(['X', 'Y']);
    }
  });
  it('a computed name puts the secrets of every environment into the upper bound', () => {
    const c = make2(wf('${{ inputs.t }}', 'dev'), {
      dev: list('K'),
      other: list('ONLY'),
    });
    expect(c.scope.possible!.map((s: Item) => s.name)).toEqual(['ONLY']);
  });
});

describe('a secret that is in none of the lists', () => {
  const other = { repository: list('OTHER') };
  it('is not on GitHub when every list is there, and nothing is left to check', () => {
    const c = make({ ...other, organization: [] });
    expect(of(c, 'K')).toMatchObject({
      absent: true,
      rotatedAfterPeriod: null,
    });
    expect(c.status).toBe('complete');
    expect(renderText(c)).toContain('K (certain): in none of the lists');
    expect(renderText(redactNames(c))).toContain('(1 in none of the lists');
  });
  it('can be in the organization when that list was left out', () => {
    const c = make(other);
    expect(of(c, 'K')).toMatchObject({ unknownIn: ['organization'] });
    expect(c.status).toBe('needs-review');
  });
});

describe('a Dependabot secret that is in none of the lists', () => {
  const lists = { repository: [], dependabot: list('OTHER') };
  it('can be one of the organization, whose Actions list does not show it', () => {
    for (const organization of [undefined, list('SHARED'), list('K')]) {
      const c = make({ ...lists, organization }, byDependabot);
      expect(of(c, 'K')).toMatchObject({
        unknownIn: ['Dependabot secrets of the organization'],
      });
      expect(c.status).toBe('needs-review');
      expect(renderText(c)).toMatch(/of the organization/);
    }
  });
  it('is gone when there is no organization', () => {
    const c = make({ ...lists, organization: [] }, byDependabot);
    expect(of(c, 'K')).toMatchObject({ absent: true });
    expect(c.status).toBe('complete');
  });
});

it('"updated on GitHub" takes every list that an affected run could use, and a new time in each copy', () => {
  const states = ['no list', 'not in it', BEFORE, AFTER, 'no time'];
  const wf = wfFile(
    workflow(step).replace('    runs-on', '    environment: prod\n    runs-on')
  );
  const listOf = (state: string) =>
    state === 'no list'
      ? undefined
      : [
          { name: 'OTHER', updated_at: AFTER },
          ...(state === 'not in it'
            ? []
            : [{ name: 'X', updated_at: state === 'no time' ? null : state }]),
        ];
  const kinds = [[run(1)], [run(1), run(2, byDependabot)]];
  let updated = 0;
  for (const [kind, runs] of kinds.entries())
    for (let n = 0; n < states.length ** 4; n++) {
      const [repository, organization, prod, dependabot] = [0, 1, 2, 3].map(
        i => states[Math.floor(n / states.length ** i) % states.length]!
      ) as [string, string, string, string];
      const c = card(runs, wf, memory(), {
        inventory: {
          repository: listOf(repository),
          organization: listOf(organization),
          dependabot: listOf(dependabot),
          ...(prod === 'no list'
            ? {}
            : { environments: { prod: listOf(prod) } }),
        },
      });
      const x = of(c, 'X') as { rotatedAfterPeriod?: boolean } | undefined;
      const used = [repository, prod, ...(kind === 1 ? [dependabot] : [])];
      const copies = [...used, organization].filter(
        s => s !== 'no list' && s !== 'not in it'
      );
      const all =
        !used.includes('no list') &&
        copies.length > 0 &&
        copies.every(s => s === AFTER);
      const label = `${kind}: ${[repository, organization, prod, dependabot]}`;
      expect(x?.rotatedAfterPeriod === true, label).toBe(all);
      if (copies.includes(BEFORE))
        expect(x?.rotatedAfterPeriod, label).toBe(false);
      updated += Number(all);
    }
  expect(updated).toBeGreaterThan(20);
});

it('the command says how many updates are unknown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ceviora-possible-'));
  try {
    const file = (name: string, data: unknown) => {
      writeFileSync(join(dir, name), JSON.stringify(data));
      return join(dir, name);
    };
    const definition = JSON.parse(
      JSON.stringify(memory(), (_key, value) =>
        Array.isArray(value) && value.length === 0 ? undefined : value
      )
    );
    let out = '';
    const code = await main(
      [
        'card',
        '--collection',
        file('c.json', collection([run(1)], wfFile(workflow(step)))),
        '--incident',
        file('d.json', definition),
        '--inventory',
        file('i.json', { repository: [{ name: 'K' }] }),
        '--out',
        join(dir, 'card'),
      ],
      {},
      { stdout: (text: string) => (out += text), stderr: () => {} }
    );
    expect(code).toBe(3);
    expect(out).toContain('0 to check by hand, 1 secret update(s) unknown');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('says that the list of the organization was left out', () => {
  const text = (inventory: unknown) => renderText(make(inventory));
  expect(text({ repository: list('K') })).toContain('no "organization" list');
  expect(text({ repository: list('K'), organization: [] })).not.toContain(
    'no "organization" list'
  );
  expect(text(null)).not.toContain('no "organization" list');
});

it('the summary without names says how many are unknown, and where', () => {
  const c = make(
    { repository: [...list('K'), ...list('P')], organization: [] },
    {},
    'production'
  );
  expect(of(c, 'P')).toMatchObject({ unknownIn: ['environment production'] });
  expect(renderText(redactNames(c))).toContain(
    'updated_at unknown for 2 (environment production): --show-names'
  );
});

describe('the definitions of the package', () => {
  const dir = join(__dirname, '../../../cli/incidents');
  it.each(readdirSync(dir).filter(name => name.endsWith('.json')))(
    '%s: what it calls an assumption is shown as one',
    name => {
      const definition = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      const { variants, unverified = [] } = definition;
      const assumed = Object.keys(variants).filter(
        v =>
          variants[v] === true &&
          unverified.some(
            (u: string) =>
              u.startsWith(`variants.${v}`) && /precaution|assum/.test(u)
          )
      );
      const c = card([], {}, incident({ variants, unverified }));
      expect(c.incident.precautions.toSorted()).toEqual(assumed.toSorted());
    }
  );
  it('axios and xygeni are among them', () => {
    for (const id of ['axios-2026-03', 'xygeni-action-2026-03']) {
      const { variants, unverified } = JSON.parse(
        readFileSync(join(dir, `${id}.json`), 'utf8')
      );
      const c = card([], {}, incident({ variants, unverified }));
      expect(c.incident.precautions).toContain('readsRunnerMemory');
    }
  });
});
