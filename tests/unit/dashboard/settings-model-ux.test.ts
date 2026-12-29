/**
 * The pure parts of the settings screen: the short name of a device from its User-Agent, how the sessions are
 * grouped, the relative time, and the state of a notification destination.
 */
import { describe, expect, it } from 'vitest';
import {
  channelState,
  describeAgent,
  groupSessions,
  relativeTime,
  SESSIONS_SHOWN,
  type PreferenceItem,
  type SessionItem,
} from '@/app/dashboard/settings/model';

const UA = {
  chromeMac:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  safariMac:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  edgeWin:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
  firefoxLinux:
    'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0',
  safariIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  chromeAndroid:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  firefoxIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/130.0 Mobile/15E148 Safari/605.1.15',
  chromeos:
    'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
};

describe('describeAgent', () => {
  it.each([
    [UA.chromeMac, 'Chrome · macOS'],
    [UA.safariMac, 'Safari · macOS'],
    [UA.edgeWin, 'Edge · Windows'],
    [UA.firefoxLinux, 'Firefox · Linux'],
    [UA.safariIphone, 'Safari · iOS'],
    [UA.chromeAndroid, 'Chrome · Android'],
    [UA.firefoxIphone, 'Firefox · iOS'],
    [UA.chromeos, 'Chrome · ChromeOS'],
    ['curl/8.5.0', 'curl'],
  ])('names %s as "%s"', (agent, name) => {
    expect(describeAgent(agent)).toBe(name);
  });

  it('is null for nothing or for an agent it does not know', () => {
    expect(describeAgent(null)).toBeNull();
    expect(describeAgent('')).toBeNull();
    expect(describeAgent('SomethingElse/1.0')).toBeNull();
  });
});

const session = (
  id: string,
  lastActivity: string,
  isCurrent = false
): SessionItem => ({
  id,
  isCurrent,
  lastActivity,
  createdAt: null,
  expiresAt: null,
  ipAddress: null,
  userAgent: null,
});

describe('groupSessions', () => {
  const many = Array.from({ length: 12 }, (_, i) =>
    session(
      `s${i}`,
      new Date(Date.UTC(2026, 11, 1) - i * 3_600_000).toISOString(),
      i === 9
    )
  );

  it('puts this device first and the others newest first, even when this device is old', () => {
    const { current, others, hidden } = groupSessions(many, false);
    expect(current.map(s => s.id)).toEqual(['s9']);
    expect(others.map(s => s.id)).toEqual(['s0', 's1', 's2', 's3', 's4']);
    expect(hidden).toBe(12 - 1 - SESSIONS_SHOWN);
  });

  it('counts this device in the limit when it is among the newest', () => {
    const list = many.map(s => ({ ...s, isCurrent: s.id === 's1' }));
    const { current, others, hidden } = groupSessions(list, false);
    expect(current.map(s => s.id)).toEqual(['s1']);
    expect(others).toHaveLength(SESSIONS_SHOWN - 1);
    expect(hidden).toBe(11 - (SESSIONS_SHOWN - 1));
  });

  it('lists every other device when expanded, and none is hidden', () => {
    const { others, hidden } = groupSessions(many, true);
    expect(others).toHaveLength(11);
    expect(hidden).toBe(0);
  });

  it('has no current group when the API marks none', () => {
    const { current, others } = groupSessions(
      many.map(s => ({ ...s, isCurrent: false })),
      true
    );
    expect(current).toEqual([]);
    expect(others).toHaveLength(12);
  });
});

describe('relativeTime', () => {
  const now = Date.UTC(2026, 11, 5, 12, 0, 0);
  it('says days, hours and minutes in the language of the screen', () => {
    expect(relativeTime('2026-12-02T12:00:00.000Z', 'en', now)).toBe(
      '3 days ago'
    );
    expect(relativeTime('2026-12-05T09:00:00.000Z', 'en', now)).toBe(
      '3 hours ago'
    );
    expect(relativeTime('2026-12-05T11:50:00.000Z', 'en', now)).toBe(
      '10 minutes ago'
    );
    expect(relativeTime('2026-12-02T12:00:00.000Z', 'ja', now)).toBe('3 日前');
  });
  it('says "now" within a minute, and is null for a missing or invalid time', () => {
    expect(relativeTime('2026-12-05T11:59:40.000Z', 'en', now)).toBe(
      'this minute'
    );
    expect(relativeTime(null, 'en', now)).toBeNull();
    expect(relativeTime('not a date', 'en', now)).toBeNull();
  });
});

describe('channelState', () => {
  const pref = (
    channel: string,
    isEnabled: boolean,
    settings: Record<string, unknown> = {}
  ): PreferenceItem => ({ channel, isEnabled, settings, severityFilter: [] });

  it('e-mail is on or off', () => {
    expect(channelState('EMAIL', pref('EMAIL', true))).toBe('on');
    expect(channelState('EMAIL', pref('EMAIL', false))).toBe('off');
  });
  it('Slack and webhook without a saved URL are not set, whatever the switch says', () => {
    expect(channelState('SLACK', pref('SLACK', true))).toBe('unset');
    expect(channelState('WEBHOOK', pref('WEBHOOK', false))).toBe('unset');
  });
  it('with a saved URL they follow the switch', () => {
    const set = { webhookUrlSet: true, webhookUrlLast4: 'XXXX' };
    expect(channelState('SLACK', pref('SLACK', true, set), true)).toBe('on');
    expect(channelState('SLACK', pref('SLACK', false, set))).toBe('off');
    expect(
      channelState(
        'WEBHOOK',
        pref('WEBHOOK', true, { urlSet: true, urlLast4: '3456' }),
        true
      )
    ).toBe('on');
  });
});
