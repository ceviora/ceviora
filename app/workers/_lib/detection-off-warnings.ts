/**
 * Says at the start of the worker which parts of the detection do not run, one line each. They are opt-in (the first
 * import downloads every npm record; an existing environment would send old findings at once), so a fresh environment
 * detects nothing until the operator turns them on. Only names of variables are logged, never a value.
 */
import { logger } from '@/app/lib/monitoring/logger';
import {
  FINDING_NOTIFY_ENABLED_ENV,
  FINDING_NOTIFY_SINCE_ENV,
  findingNotifyConfig,
} from '@/app/lib/supply-chain/finding-notify-config';
import { notifyQueueEnabled } from '@/app/lib/supply-chain/notify-queue';
import { vendorIncidentFlags } from '@/app/lib/vendors/flags';
import { osvSyncEnabled } from '../osv-sync-worker';
import { supplyChainRematchEnabled } from '../supply-chain-rematch-worker';

const NOTIFY_REASON = {
  disabled: `${FINDING_NOTIFY_ENABLED_ENV} is not true`,
  'since-missing': `${FINDING_NOTIFY_SINCE_ENV} is empty`,
  'since-invalid': `${FINDING_NOTIFY_SINCE_ENV} is not an ISO time with a zone`,
} as const;

export function detectionOffWarnings(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const notify = findingNotifyConfig(env);
  return [
    ...(osvSyncEnabled(env)
      ? []
      : ['OSV_SYNC_ENABLED is not true: no advisory is downloaded']),
    ...(supplyChainRematchEnabled(env)
      ? []
      : [
          'SUPPLY_CHAIN_REMATCH_ENABLED is not true: new advisories are not matched against projects that were checked earlier',
        ]),
    ...(notify.enabled === true
      ? notifyQueueEnabled(env)
        ? []
        : ['SUPPLY_CHAIN_NOTIFY_QUEUE is off: no notice of a finding is sent']
      : [`${NOTIFY_REASON[notify.reason]}: no notice of a finding is sent`]),
    ...(vendorIncidentFlags(env).job
      ? []
      : [
          'VENDOR_INCIDENT_JOB_ENABLED is not true: vendor breaches are not looked for',
        ]),
  ];
}

export function warnDetectionOff(env: NodeJS.ProcessEnv = process.env): void {
  for (const warning of detectionOffWarnings(env)) logger.warn(warning);
}
