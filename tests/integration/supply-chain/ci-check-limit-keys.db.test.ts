// @vitest-environment node
/**
 * ADR-0032 PR-4a against a real PostgreSQL: a check whose match reached its limits says so in the response (`limit` and
 * `notEvaluated`, ADR-0023 section 7), and a normal check sends neither key. The set-up is check-db-fixture.ts (TDA-3).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CheckResponseSchema } from '@/app/lib/supply-chain/contract';
import {
  type CheckDb,
  clearCheckDb,
  closeCheckDb,
  newCheckProject,
  openCheckDb,
} from './check-db-fixture';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
// Far from the other files' NOW: a re-match reads every advisory synced since its run
const NOW = new Date('2097-05-01T12:00:00Z');

describe.skipIf(!url)('the limit keys of a CI check against PostgreSQL', () => {
  let fx: CheckDb;
  let stamp: number;
  let counter = 0;
  const advisoryIds: string[] = [];

  const unique = (label: string) => `${label}-${stamp}-${++counter}`;

  const submit = async (
    components: Array<{ name: string; version: string }>
  ) => {
    const p = await newCheckProject(fx.db, fx.teamId, unique('lk'));
    return fx.service.runCheck(
      fx.db,
      { projectId: p.projectId, tokenId: p.tokenId, now: NOW },
      {
        ref: 'main',
        lockfileKind: 'uv-lock',
        failOnVulnerable: false,
        components: components.map(c => ({
          ecosystem: 'pypi',
          ...c,
          direct: true,
          dev: false,
        })),
      } as never
    );
  };

  const listed = async (name: string, isMalicious: boolean) => {
    const id = unique(isMalicious ? 'MAL-lk' : 'PYSEC-lk');
    advisoryIds.push(id);
    await fx.db.osvAdvisory.create({
      data: {
        id,
        modified: NOW,
        syncedAt: NOW,
        isMalicious,
        aliases: [],
        raw: {},
        versions: { create: [{ ecosystem: 'pypi', name, version: '1.0' }] },
      },
    });
  };

  const builds = (name: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ name, version: `1.0+l${i}` }));

  beforeAll(async () => {
    stamp = Date.now();
    fx = await openCheckDb(url!, 'lk', stamp);
  });
  afterEach(async () => {
    await clearCheckDb(fx, advisoryIds);
  });
  afterAll(async () => {
    await closeCheckDb(fx);
  });

  it('says the vulnerable group was left out when the work passes the evaluations limit (CRO-1)', async () => {
    const weak = unique('heavy');
    // 13 vulnerable advisories list the same version: 13 evaluations per variant, 260,000 for 20,000 variants
    for (let i = 0; i < 13; i++) await listed(weak, false);
    const response = await submit(builds(weak, 20_000));
    expect(response).toMatchObject({
      limit: 'evaluations',
      notEvaluated: 'vulnerable',
    });
    expect(response.findings).toHaveLength(0);
    expect(
      CheckResponseSchema.safeParse(JSON.parse(JSON.stringify(response)))
        .success
    ).toBe(true);
  });

  it('sends neither key for a check within the limits', async () => {
    const name = unique('ok');
    await listed(name, false);
    const response = await submit(builds(name, 3));
    expect(response.findings).toHaveLength(3);
    const json = JSON.parse(JSON.stringify(response));
    expect(Object.hasOwn(json, 'limit')).toBe(false);
    expect(Object.hasOwn(json, 'notEvaluated')).toBe(false);
    expect(CheckResponseSchema.safeParse(json).success).toBe(true);
  });

  it('says the vulnerable group was left out when the findings pass the limit with few malicious ones', async () => {
    const bad = unique('bad');
    const weak = unique('weak');
    await listed(bad, true);
    await listed(weak, false);
    const response = await submit([...builds(bad, 1), ...builds(weak, 5_000)]);
    expect(response).toMatchObject({
      status: 'compromised',
      fail: true,
      limit: 'findings',
      notEvaluated: 'vulnerable',
    });
    expect(response.findings).toHaveLength(1);
    expect(
      CheckResponseSchema.safeParse(JSON.parse(JSON.stringify(response)))
        .success
    ).toBe(true);
  });

  it('says all when the malicious findings alone pass the limit: the vulnerable group and the malicious findings past the first 5,000 are left out', async () => {
    const bad = unique('many');
    await listed(bad, true);
    const response = await submit(builds(bad, 5_001));
    expect(response).toMatchObject({
      status: 'compromised',
      limit: 'findings',
      notEvaluated: 'all',
    });
    expect(response.findings).toHaveLength(5_000);
  });
});
