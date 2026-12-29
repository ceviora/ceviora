// @vitest-environment node
/** The worker names what does not run, so that a fresh environment does not look like one where nothing happened. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectionOffWarnings } from '@/app/workers/_lib/detection-off-warnings';

const ON = {
  NODE_ENV: 'production',
  OSV_SYNC_ENABLED: 'true',
  SUPPLY_CHAIN_REMATCH_ENABLED: 'true',
  SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED: 'true',
  SUPPLY_CHAIN_FINDING_NOTIFY_SINCE: '2026-12-24T00:00:00Z',
  VENDOR_INCIDENT_JOB_ENABLED: 'true',
} as const;

describe('detectionOffWarnings', () => {
  it('names all four parts in a fresh environment', () => {
    const warnings = detectionOffWarnings({ NODE_ENV: 'production' });
    expect(warnings).toHaveLength(4);
    for (const name of [
      'OSV_SYNC_ENABLED',
      'SUPPLY_CHAIN_REMATCH_ENABLED',
      'SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED',
      'VENDOR_INCIDENT_JOB_ENABLED',
    ])
      expect(warnings.filter(w => w.startsWith(`${name} `))).toHaveLength(1);
  });

  it('says nothing when everything runs', () => {
    expect(detectionOffWarnings(ON)).toEqual([]);
  });

  it.each([
    ['', 'is empty'],
    ['tomorrow-secret', 'is not an ISO time with a zone'],
  ])(
    'says why no notice is sent for the start time %j, without its value',
    (value, why) => {
      const warnings = detectionOffWarnings({
        ...ON,
        SUPPLY_CHAIN_FINDING_NOTIFY_SINCE: value,
      });
      expect(warnings).toEqual([
        `SUPPLY_CHAIN_FINDING_NOTIFY_SINCE ${why}: no notice of a finding is sent`,
      ]);
    }
  );

  it('says that the queue stops the notices of findings too', () => {
    expect(
      detectionOffWarnings({ ...ON, SUPPLY_CHAIN_NOTIFY_QUEUE: 'off' })
    ).toEqual([
      'SUPPLY_CHAIN_NOTIFY_QUEUE is off: no notice of a finding is sent',
    ]);
  });

  it('is called when the worker starts', () => {
    const worker = readFileSync(join(process.cwd(), 'worker.ts'), 'utf8');
    expect(worker).toContain('    warnDetectionOff();');
  });
});
