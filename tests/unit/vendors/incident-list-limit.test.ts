/**
 * The team's incident list is cut at INCIDENT_LIMIT, and says so: the server reads one more than the limit, returns
 * the limit and `truncated` only when that extra row existed. The database is a fake that honours `take`.
 */
import { describe, expect, it } from 'vitest';
import { INCIDENT_LIMIT, listTeamIncidents } from '@/app/lib/vendors/service';

const row = (n: number) => ({
  id: `i-${n}`,
  title: `incident ${n}`,
  sourceUrl: 'https://acme.example/a',
  publishedAt: new Date(Date.UTC(2026, 10, 1) - n * 1000),
  confidence: 'confirmed',
  vendor: {
    id: 'v1',
    slug: 'acme',
    displayName: 'Acme',
    aliases: [],
    domains: [],
    revokePlaybook: [],
  },
  notices: [],
});

function fakeDb(total: number, member = true) {
  const takes: number[] = [];
  const db = {
    teamMember: {
      findFirst: async () => (member ? { role: 'MEMBER' } : null),
    },
    vendorIncident: {
      findMany: async (args: { take: number }) => {
        takes.push(args.take);
        return Array.from({ length: Math.min(total, args.take) }, (_, i) =>
          row(i)
        );
      },
    },
  };
  return { db: db as never, takes };
}

describe('listTeamIncidents', () => {
  it('is not truncated below the limit', async () => {
    const { db } = fakeDb(INCIDENT_LIMIT - 1);
    const page = await listTeamIncidents(db, 'u', 't');
    expect(page?.incidents).toHaveLength(INCIDENT_LIMIT - 1);
    expect(page?.truncated).toBe(false);
  });

  it('is not truncated at exactly the limit', async () => {
    const { db, takes } = fakeDb(INCIDENT_LIMIT);
    const page = await listTeamIncidents(db, 'u', 't');
    expect(page?.incidents).toHaveLength(INCIDENT_LIMIT);
    expect(page?.truncated).toBe(false);
    expect(takes).toEqual([INCIDENT_LIMIT + 1]);
  });

  it('is truncated one over the limit, and returns only the limit', async () => {
    const { db } = fakeDb(INCIDENT_LIMIT + 1);
    const page = await listTeamIncidents(db, 'u', 't');
    expect(page?.incidents).toHaveLength(INCIDENT_LIMIT);
    expect(page?.truncated).toBe(true);
  });

  it('is null for a user who is not an active member', async () => {
    const { db } = fakeDb(3, false);
    expect(await listTeamIncidents(db, 'u', 't')).toBeNull();
  });
});
