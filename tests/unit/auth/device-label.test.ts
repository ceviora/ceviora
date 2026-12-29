import { describe, expect, it } from 'vitest';
import {
  DEVICE_BROWSERS,
  DEVICE_LABEL_MAX,
  DEVICE_SYSTEMS,
  describeAgent,
  describeUserAgent,
  isDeviceLabel,
} from '@/app/lib/auth/device-label';

const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

describe('describeUserAgent', () => {
  it('makes a label from the vocabulary', () => {
    expect(describeUserAgent(CHROME_MAC)).toBe('Chrome · macOS');
    expect(describeUserAgent('curl/8.5.0')).toBe('curl');
    expect(describeUserAgent('Something (Linux)')).toBe('Linux');
  });

  it('is null for nothing and for an unknown agent', () => {
    expect(describeUserAgent(null)).toBeNull();
    expect(describeUserAgent(undefined)).toBeNull();
    expect(describeUserAgent('')).toBeNull();
    expect(describeUserAgent('SomethingElse/1.0')).toBeNull();
  });

  it('reads only the first 512 characters (a 8 KB header)', () => {
    const big = 'x'.repeat(600) + ' Chrome/130 Windows';
    expect(describeUserAgent(big)).toBeNull();
    expect(describeUserAgent(CHROME_MAC + ' '.repeat(8192))).toBe(
      'Chrome · macOS'
    );
    expect(describeUserAgent('A'.repeat(8192))).toBeNull();
  });

  it.each([
    '<script>alert(1)</script> Chrome/1 Windows',
    'Chrome/1\u0000\r\n‮ Windows; DROP TABLE sessions;--',
    "' OR 1=1 -- Firefox/1 Linux",
  ])('puts nothing of an attack string into the label: %j', attack => {
    const label = describeUserAgent(attack);
    expect(label === null || isDeviceLabel(label)).toBe(true);
    expect(label ?? '').not.toMatch(/[<>'"\u0000-\u001f;]/);
  });

  it('never makes a label longer than the limit', () => {
    for (const b of DEVICE_BROWSERS)
      for (const s of DEVICE_SYSTEMS)
        expect(`${b} · ${s}`.length).toBeLessThanOrEqual(DEVICE_LABEL_MAX);
  });
});

describe('describeUserAgent: real agents of the less common prefixes', () => {
  it.each([
    [
      'Opera (OPR/)',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0',
      'Opera · Windows',
    ],
    [
      'Edge Android (EdgA/)',
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 EdgA/130.0.0.0',
      'Edge · Android',
    ],
    [
      'Edge iOS (EdgiOS/)',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/130.0.0.0 Mobile/15E148 Safari/605.1.15',
      'Edge · iOS',
    ],
    [
      'Chrome iOS (CriOS/)',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.90 Mobile/15E148 Safari/604.1',
      'Chrome · iOS',
    ],
  ])('%s', (_name, ua, label) => {
    expect(describeUserAgent(ua)).toBe(label);
  });
});

describe('isDeviceLabel', () => {
  it('accepts exactly the vocabulary', () => {
    expect(isDeviceLabel('Chrome · macOS')).toBe(true);
    expect(isDeviceLabel('Safari')).toBe(true);
    expect(isDeviceLabel('Linux')).toBe(true);
  });

  it.each([
    'Chrome · macOS<script>',
    'chrome · macos',
    'Chrome · macOS · Linux',
    'Chrome  ·  macOS',
    'Chrome · Plan9',
    ' Chrome',
    '',
    null,
    42,
  ])('rejects a look-alike: %j', v => {
    expect(isDeviceLabel(v)).toBe(false);
  });
});

describe('describeAgent (the screen)', () => {
  it('shows a stored label as it is', () => {
    expect(describeAgent('Edge · Windows')).toBe('Edge · Windows');
    expect(describeAgent(null)).toBeNull();
  });

  it('does not show a label-like string that is not in the vocabulary', () => {
    expect(describeAgent('Chrome · <b>macOS</b>')).toBeNull();
  });
});
