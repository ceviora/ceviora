/**
 * ADR-0031: every setting the screen saves has a reader in the code that sends. The keys are taken from what the
 * screen really sends (`toInput` with every field of the form filled in), and each must be read by a sender, so a
 * field added to the form without a reader fails here. The exceptions live in the source
 * (app/lib/notifications/settings-without-reader.ts) and are conditional: while the screen sends the key nothing may
 * read it (a reader means the entry has to go), and once the screen stops sending it the entry has to go too, so the
 * list cannot go stale. Removing a field from the screen is then a change to that list only, not to this test.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CHANNELS,
  toDraft,
  toInput,
  type Channel,
  type Draft,
  type PreferenceItem,
} from '@/app/dashboard/settings/model';
import { SETTINGS_WITHOUT_READER as NO_READER } from '@/app/lib/notifications/settings-without-reader';

const read = (path: string) =>
  readFileSync(resolve(__dirname, '../../..', path), 'utf8');

/** The destination of a send: `getTestRecipient` reads the saved URL (stage 2's sender reads it the same way) */
const DESTINATION = read('app/api/_lib/notifications/test-recipient.ts');
const PREFERENCES = read('app/lib/notifications/delivery-preferences.ts');
/** The senders of an incident e-mail */
const MAIL_SENDERS = [
  read('app/lib/vendors/notify.ts'),
  read('app/lib/supply-chain/finding-delivery.ts'),
];

const empty = (channel: Channel): PreferenceItem => ({
  channel,
  isEnabled: false,
  settings: {},
  severityFilter: [],
});

/** The form of a channel with every text field filled in */
function filled(channel: Channel): Draft {
  const draft = toDraft(channel, empty(channel));
  for (const key of Object.keys(draft))
    if (typeof draft[key] === 'string') draft[key] = 'https://example.com/x';
  return draft;
}

function sentKeys(channel: Channel): string[] {
  const input = toInput(channel, filled(channel), empty(channel));
  return [
    'isEnabled', // the switch is always sent
    ...Object.keys(input.settings ?? {}).map(k => `settings.${k}`),
  ];
}

/** A key of `settings` is read where the destination is chosen */
const settingRead = (name: string): boolean =>
  new RegExp(`settings\\[['"]${name}['"]\\]|settings\\.${name}\\b`).test(
    DESTINATION
  );

/** The e-mail switch: the senders call `mailableUserIds`, which reads the rows that are off (`emailOptedOut`) */
const emailSwitchRead = (): boolean =>
  MAIL_SENDERS.every(source => /\bmailableUserIds\(/.test(source)) &&
  /export async function mailableUserIds[\s\S]*\bemailOptedOut\(/.test(
    PREFERENCES
  ) &&
  /channel: 'EMAIL',\s*isEnabled: false/.test(PREFERENCES);

const hasReader = (channel: Channel, key: string): boolean => {
  if (key === 'isEnabled')
    // the switch of Slack and webhook is read when a test is sent (the service refuses a channel that is off)
    return channel === 'EMAIL'
      ? emailSwitchRead()
      : /setting\??\.isEnabled/.test(
          read('app/api/_lib/notifications/service.ts')
        );
  return settingRead(key.replace('settings.', ''));
};

describe('every saved setting has a reader', () => {
  it('the form sends keys at all (the check is not empty)', () => {
    expect(sentKeys('SLACK')).toEqual(
      expect.arrayContaining(['isEnabled', 'settings.webhookUrl'])
    );
    expect(sentKeys('WEBHOOK')).toEqual(
      expect.arrayContaining(['isEnabled', 'settings.url'])
    );
    // e-mail sends the switch only: no address, no digest
    expect(sentKeys('EMAIL')).toEqual(['isEnabled']);
  });

  it('the readers are the ones this test looks at (a moved reader fails here, not silently)', () => {
    expect(emailSwitchRead()).toBe(true);
    expect(settingRead('webhookUrl')).toBe(true);
    expect(settingRead('url')).toBe(true);
    expect(settingRead('nothingReadsThisKey')).toBe(false);
  });

  for (const channel of CHANNELS) {
    it(`${channel}: every key the screen sends is read, or listed with a reason`, () => {
      for (const key of sentKeys(channel)) {
        const id = `${channel}.${key.replace('settings.', '')}`;
        if (NO_READER[id] !== undefined) continue;
        expect(hasReader(channel, key), `${id} has no reader`).toBe(true);
      }
    });
  }

  it('an exception holds only while the screen sends the key and nothing reads it', () => {
    for (const id of Object.keys(NO_READER)) {
      const [channel, name] = id.split('.') as [Channel, string];
      // the screen stopped sending it: delete the entry
      expect(
        sentKeys(channel),
        `${id}: not sent any more, remove the entry`
      ).toContain(`settings.${name}`);
      // a reader appeared: delete the entry
      expect(
        hasReader(channel, `settings.${name}`),
        `${id}: has a reader now`
      ).toBe(false);
      expect(NO_READER[id]).toMatch(/\d{4}-\d{2}-\d{2}/); // every entry carries its date
    }
  });

  it('the list holds nothing but the known exception (adding one needs a change to this test)', () => {
    expect(Object.keys(NO_READER)).toEqual([]);
  });
});
