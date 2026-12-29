// @vitest-environment node
/** The two notes of an incident message: a news report may be about a customer, and the steps are not the vendor's own. */
import { describe, expect, it } from 'vitest';
import { describeVendorIncident } from '@/app/lib/vendors/notify';

const message = (confidence: 'confirmed' | 'suspected', steps = 1) =>
  describeVendorIncident({
    vendorName: 'Acme',
    title: 'Airline confirms breach of its Acme instance',
    sourceUrl: 'https://news.example/a',
    confidence,
    incidentId: 'i1',
    teamId: 't1',
    domains: ['acme.example'],
    steps: Array.from({ length: steps }, () => ({ text: 'Rotate the key' })),
  });
const CUSTOMER = 'It may be about a customer of Acme, not Acme itself.';
const NOT_THEIRS = 'These steps are not from Acme and may be out of date.';

describe('describeVendorIncident', () => {
  it('says that a news report may be about a customer, in the e-mail and in the app', () => {
    const m = message('suspected');
    for (const text of [m.text, m.inAppBody, m.html])
      expect(text).toContain(CUSTOMER);
    expect(message('confirmed').text).not.toContain(CUSTOMER);
  });

  it('says whose steps they are, only when there are steps', () => {
    for (const c of ['confirmed', 'suspected'] as const) {
      expect(message(c).text).toContain(NOT_THEIRS);
      expect(message(c).inAppBody).toContain(NOT_THEIRS);
      expect(message(c, 0).text).not.toContain(NOT_THEIRS);
    }
  });
});
