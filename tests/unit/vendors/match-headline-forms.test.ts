// @vitest-environment node
/** Forms of a headline that must not change the decision: what the victim suffered in the past or as a plain verb, hyphens, spaces. */
import { expect, it } from 'vitest';
import {
  mentionsAlias,
  newsSaysIncident,
  titleMatchesVendorIncident,
} from '@/app/lib/vendors/match';

const NBSP = '\u00a0';
const HYPHEN = '\u2011'; // non-breaking

it.each([
  ...['Disrupted', 'Blocked', 'Stopped', 'Thwarted', 'Foiled'].map(
    verb => `Examplevault Hack ${verb} Deliveries`
  ),
  'Bugs Patched and Fixed Since the Examplevault Hack',
  'Examplevault Hack Could Disrupt, Block or Stop Deliveries',
  `Examplevault Single${HYPHEN}Sign${HYPHEN}On Offline After Cyber${HYPHEN}Attack`,
  `Data${NBSP}Theft at Examplevault`,
  `Examplevault Offline After the${NBSP}Cyberattack`,
])('is an incident: %s', title => {
  expect(newsSaysIncident(title)).toBe(true);
  expect(mentionsAlias(title, ['Examplevault'])).toBe(true);
});

it('any space is a space in a vendor name and in its own feed', () => {
  expect(
    titleMatchesVendorIncident(`Example${NBSP}Vault: Security${NBSP}Incident`, [
      'Example Vault',
    ])
  ).toBe(true);
});
