import { isContactUrlConfigured } from '../app/lib/news/user-agent';
import { SEED_NEWS_FEEDS } from './seed-news-feeds';

/** The part of the Prisma client the registration uses (a test passes a fake). */
export interface SeedNewsDb {
  securityNewsSource: {
    findFirst(args: {
      where: { OR: [{ url: string }, { name: string }] };
      select: { id: true };
    }): Promise<{ id: string } | null>;
    create(args: {
      data: {
        name: string;
        type: 'RSS';
        url: string;
        isActive: true;
        registeredAt: Date;
      };
      select: { id: true };
    }): Promise<unknown>;
  };
}

/**
 * Register the listed news feeds, only when SEED_NEWS_FEEDS is exactly `true` (the default registers none: a fresh
 * environment starts with no feed, and the admin screen is where an operator registers them). Setting it means the
 * operator has checked each listed feed's terms of use and robots.txt (the same as `termsAcknowledged` on the screen).
 * Like POST /api/admin/news-feeds, it needs CEVIORA_CONTACT_URL (a valid https URL): without it nothing is registered
 * and a warning says why. A feed is skipped when a row with the same URL (in any state: stopped, unregistered, under
 * another name) or the same name already exists, so an operator's rename or unregistration is never undone. Returns the
 * number of rows created.
 */
export async function seedNewsFeeds(
  db: SeedNewsDb,
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = message => console.warn(message)
): Promise<number> {
  if (env['SEED_NEWS_FEEDS'] !== 'true') return 0;
  // `?? ''`: an injected env without the key must not fall back to process.env
  if (!isContactUrlConfigured(env['CEVIORA_CONTACT_URL'] ?? '')) {
    warn(
      '  ! SEED_NEWS_FEEDS=true but CEVIORA_CONTACT_URL is not a valid https URL; no news feed is registered'
    );
    return 0;
  }
  let created = 0;
  for (const feed of SEED_NEWS_FEEDS) {
    const existing = await db.securityNewsSource.findFirst({
      where: { OR: [{ url: feed.url }, { name: feed.name }] },
      select: { id: true },
    });
    if (existing) continue;
    await db.securityNewsSource.create({
      data: {
        name: feed.name,
        type: 'RSS',
        url: feed.url,
        isActive: true,
        registeredAt: new Date(),
      },
      select: { id: true },
    });
    created++;
  }
  return created;
}
