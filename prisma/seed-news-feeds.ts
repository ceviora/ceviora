/**
 * The news feeds the seed can register (opt-in: SEED_NEWS_FEEDS=true, see seed-news-register.ts). Plain data with no
 * imports, so a test can load it (prisma/seed.ts runs main() when it is imported). The URLs must pass
 * checkNewsFeedUrl; a test keeps FEED_BYTE_LIMIT_OVERRIDES (rss-crawler.ts) keyed by URLs listed here.
 */
export interface SeedNewsFeed {
  url: string;
  name: string;
}

export const SEED_NEWS_FEEDS: readonly SeedNewsFeed[] = [
  {
    url: 'https://www.cisa.gov/cybersecurity-advisories/all.xml',
    name: 'CISA Cybersecurity Advisories',
  },
  {
    url: 'https://www.schneier.com/feed/atom/',
    name: 'Schneier on Security',
  },
  {
    url: 'https://krebsonsecurity.com/feed/',
    name: 'Krebs on Security',
  },
  {
    url: 'https://feeds.feedburner.com/TheHackersNews',
    name: 'The Hacker News',
  },
];
