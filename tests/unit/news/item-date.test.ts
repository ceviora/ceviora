// @vitest-environment node
/** The dates of news items, with the real rss-parser: an update of it that renames what is wrapped fails here. */
import Parser from 'rss-parser';
import { describe, expect, it } from 'vitest';
import { readItemDate, tolerateAtomDates } from '@/app/lib/news/item-date';

describe('readItemDate', () => {
  it.each([
    ['Tue, 10 Mar 2020 09:00:00 GMT', '2020-03-10T09:00:00.000Z'],
    ['Tue, 10 Mar 2020 09:00:00 +0900', '2020-03-10T00:00:00.000Z'],
    ['Tue, 10 Mar 2020 09:00:00 EST', '2020-03-10T14:00:00.000Z'],
    ['Tue, 10 Mar 2020 09:00:00 JST', '2020-03-10T09:00:00.000Z'],
    [' Tue, 10 Mar 2020 09:00 CEST ', '2020-03-10T09:00:00.000Z'],
    ['2020-03-10T09:00:00+09:00', '2020-03-10T00:00:00.000Z'],
  ])('reads %s', (text, iso) => {
    expect(readItemDate(text)?.toISOString()).toBe(iso);
  });

  it.each([
    '',
    ' ',
    'yesterday',
    '99.99.2020 09:00 PM',
    undefined,
    null,
    {},
    5,
  ])('gives null for %j', value => {
    expect(readItemDate(value)).toBeNull();
  });
});

describe('a feed with one bad date', () => {
  const entry = (id: string, dates: string) =>
    `<entry><id>${id}</id><title>${id}</title><link href="https://x.example/${id}"/>${dates}</entry>`;
  const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>${entry('good', '<published>2020-03-10T09:00:00Z</published>')}${entry('bad', '<published>nonsense</published>')}${entry('updated', '<published>nonsense</published><updated>2020-03-11T09:00:00Z</updated>')}</feed>`;

  it('is read whole (Atom)', async () => {
    await expect(new Parser().parseString(atom)).rejects.toThrow(); // why it is wrapped
    const { items } = await tolerateAtomDates(new Parser()).parseString(atom);
    expect(items.map(i => [i.title, i.link, i.pubDate])).toEqual([
      ['good', 'https://x.example/good', '2020-03-10T09:00:00.000Z'],
      ['bad', 'https://x.example/bad', undefined],
      ['updated', 'https://x.example/updated', '2020-03-11T09:00:00.000Z'],
    ]);
  });

  it('has the date of RSS 1.0 where the crawler looks', async () => {
    const rdf = `<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>t</title></channel><item><title>a</title><link>https://x.example/a</link><dc:date>2020-03-10T09:00:00Z</dc:date></item></rdf:RDF>`;
    const { items } = await tolerateAtomDates(new Parser()).parseString(rdf);
    const item = items[0] as { pubDate?: string; date?: string };
    expect(item.pubDate).toBeUndefined();
    expect(readItemDate(item.date)?.toISOString()).toBe(
      '2020-03-10T09:00:00.000Z'
    );
  });
});
