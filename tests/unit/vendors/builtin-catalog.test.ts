// @vitest-environment node
/** The built-in vendor catalog: every entry is one the catalog's own writer accepts, and it matches as intended. */
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_VENDORS,
  builtinStepJa,
} from '@/app/lib/vendors/builtin-catalog';
import { CreateVendorSchema } from '@/app/lib/vendors/api-schemas';
import { titleMatchesVendorIncident } from '@/app/lib/vendors/match';
import { VENDOR_HINTS } from '@/cli/lib/vendor-hints.mjs';

describe('built-in vendor catalog', () => {
  it.each(BUILTIN_VENDORS.map(v => [v.slug, v] as const))(
    '%s passes the schema of the catalog API unchanged',
    (_, v) => {
      const input = {
        slug: v.slug,
        displayName: v.displayName,
        aliases: [...v.aliases],
        domains: [...v.domains],
        sources: [],
        revokePlaybook: v.steps.map(({ text, url }) =>
          url ? { text, url } : { text }
        ),
      };
      expect(CreateVendorSchema.parse(input)).toEqual(input);
      expect(v.steps.length).toBeGreaterThan(0);
      expect(v.steps.some(s => s.url)).toBe(true);
    }
  );

  it('has unique slugs and unique step texts (the Japanese is found by the text)', () => {
    const slugs = BUILTIN_VENDORS.map(v => v.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    const texts = BUILTIN_VENDORS.flatMap(v => v.steps.map(s => s.text));
    expect(new Set(texts).size).toBe(texts.length);
  });

  it('has Japanese for every step, and none for a text an operator wrote', () => {
    for (const s of BUILTIN_VENDORS.flatMap(v => v.steps)) {
      expect(s.ja).toMatch(/[぀-ヿ一-鿿]/);
      expect(s.text).not.toMatch(/[぀-ヿ一-鿿]/);
      expect(builtinStepJa(s.text)).toBe(s.ja);
    }
    expect(builtinStepJa('Rotate our own key')).toBeUndefined();
  });

  it('has an entry for every vendor the repository hints can suggest', () => {
    const slugs = new Set(BUILTIN_VENDORS.map(v => v.slug));
    expect(
      VENDOR_HINTS.map((h: { slug: string }) => h.slug).filter(
        (s: string) => !slugs.has(s)
      )
    ).toEqual([]);
  });

  it.each([
    'Rendered images of a data breach at a retailer',
    'Company hacked: a linear account of the breach',
    'The notion that hospitals were breached',
    'Neon sign maker breached',
    'Bug on the fly: airline hacked',
    'A postman was hacked by a phishing gang',
    'Discord among members after charity breach',
    'Railway operator hit by data breach',
    'Popular npm packages compromised in supply chain attack',
    'Dozens of PyPI packages compromised',
    'Sentry gun maker discloses data breach',
  ])('a headline with an ordinary word matches no vendor: %s', title => {
    expect(
      BUILTIN_VENDORS.filter(v =>
        titleMatchesVendorIncident(title, v.aliases)
      ).map(v => v.slug)
    ).toEqual([]);
  });
});
