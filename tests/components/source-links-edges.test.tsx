/** Where a URL ends in a sentence, which URLs stay text, and that the overview and the bell use the links. */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { SourceLinks } from '@/app/components/SourceLinks';

afterEach(cleanup);

const hrefs = (text: string) => {
  const { container } = render(<SourceLinks text={text} />);
  expect(container.textContent).toBe(text);
  return [...container.querySelectorAll('a')].map(a => a.textContent);
};

describe('SourceLinks at the edges', () => {
  it.each([
    ['See https://a.test/x.', 'https://a.test/x'],
    ['Is it https://a.test/x?', 'https://a.test/x'],
    ['「https://a.test/x」を参照', 'https://a.test/x'],
    ['"https://a.test/x" z', 'https://a.test/x'],
    ['https://a.test/x！', 'https://a.test/x'],
    ['https://a.test/v1.2/x: here', 'https://a.test/v1.2/x'],
  ])('%s', (text, url) => {
    expect(hrefs(text)).toEqual([url]);
  });

  it('leaves a URL with a user name as text', () => {
    expect(hrefs('See https://a@b.test/x here')).toEqual([]);
  });

  it.each([
    ['app/dashboard/OverviewTable.tsx', 't.advisoryDataAttribution'],
    [
      'app/components/notifications/NotificationBell.tsx',
      't.advisoryAttribution',
    ],
  ])('%s shows its attribution with links', (file, message) => {
    expect(readFileSync(file, 'utf8')).toContain(
      `<SourceLinks text={${message}} />`
    );
  });
});
