/** Every key of each channel's settings schema is either public or secret: none is both, none is neither */
import { describe, expect, it } from 'vitest';
import {
  notificationPreferenceSchema,
  notificationPreferencesUpdateSchema,
} from '@/app/lib/notifications/preference-schema';
import {
  PUBLIC_KEYS,
  SECRET_KEYS,
} from '@/app/lib/notifications/preference-redact';

const settingsKeys = (schema: unknown): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  const options = (
    schema as { element: { options: { shape: Record<string, any> }[] } }
  ).element.options;
  for (const option of options) {
    const channel = option.shape['channel'].value as string;
    out.set(channel, Object.keys(option.shape['settings'].unwrap().shape));
  }
  return out;
};

describe('PUBLIC_KEYS and SECRET_KEYS cover the settings schemas exactly', () => {
  for (const [name, schema] of [
    ['socket schema', notificationPreferenceSchema],
    ['HTTP update schema', notificationPreferencesUpdateSchema],
  ] as const) {
    it(`${name}`, () => {
      // the HTTP schema is an array of the union, the socket one is the union itself
      const union =
        'options' in schema ? { element: schema } : (schema as never);
      const channels = settingsKeys(union);
      expect([...channels.keys()].sort()).toEqual([
        'EMAIL',
        'IN_APP',
        'SLACK',
        'SMS',
        'WEBHOOK',
      ]);
      for (const [channel, keys] of channels) {
        const pub = PUBLIC_KEYS[channel] ?? [];
        const secret = SECRET_KEYS[channel] ?? [];
        for (const key of keys) {
          const where = [pub.includes(key), secret.includes(key)].filter(
            Boolean
          );
          expect(where, `${channel}.${key}`).toHaveLength(1);
        }
        // and nothing is listed that the schema does not have
        for (const key of [...pub, ...secret])
          expect(keys, `${channel}.${key}`).toContain(key);
      }
    });
  }
});
