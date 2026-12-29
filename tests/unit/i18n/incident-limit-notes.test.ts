/**
 * The notes that say an incident list was cut name the real limit of the unacknowledged list (OPEN_INCIDENT_LIMIT): the
 * inbox does not show more than that, and it has no way to read further.
 */
import { describe, expect, it } from 'vitest';
import { getMessages } from '@/app/lib/i18n/messages';
import { OPEN_INCIDENT_LIMIT } from '@/app/lib/vendors/service';

/** The limit as a whole number (not part of a longer one, such as 2000). */
const limit = new RegExp(`(?<!\\d)${OPEN_INCIDENT_LIMIT}(?!\\d)`);

describe('the cut notes name the limit of the unacknowledged incidents', () => {
  for (const locale of ['ja', 'en'] as const) {
    const m = getMessages(locale);
    it(`vendors (${locale}) says the inbox shows at most ${OPEN_INCIDENT_LIMIT}, not "back to the oldest"`, () => {
      expect(m.vendors.incidentsTruncated).toMatch(limit);
      expect(m.vendors.incidentsTruncated).not.toMatch(
        /back to the oldest|古いものまで表示します/
      );
    });
    it(`inbox (${locale}) says the unacknowledged list is cut at ${OPEN_INCIDENT_LIMIT} too`, () => {
      expect(m.inbox.truncatedIncidentsDone).toMatch(limit);
      expect(m.inbox.truncatedIncidentsDone).not.toMatch(
        /including the old ones|古いものまで表示します/
      );
    });
  }
});
