/**
 * One feed as the RSS crawler takes it. Type only: the list of feeds is the registered, active RSS rows of
 * security_news_sources (loadRegisteredFeeds), and a fresh environment gets its first rows from the seed
 * (prisma/seed-news-feeds.ts) or from the admin screen.
 */
export interface RSSFeedConfig {
  url: string;
  name: string;
  /** The security_news_sources row this feed is stored under. Required to sync (no source is created here). */
  sourceId?: string;
  /** The last successful read, null before the first one since the registration: it dates an item that has no date. */
  lastSuccessAt?: Date | null;
}
