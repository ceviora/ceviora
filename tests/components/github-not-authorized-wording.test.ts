import { describe, expect, it } from 'vitest';
import { getMessages } from '@/app/lib/i18n/messages';

describe('the not-authorized wording', () => {
  it('names Members: Read-only and SSO, in both languages', () => {
    for (const lang of ['ja', 'en'] as const) {
      const text = getMessages(lang).github.result['not-authorized'];
      expect(text).toContain('Members: Read-only');
      expect(text).toContain('SSO');
    }
  });

  it('points to what the reader can do, and not to what only the App owner can do or what dead-ends', () => {
    for (const lang of ['ja', 'en'] as const) {
      const m = getMessages(lang).github;
      const text = m.result['not-authorized'];
      for (const banned of [
        'App の設定で権限を足し',
        'Add the permission in the App settings',
        '入れ直',
        'install again',
      ])
        expect(text).not.toContain(banned);
      expect(text).toContain(lang === 'ja' ? '承認' : 'approve');
      expect(text).toContain(m.connectInstalled);
    }
  });

  it('describes the Members permission on the access notice', () => {
    for (const lang of ['ja', 'en'] as const)
      expect(getMessages(lang).github.accessMembers).toContain(
        'Members: Read-only'
      );
  });
});
