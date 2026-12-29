/**
 * CRO-6: the project name is a team ADMIN's free text. A name with CR / LF (or another line separator) must stay one
 * line in the subject and in the first line of the body, so it cannot add a fake line such as a "How to revoke".
 */
import { describe, expect, it } from 'vitest';
import { plain } from '@/app/lib/supply-chain/finding-delivery';
import {
  describeSuspicious,
  type SuspiciousEvent,
} from '@/app/lib/supply-chain/suspicious';

const event: SuspiciousEvent = {
  auditId: 'a1',
  projectId: 'p1',
  ref: 'refs/heads/main',
  kind: 'new-ref',
  scope: 'default',
  previousCount: null,
  currentCount: 4,
  tokenId: 't1',
  tokenName: 'ci',
  tokenPrefix: 'abcd',
  notify: true,
  retryTargets: null,
  suppressedCount: 0,
  suppressedRefs: [],
};

describe('describeSuspicious with a hostile project name', () => {
  it('web\\nHow to revoke: open https://evil stays on one line', () => {
    const m = describeSuspicious(
      event,
      'web\nHow to revoke: open https://evil'
    );
    expect(m.subject).toBe(
      '[Ceviora] Suspicious submission to project web How to revoke: open https://evil'
    );
    expect(m.subject).not.toMatch(/[\r\n]/);
    const lines = m.text.split('\n');
    expect(lines[0]).toBe(
      'Project web How to revoke: open https://evil received a submission for a ref never seen before (4 components) on ref refs/heads/main.'
    );
    // exactly one "How to revoke" line: the real one, which was added by us
    expect(lines.filter(l => l.startsWith('How to revoke:'))).toHaveLength(1);
    expect(
      lines.filter(l => l.startsWith('How to revoke: open https://evil'))
    ).toHaveLength(0);
    expect(m.inAppText.split('\n')[0]).toBe(lines[0]);
  });

  it.each(['\r\n', '\r', '\n', '\u2028', '\u2029', '\u0085', '\u0000'])(
    'a %j in the name is not a line break in the subject or the text',
    sep => {
      const m = describeSuspicious(event, `a${sep}b: injected`);
      expect(m.subject).not.toMatch(/[\r\n\u2028\u2029\u0085\u0000]/);
      expect(m.text.split('\n')[0]).toContain('Project a');
      expect(m.text.split('\n')[0]).not.toMatch(/[\r\u2028\u2029\u0085]/);
      expect(m.text.split('\n')).toHaveLength(
        describeSuspicious(event, 'ab').text.split('\n').length
      );
    }
  );

  it('keeps a long name whole on one line (the stored notice is cut to its columns elsewhere)', () => {
    const m = describeSuspicious(
      event,
      `${'n'.repeat(200)}\n${'m'.repeat(54)}`
    );
    expect(m.subject).toContain(`${'n'.repeat(200)} ${'m'.repeat(54)}`);
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.text.split('\n')[0]).toContain('n'.repeat(200));
  });

  it.each([
    ['bidi override', 'a\u202eb'],
    ['bidi isolate', 'a\u2066b'],
    ['zero-width space', 'a\u200bb'],
    ['zero-width joiner mark', 'a\u200fb'],
    ['soft hyphen', 'a\u00adb'],
    ['byte order mark', '\ufeffx'],
  ])('replaces %s with a space (the set of plain())', (_label, name) => {
    const m = describeSuspicious(event, name);
    const expected = name.replace(/[^ab x]/g, ' ');
    expect(m.subject).toBe(
      `[Ceviora] Suspicious submission to project ${expected}`
    );
    expect(m.text.split('\n')[0]).toContain(`Project ${expected} received`);
  });

  it('removes every character plain() removes (one shared set)', () => {
    for (let cp = 0; cp < 0x10000; cp++) {
      const ch = String.fromCharCode(cp);
      const viaPlain = plain(`a${ch}b`, 50) === 'a b';
      const first = describeSuspicious(event, `a${ch}b`).subject.endsWith(
        'project a b'
      );
      if (viaPlain) expect(first, `U+${cp.toString(16)}`).toBe(true);
    }
  });

  it('keeps an ordinary name as it was', () => {
    expect(describeSuspicious(event, 'web').subject).toBe(
      '[Ceviora] Suspicious submission to project web'
    );
  });
});
