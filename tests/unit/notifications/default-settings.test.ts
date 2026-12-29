/** The defaults a new preference row gets over HTTP when the request leaves settings out. */
import { describe, expect, it } from 'vitest';
import { getDefaultSettings } from '@/app/lib/notifications/default-settings';

describe('getDefaultSettings', () => {
  it.each(['SLACK', 'WEBHOOK'])(
    '%s has defaults with no secret value set',
    channel => {
      const defaults = getDefaultSettings(channel);
      expect(Object.keys(defaults).length).toBeGreaterThan(0);
      for (const key of ['webhookUrl', 'url', 'phoneNumber', 'email'])
        if (key in defaults) expect(defaults[key]).toBeNull();
    }
  );

  it.each(['SMS', 'IN_APP'])('%s has no settings, so no defaults', channel => {
    expect(getDefaultSettings(channel)).toEqual({});
  });

  it('the webhook defaults carry no header', () => {
    expect(getDefaultSettings('WEBHOOK').headers).toEqual({});
  });

  it('an unknown channel gets no defaults', () => {
    expect(getDefaultSettings('UNKNOWN')).toEqual({});
  });
});
