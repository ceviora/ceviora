/** validatedAppBaseUrl is the check invitationBaseUrl already used, now shared (ADR-0031) */
import { afterEach, describe, expect, it } from 'vitest';
import { invitationBaseUrl, validatedAppBaseUrl } from '@/lib/config/app-url';

const saved = {
  a: process.env['NEXT_PUBLIC_APP_URL'],
  b: process.env['APP_URL'],
};
afterEach(() => {
  for (const [k, v] of [
    ['NEXT_PUBLIC_APP_URL', saved.a],
    ['APP_URL', saved.b],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
const use = (value: string | undefined) => {
  delete process.env['APP_URL'];
  if (value === undefined) delete process.env['NEXT_PUBLIC_APP_URL'];
  else process.env['NEXT_PUBLIC_APP_URL'] = value;
};

describe('validatedAppBaseUrl', () => {
  it('accepts an https origin, rebuilt without a trailing slash', () => {
    use('https://app.example.com/');
    expect(validatedAppBaseUrl()).toBe('https://app.example.com');
    use('https://app.example.com/ceviora/');
    expect(validatedAppBaseUrl()).toBe('https://app.example.com/ceviora');
  });

  it.each([
    undefined,
    '',
    'app.example.com',
    'localhost:33000',
    'javascript:alert(1)',
    'https://user:pw@app.example.com',
    'https://app.example.com/?a=1',
    'https://app.example.com/#x',
    'https://app.example.com/a b',
    'https://app.example.com\\evil',
    'https://app.example.com/\u0000',
    'ftp://app.example.com',
  ])('rejects %j', value => {
    use(value);
    expect(validatedAppBaseUrl()).toBeNull();
  });

  it('invitationBaseUrl gives the same answer', () => {
    for (const value of [
      'https://app.example.com/',
      'javascript:alert(1)',
      undefined,
    ]) {
      use(value);
      expect(invitationBaseUrl()).toBe(validatedAppBaseUrl());
    }
  });
});
