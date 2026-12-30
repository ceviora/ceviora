// @vitest-environment node
/** Every kind of space, also several in a row, is one plain space when a headline is compared. */
import { expect, it } from 'vitest';
import {
  mentionsAlias,
  newsSaysIncident,
  titleMatchesVendorIncident,
} from '@/app/lib/vendors/match';

it.each([
  ['two spaces', '  '],
  ['no-break', '\u00a0'],
  ['narrow no-break', '\u202f'],
  ['ideographic', '\u3000'],
  ['figure and thin', '\u2007\u2009'],
  ['plain and no-break', ' \u00a0 '],
])('%s', (_name, space) => {
  const title = `Data${space}Theft at Example${space}Vault`;
  expect(newsSaysIncident(title)).toBe(true);
  expect(mentionsAlias(title, ['Example Vault'])).toBe(true);
  expect(
    mentionsAlias('Theft at Example Vault', [`Example${space}Vault`])
  ).toBe(true);
  expect(
    titleMatchesVendorIncident(
      `Example${space}Vault: Security${space}Incident`,
      ['Example Vault']
    )
  ).toBe(true);
  expect(mentionsAlias(`Example${space}Vaults`, ['Example Vault'])).toBe(false);
});
