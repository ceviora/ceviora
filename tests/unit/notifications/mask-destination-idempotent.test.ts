/** maskDestination applied to its own result gives the same result, for every kind of input */
import { describe, expect, it } from 'vitest';
import { maskDestination } from '@/app/lib/notifications/preference-redact';

describe('maskDestination: applying it twice', () => {
  it.each([
    ['a Slack URL', 'https://hooks.slack.com/services/T000/B000/XXXX'],
    ['a webhook URL', 'https://hooks.example.com/notify/abcdef123456'],
    ['text that is not a URL', 'not a url at all'],
    ['an empty string', ''],
    ['a short string', 'ab'],
    ['null', null],
    ['an array', ['https://hooks.slack.com/services/T000/B000/XXXX']],
    ['a mailto address', 'mailto:a@b.test'],
    ['a short opaque value', 'x:y'],
    ['a host and port without a scheme', 'localhost:8080/hook/abcdef'],
    ['a value ending in a newline', 'ab\n'],
  ])('%s', (_name, value) => {
    const once = maskDestination(value as unknown as string);
    expect(maskDestination(once)).toBe(once);
    expect(maskDestination(maskDestination(once))).toBe(once);
  });

  it('a long value that starts with the ellipsis is still hidden', () => {
    expect(maskDestination('…abcdef123456')).toBe('…3456');
  });

  it('a value with an opaque origin shows nothing of its address', () => {
    expect(maskDestination('mailto:a@b.test')).toBe('…test');
    expect(maskDestination('localhost:8080/hook/abcdef')).toBe('…cdef');
  });
});
