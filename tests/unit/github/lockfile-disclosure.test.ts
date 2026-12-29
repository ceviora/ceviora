// What the GitHub App reads is what its connection screen says it reads (ADR-0026 section 10, ADR-0033 section 3): a
// lockfile that is added to the readable table is named in the disclosure, in the guide and in the setup text.
import { describe, expect, it } from 'vitest';
import { READABLE_LOCKFILES } from '@/app/lib/github/known-lockfiles';
import { getMessages } from '@/app/lib/i18n/messages';

describe.each(['ja', 'en'] as const)(
  'the texts of the connection (%s)',
  locale => {
    const m = getMessages(locale);
    it.each(READABLE_LOCKFILES.map(f => f.name))('name %s', name => {
      expect(m.github.accessContents).toContain(name);
      expect(m.projects.setupIntro).toContain(name);
      expect(JSON.stringify(m.github.guide)).toContain(name);
    });
  }
);
