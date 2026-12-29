/** The attribution of the advisory data: the same words as before, with its URLs as links to exactly those addresses. */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { SourceLinks } from '@/app/components/SourceLinks';
import inbox from '@/app/lib/i18n/messages/inbox';

afterEach(cleanup);

const URLS = [
  'https://osv.dev',
  'https://creativecommons.org/licenses/by/4.0/',
  'https://www.apache.org/licenses/LICENSE-2.0',
  'https://google.github.io/osv.dev/data/',
];

describe('SourceLinks', () => {
  it.each(['ja', 'en'] as const)(
    'keeps the %s text as it is and links every URL in it',
    locale => {
      const text = inbox[locale].advisoryAttribution;
      const { container } = render(<SourceLinks text={text} />);
      expect(container.textContent).toBe(text);
      const links = screen.getAllByRole('link');
      expect(links.map(l => l.textContent)).toEqual(URLS);
      for (const l of links)
        expect(new URL(l.getAttribute('href')!).href).toBe(
          new URL(l.textContent!).href
        );
    }
  );

  it('leaves everything that is not an https URL as text', () => {
    const text =
      'See http://a.test, javascript:alert(1) and <b>https</b>:// here.';
    const { container } = render(<SourceLinks text={text} />);
    expect(container.textContent).toBe(text);
    expect(container.querySelector('a, b')).toBeNull();
  });
});
