// @vitest-environment node
/** Headlines of breaches that were missed until 2026-12-27, with invented vendors, and the ones that must stay out. */
import { describe, expect, it } from 'vitest';
import {
  mentionsAlias,
  newsSaysIncident,
  titleMatchesVendorIncident,
} from '@/app/lib/vendors/match';
import { NEWS_LOOKBACK_MS } from '@/app/lib/vendors/incidents';
import { NOTICE_MAX_AGE_MS } from '@/app/lib/vendors/notify';

const DAY = 24 * 60 * 60 * 1000;
const vendor = ['Examplevault'];
/** What ingestVendorNews asks of a title. */
const inNews = (title: string) =>
  newsSaysIncident(title) && mentionsAlias(title, vendor);

describe('a headline about a breach at a vendor', () => {
  it.each([
    'Examplevault Hack Started With a Phone Call',
    'Phone Call Led to Data Theft at Examplevault',
    'Examplevault Confirms Data Exposure',
    'Examplevault Faces Extortion Over Customer Files',
    'Examplevault Asks Users to Pause Upgrades After CI Attack',
    'Examplevault Offline After a Cyberattack',
    'Examplevault Hit by Cyberattack',
  ])('is one: %s', title => {
    expect(inNews(title)).toBe(true);
  });

  it.each([
    'Attacker Used Thousands of Hijacked Examplevault Accounts',
    'Examplevault Links Group to New Data Leak Site',
    'Supply Chain Attack Dumps Secrets Into Public Examplevault Logs',
    'Examplevault Model Leads a Cyberattack Benchmark',
    'Examplevault Hackathon Winners Announced',
    'How to Prevent Data Theft in Examplevault',
    'Examplevault Disrupts AI-Powered Data Extortion Operation',
    'Examplevault Model Used to Hack Government Agencies',
    'Examplevault Raises Price for Nonprofit Hack Club',
    'Examplevault Hosts Its Yearly Hack Week',
    'Examplevault Opens the Doors for Hack Day',
    'Examplevault Blocks Data Theft Campaign',
    'Examplevault Stops Extortion Group',
    'Examplevault Thwarts Data Theft',
    'Examplevault Foils Extortion Attempt',
    'Examplevault Patches Data Exposure Flaw',
    'Examplevault Fixes Data Exposure in Preview Builds',
  ])('is not one: %s', title => {
    expect(inNews(title)).toBe(false);
  });

  it('is looked for in the news of 90 days, and announced for 14', () => {
    expect(NEWS_LOOKBACK_MS).toBe(90 * DAY);
    expect(NOTICE_MAX_AGE_MS).toBe(14 * DAY);
  });

  it.each(
    ['After', 'Hit by'].flatMap(when =>
      ['', 'a ', 'the '].flatMap(article =>
        [
          'Cyberattack',
          'Cyber Attack',
          'Cyber-Attack',
          'Cyber\u2011Attack',
          'CI Attack',
        ].map(attack => `Examplevault Offline ${when} ${article}${attack}`)
      )
    )
  )('is one however the attack is spelled: %s', title => {
    expect(inNews(title)).toBe(true);
  });

  it.each([
    'Examplevault Services Disrupted After Cyberattack',
    'Examplevault Outage Stops Hospitals After a Cyberattack',
    'Examplevault Hack: Attackers Blocked Admins From Accounts',
    'Deliveries Stopped by Examplevault Hack',
  ])(
    'is one when the words of a defence tell what the victim suffered: %s',
    title => {
      expect(inNews(title)).toBe(true);
    }
  );

  it('is one with a full breach term, also when the vendor fixed something', () => {
    expect(inNews('Examplevault Fixes Bug After Data Breach')).toBe(true);
  });

  it.each([
    'Examplevault Hack Started With a Phone Call',
    'New Research on Data Theft and Extortion',
    'What Examplevault Learned After a Cyberattack',
  ])(
    'the short words count in the news only, not in the feed of the vendor: %s',
    title => {
      expect(titleMatchesVendorIncident(title, vendor)).toBe(false);
    }
  );
});
