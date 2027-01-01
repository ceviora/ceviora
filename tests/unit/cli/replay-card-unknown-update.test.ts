// @vitest-environment node
/** A secret counts as rotated only when the update of every copy that the affected job could have used is known. */
import { describe, expect, it } from 'vitest';
import { renderText } from '../../../cli/lib/replay-card.mjs';
import {
  card,
  incident,
  run,
  usesStep,
  wfFile,
  workflow,
} from './replay-fixtures';

const AFTER = '2025-04-01T00:00:00Z';
const BEFORE = '2025-01-01T00:00:00Z';
const step = `${usesStep('tj-actions/changed-files@v45')}        with:\n          t: \${{ secrets.K }}\n`;
const files = (environment?: string) =>
  wfFile(
    environment
      ? workflow(step).replace(
          '    runs-on',
          `    environment: ${environment}\n    runs-on`
        )
      : workflow(step)
  );
const k = (updated_at?: unknown) => [{ name: 'K', updated_at }];
type Item = {
  type: string;
  name: string;
  updatedAt: string | null;
  rotatedAfterPeriod: boolean | null;
  unknownIn?: string[];
};
const make = (inventory: unknown, environment?: string, memory = false) =>
  card(
    [run(1)],
    files(environment),
    memory
      ? incident({
          variants: {
            readsRunnerMemory: true,
            wiper: false,
            selfPropagating: false,
          },
        })
      : incident(),
    { inventory }
  );
const check = (inventory: unknown, environment?: string) => {
  const c = make(inventory, environment);
  const { updatedAt, rotatedAfterPeriod, unknownIn } = (
    c.verification as Item[]
  ).find(v => v.name === 'K')!;
  const text = /- secret K .*/.exec(renderText(c))![0];
  return { updatedAt, rotated: rotatedAfterPeriod, unknownIn, text };
};

describe('a copy of the same name without an update time', () => {
  it.each([undefined, null, '', 'unknown', 1_700_000_000])(
    'is not rotated when updated_at is %j, and the place is named',
    value => {
      const result = check(
        { repository: k(AFTER), environments: { production: k(value) } },
        'production'
      );
      expect(result).toMatchObject({
        updatedAt: null,
        rotated: null,
        unknownIn: ['environment production'],
      });
      expect(result.text).toContain(
        'updated_at unknown (environment production)'
      );
    }
  );
  it.each(['repository', 'organization'])('also in the %s', place => {
    const inventory = {
      repository: [],
      environments: { production: k(AFTER) },
      [place]: k(),
    };
    expect(check(inventory, 'production')).toMatchObject({
      rotated: null,
      unknownIn: [place],
    });
  });
  it('a copy that is known to be too old still decides', () => {
    expect(
      check(
        { repository: k(BEFORE), environments: { production: k() } },
        'production'
      )
    ).toMatchObject({ rotated: false, unknownIn: undefined });
  });
});

describe('a list that the inventory does not have', () => {
  it.each([
    ['no environments at all', { repository: k(AFTER) }],
    ['another one only', { repository: k(AFTER), environments: { dev: [] } }],
  ])('the environment of the affected job: %s', (_name, inventory) => {
    expect(check(inventory, 'production')).toMatchObject({
      rotated: null,
      unknownIn: ['environment production'],
    });
  });
  it('the repository', () => {
    expect(
      check({ environments: { production: k(AFTER) } }, 'production')
    ).toMatchObject({ rotated: null, unknownIn: ['repository'] });
  });
  it('any environment, when the workflow computes the name', () => {
    const name = '${{ inputs.target }}';
    for (const environments of [undefined, {}, { dev: [] }, { dev: k(AFTER) }])
      expect(check({ repository: k(AFTER), environments }, name)).toMatchObject(
        {
          rotated: null,
          unknownIn: ['an environment whose name the workflow computes'],
        }
      );
    expect(
      check({ repository: k(AFTER), environments: { dev: k(BEFORE) } }, name)
    ).toMatchObject({ rotated: false });
  });
  it.each(['2024', 'true', 'dynamic'])('an environment called %s', name => {
    expect(
      check({ repository: k(AFTER), environments: { dev: [] } }, name)
    ).toMatchObject({ rotated: null, unknownIn: [`environment ${name}`] });
    expect(
      check({ repository: k(AFTER), environments: { [name]: [] } }, name)
    ).toMatchObject({ rotated: true });
  });
  it('is named when the upper bound rests on it', () => {
    const c = make({ repository: k(AFTER) }, 'production', true);
    expect(c.scope.possibleNote).toContain('environment production');
    expect(renderText(c)).toContain(c.scope.possibleNote);
  });
});

describe('rotated', () => {
  it('every copy was updated, and the names of environments ignore the case', () => {
    expect(
      check(
        { repository: k(AFTER), environments: { Production: k(AFTER) } },
        'production'
      )
    ).toMatchObject({ rotated: true, unknownIn: undefined });
  });
  it('the list of the environment is there and does not have the name', () => {
    expect(
      check(
        { repository: k(AFTER), environments: { production: [] } },
        'production'
      )
    ).toMatchObject({ rotated: true });
  });
  it('the job uses no environment', () => {
    expect(check({ repository: k(AFTER) })).toMatchObject({ rotated: true });
  });
});
