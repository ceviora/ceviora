/**
 * Settings that the notification settings screen still sends but that no code reads. The screen offers only what takes
 * effect (ADR-0031), so every entry here is a debt with a date. `key` is `<CHANNEL>.<settings key>`.
 *
 * The reader check (tests/unit/notifications/settings-have-readers.test.ts) reads this list: an entry must still be
 * sent by the screen and still have no reader, and every other key the screen sends must have a reader. Removing the
 * field from the screen means removing its entry here, and nothing else.
 */
export const SETTINGS_WITHOUT_READER: Readonly<Record<string, string>> = {};
