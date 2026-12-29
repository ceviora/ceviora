import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LOCALES } from '@/app/lib/i18n/locale';
import { getMessages } from '@/app/lib/i18n/messages';

/**
 * WCAG 2.4.2 (Page Titled): every screen has its own title, in the language the person chose. The title comes from
 * app/lib/i18n/page-metadata.ts (PAGE_TITLES), and a page (or a layout in the same folder, for a page that is a client
 * component) hands it to Next.js with generateMetadata.
 */

const repoRoot = resolve(__dirname, '../../..');
const appDir = join(repoRoot, 'app');

const locale = { value: 'ja' as 'ja' | 'en' };
vi.mock('@/app/lib/i18n/server', async () => {
  const { getMessages: get } = await import('@/app/lib/i18n/messages');
  return {
    getServerMessages: async () => ({
      locale: locale.value,
      m: get(locale.value),
    }),
  };
});

function pages(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return pages(path);
    return entry.name === 'page.tsx' ? [path] : [];
  });
}

const routeOf = (file: string): string =>
  '/' + relative(appDir, file).split(sep).slice(0, -1).join('/');

// app/page.tsx only redirects: it never renders
const ROUTES = pages(appDir)
  .filter(file => file !== join(appDir, 'page.tsx'))
  .map(file => ({ file, route: routeOf(file) }));

describe('every page has a title', () => {
  it('finds the pages (guards the scan itself)', () => {
    expect(ROUTES.length).toBeGreaterThanOrEqual(17);
  });

  it.each(ROUTES)(
    '$route takes its title from PAGE_TITLES',
    ({ file, route }) => {
      const siblings = [file, join(file, '..', 'layout.tsx')]
        .filter(existsSync)
        .map(f => readFileSync(f, 'utf8'));
      const calls = [`pageMetadata('${route}')`, `layoutMetadata('${route}')`];
      expect(
        siblings.some(
          source =>
            source.includes('generateMetadata') &&
            calls.some(call => source.includes(call))
        ),
        `${route}: page.tsx or its layout.tsx needs generateMetadata calling ${calls.join(' or ')}`
      ).toBe(true);
    }
  );

  it('has no entry for a page that does not exist', async () => {
    const { PAGE_TITLES } = await import('@/app/lib/i18n/page-metadata');
    expect(Object.keys(PAGE_TITLES).sort()).toEqual(
      ROUTES.map(r => r.route).sort()
    );
  });
});

describe.each(LOCALES)('titles (%s)', lang => {
  it('are filled in and do not repeat from one route to another', async () => {
    const { PAGE_TITLES } = await import('@/app/lib/i18n/page-metadata');
    const m = getMessages(lang);
    const titles = Object.entries(PAGE_TITLES).map(
      ([route, pick]) => [route, pick(m)] as const
    );
    for (const [route, title] of titles)
      expect(title.trim(), route).not.toBe('');
    const seen = new Map<string, string[]>();
    for (const [route, title] of titles)
      seen.set(title, [...(seen.get(title) ?? []), route]);
    const repeated = [...seen].filter(([, routes]) => routes.length > 1);
    expect(repeated).toEqual([]);
  });
});

describe('pageMetadata', () => {
  it.each(LOCALES)('returns the title of the route in %s', async lang => {
    locale.value = lang;
    const { pageMetadata } = await import('@/app/lib/i18n/page-metadata');
    expect(await pageMetadata('/dashboard/inbox')).toEqual({
      title: getMessages(lang).inbox.title,
    });
  });
});

describe('layoutMetadata', () => {
  it.each(LOCALES)(
    'hands the template on, so the pages below keep it (%s)',
    async lang => {
      locale.value = lang;
      const { layoutMetadata } = await import('@/app/lib/i18n/page-metadata');
      const m = getMessages(lang);
      expect(await layoutMetadata('/dashboard/admin')).toEqual({
        title: {
          default: m.admin.title,
          template: `%s — ${m.common.appName}`,
        },
      });
    }
  );
});

describe('the root layout', () => {
  it('has a title template that ends with the product name, and a default for a page without a title', async () => {
    const source = readFileSync(join(appDir, 'layout.tsx'), 'utf8');
    expect(source).toMatch(/template:\s*`%s — \$\{common\.appName\}`/);
    expect(source).toMatch(
      /default:\s*`\$\{common\.appName\} — \$\{common\.appTagline\}`/
    );
  });
});

describe('/teams/accept-invitation keeps what protects its link', () => {
  it('sends no referrer and asks not to be indexed, next to its title', async () => {
    const source = readFileSync(
      join(appDir, 'teams/accept-invitation/page.tsx'),
      'utf8'
    );
    expect(source).toContain("referrer: 'no-referrer'");
    expect(source).toMatch(
      /robots:\s*\{\s*index:\s*false,\s*follow:\s*false\s*\}/
    );
    const mod = await import('@/app/teams/accept-invitation/page');
    locale.value = 'en';
    const metadata = await (
      mod as unknown as { generateMetadata: () => Promise<unknown> }
    ).generateMetadata();
    expect(metadata).toEqual({
      title: getMessages('en').invitation.heading,
      referrer: 'no-referrer',
      robots: { index: false, follow: false },
    });
  });
});
