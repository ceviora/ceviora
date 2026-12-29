// @vitest-environment node
/**
 * The demo data (scripts/demo/seed-demo.ts): when it may run, and what it is made of. The guard is tried on every refusal
 * without a database; the plan is checked to be invented, stable, and the same in both languages.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEMO_ADMIN_EMAIL,
  DEMO_DATABASE,
  DEMO_SEED_ENV,
  DEMO_SEED_VALUE,
  DEMO_TEAM_SLUG,
  DEMO_TEAMMATE_EMAIL,
  demoDatabaseTarget,
  demoSeedRefusal,
} from '../../../scripts/demo/seed-demo-guard';
import { buildDemoPlan, demoId } from '../../../scripts/demo/demo-data';

const ROOT = join(__dirname, '..', '..', '..');
const GOOD_URL = `postgresql://ceviora_app:abc123@postgres:5432/${DEMO_DATABASE}?schema=public`;
const goodEnv = { [DEMO_SEED_ENV]: DEMO_SEED_VALUE, DATABASE_URL: GOOD_URL };

describe('demo seed guard', () => {
  it('allows the demo database with the mark, empty or holding only the demo', () => {
    const base = { env: goodEnv, currentDatabase: DEMO_DATABASE };
    expect(demoSeedRefusal(base)).toBeNull();
    expect(
      demoSeedRefusal({ ...base, teamSlugs: [], userEmails: [] })
    ).toBeNull();
    expect(
      demoSeedRefusal({
        ...base,
        teamSlugs: [DEMO_TEAM_SLUG],
        userEmails: [DEMO_ADMIN_EMAIL, DEMO_TEAMMATE_EMAIL],
      })
    ).toBeNull();
  });

  it('refuses without the explicit mark, or with a wrong one', () => {
    for (const mark of [undefined, '', '1', 'true', 'load-the-demo-data ']) {
      const env = { ...goodEnv, [DEMO_SEED_ENV]: mark };
      expect(demoSeedRefusal({ env, currentDatabase: DEMO_DATABASE })).toMatch(
        /only by .\/ceviora demo/
      );
    }
  });

  it('refuses any database that is not the demo one, however it is written', () => {
    const urls = [
      'postgresql://u:p@postgres:5432/ceviora?schema=public',
      'postgresql://u:p@postgres:5432/ceviora_dev',
      'postgresql://u:p@localhost:35433/ceviora_demo',
      'postgresql://u:p@db.example.com:5432/ceviora_demo',
      'postgresql://u:p@postgres:5432/ceviora_demo_copy',
      'postgresql://u:p@postgres:5432/ceviora_demo?host=other.example.com',
      'postgresql://u:p@postgres:5432/ceviora_demo?dbname=ceviora',
      'postgresql://u:p@postgres:5432/',
      'mysql://u:p@postgres:3306/ceviora_demo',
      'not a url',
      '',
    ];
    for (const url of urls)
      expect(
        demoSeedRefusal({
          env: { ...goodEnv, DATABASE_URL: url },
          currentDatabase: DEMO_DATABASE,
        }),
        url
      ).not.toBeNull();
    expect(
      demoSeedRefusal({
        env: { [DEMO_SEED_ENV]: DEMO_SEED_VALUE },
        currentDatabase: DEMO_DATABASE,
      })
    ).not.toBeNull();
  });

  it('refuses when the connected database is another one than the URL names', () => {
    expect(
      demoSeedRefusal({ env: goodEnv, currentDatabase: 'ceviora' })
    ).toMatch(/connected database/);
  });

  it('refuses before writing when the database holds a team or a user that is not the demo', () => {
    const base = { env: goodEnv, currentDatabase: DEMO_DATABASE };
    expect(
      demoSeedRefusal({ ...base, teamSlugs: ['acme'], userEmails: [] })
    ).toMatch(/team/);
    expect(
      demoSeedRefusal({
        ...base,
        teamSlugs: [DEMO_TEAM_SLUG, 'acme'],
        userEmails: [],
      })
    ).toMatch(/team/);
    expect(
      demoSeedRefusal({
        ...base,
        teamSlugs: [],
        userEmails: ['owner@example.com'],
      })
    ).toMatch(/user/);
  });

  it('reads the host and the database name of a URL and nothing the URL cannot say plainly', () => {
    expect(demoDatabaseTarget(GOOD_URL)).toEqual({
      host: 'postgres',
      database: DEMO_DATABASE,
    });
    expect(demoDatabaseTarget('postgresql://u:p@postgres:5432/a/b')).toBeNull();
    expect(demoDatabaseTarget(undefined)).toBeNull();
  });

  it('keeps the existing seed guard and the seed untouched in kind: the demo seed calls it too', () => {
    const source = readFileSync(
      join(ROOT, 'scripts', 'demo', 'seed-demo.ts'),
      'utf8'
    );
    expect(source).toContain(
      "assertNotProduction('scripts/demo/seed-demo.ts')"
    );
    expect(source).toContain('demoSeedRefusal');
  });
});

describe('demo plan', () => {
  const now = new Date('2026-12-27T12:00:00Z');
  const en = buildDemoPlan('en', now);
  const ja = buildDemoPlan('ja', now);

  it('is the same call, the same plan', () => {
    expect(buildDemoPlan('en', now)).toEqual(en);
  });

  it('writes the same rows in both languages (only the words differ), so a language change replaces them', () => {
    const ids = (p: typeof en) => ({
      team: p.team.id,
      projects: p.projects.map(x => [
        x.id,
        x.set.id,
        ...x.findings.map(f => f.id),
      ]),
      vendors: p.vendors.map(v => v.id),
      incidents: p.incidents.map(i => i.id),
      advisories: p.advisories.map(a => a.id),
      workflow: p.github.workflowFindings.map(w => w.id),
    });
    expect(ids(ja)).toEqual(ids(en));
    expect(ja.team.name).not.toBe(en.team.name);
    expect(ja.team.description).not.toBe(en.team.description);
    expect(ja.advisories[0]!.summary).not.toBe(en.advisories[0]!.summary);
  });

  it('is clearly sample data: invented names, example links, the team says so', () => {
    expect(en.team.name).toMatch(/sample data/i);
    expect(ja.team.name).toContain('サンプル');
    const names = en.projects.flatMap(p => p.set.components.map(c => c.name));
    for (const name of names)
      expect(name).toMatch(/^(@demo-fixture\/|demo-fixture-)/);
    for (const a of en.advisories) {
      expect(a.id).toMatch(/^(MAL-DEMO|DEMO-VULN)-\d{4}$/);
      expect(a.name).toMatch(/^(@demo-fixture\/|demo-fixture-)/);
      expect(a.summary).toMatch(/^Sample:/);
    }
    for (const i of en.incidents)
      expect(i.sourceUrl).toMatch(/^https:\/\/example\.invalid\//);
    for (const n of en.news.items)
      expect(n.url).toMatch(/^https:\/\/example\.invalid\//);
    for (const v of en.vendors) {
      for (const d of v.domains) expect(d).toMatch(/\.example\.com$/);
    }
    expect(en.github.accountLogin).toBe('example-demo-org');
    expect(
      en.users.map(u => u.email).every(e => e.endsWith('@example.com'))
    ).toBe(true);
  });

  it('shows what a team needs to see: open, handled and recurring findings, a clean project, a suspected incident', () => {
    const findings = en.projects.flatMap(p => p.findings);
    expect(
      findings.some(
        f =>
          f.isMalicious &&
          f.resolvedAt === null &&
          f.acknowledgedAt === null &&
          f.earlier === null
      )
    ).toBe(true);
    expect(
      findings.some(
        f => f.isMalicious && f.resolvedAt !== null && f.acknowledgedAt !== null
      )
    ).toBe(true);
    expect(
      findings.some(f => f.earlier !== null && f.resolvedAt === null)
    ).toBe(true);
    expect(
      findings.some(
        f => !f.isMalicious && f.severity === 4 && f.resolvedAt === null
      )
    ).toBe(true);
    expect(en.projects.some(p => p.findings.length === 0)).toBe(true);
    expect(en.incidents.some(i => i.confidence === 'suspected')).toBe(true);
    expect(en.incidents.some(i => i.acknowledgedAt !== null)).toBe(true);
    expect(
      en.github.workflowFindings.some(
        w => w.severity === 'critical' && !w.baseline
      )
    ).toBe(true);
    // direct and indirect dependencies, with where an indirect one comes from
    const components = en.projects.flatMap(p => p.set.components);
    expect(components.some(c => c.direct)).toBe(true);
    expect(
      components.some(
        c => !c.direct && c.origins.length > 0 && c.originState === 1
      )
    ).toBe(true);
  });

  it('puts every finding on a package that its project has (an open one) and on an advisory that exists', () => {
    const advisoryIds = new Set(en.advisories.map(a => a.id));
    for (const p of en.projects)
      for (const f of p.findings) {
        expect(advisoryIds.has(f.advisoryId)).toBe(true);
        if (f.resolvedAt === null)
          expect(
            p.set.components.some(
              c => c.name === f.name && c.version === f.version
            )
          ).toBe(true);
      }
  });

  it('is relative to the time of the load', () => {
    const later = buildDemoPlan('en', new Date(now.getTime() + 3 * 86_400_000));
    expect(
      later.projects[0]!.headLastSeenAt.getTime() -
        en.projects[0]!.headLastSeenAt.getTime()
    ).toBe(3 * 86_400_000);
    expect(en.syncRun.finishedAt.getTime()).toBeLessThan(now.getTime());
  });

  it('derives ids from names (a name, an id)', () => {
    expect(demoId('x')).toBe(demoId('x'));
    expect(demoId('x')).not.toBe(demoId('y'));
    expect(demoId('x')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/
    );
  });
});

// the rule of unused-columns-removed-j2.test.ts for prisma/, for the one place outside it that writes a team and a user
it('writes no column that was dropped from the team or the user', () => {
  const source = readFileSync(
    join(ROOT, 'scripts', 'demo', 'seed-demo.ts'),
    'utf8'
  );
  const writes = [
    ...source.matchAll(
      /\.(?:team|user)\.(?:upsert|update|create)(?:Many)?(?:AndReturn)?\([\s\S]*?\n +\}\);/g
    ),
  ].map(m => m[0]);
  expect(writes.length).toBeGreaterThanOrEqual(2);
  for (const w of writes)
    expect(w).not.toMatch(/\b(?:settings|language|timezone|avatarUrl)\s*:/);
});
