/** escapeHtml and its reverse */
import { describe, expect, it } from 'vitest';
import { escapeHtml, unescapeHtml } from '@/app/lib/text/html-escape';

describe('escapeHtml / unescapeHtml', () => {
  it('escapes the 5 characters that end or open markup', () => {
    expect(escapeHtml(`<a href="x">O'Brien & co</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;O&#39;Brien &amp; co&lt;/a&gt;'
    );
  });

  it.each([`O'Brien`, 'R&D', '<b>"x"</b>', '&lt; already', '&amp;amp;'])(
    'unescape(escape(%s)) gives the text back',
    text => {
      expect(unescapeHtml(escapeHtml(text))).toBe(text);
    }
  );

  it('decodes once, never twice', () => {
    expect(unescapeHtml('&amp;lt;')).toBe('&lt;');
  });
});
