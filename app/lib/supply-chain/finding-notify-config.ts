/**
 * ADR-0023 section 5: the switch and the cut-off of the finding notification (P1-B).
 *
 * - `SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED=true` turns it on; anything else (the default) sends nothing.
 * - `SUPPLY_CHAIN_FINDING_NOTIFY_SINCE` (an ISO time) is the boundary: a finding whose `openedAt` is earlier is never
 *   notified. Fail-closed: when it is unset or not a valid time the notification stays off even with the switch on.
 *   Starting at "the process start" instead would be wrong: every restart would move the boundary, and a finding opened
 *   while the worker was restarting would never be told. The operator picks the time when turning the switch on
 *   (normally "now"), so that findings that piled up before it are not sent all at once.
 */
export const FINDING_NOTIFY_ENABLED_ENV = 'SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED';
export const FINDING_NOTIFY_SINCE_ENV = 'SUPPLY_CHAIN_FINDING_NOTIFY_SINCE';

export type FindingNotifyConfig =
  | { enabled: false; reason: 'disabled' | 'since-missing' | 'since-invalid' }
  | { enabled: true; since: Date };

export function findingNotifyConfig(
  env: NodeJS.ProcessEnv = process.env
): FindingNotifyConfig {
  if ((env[FINDING_NOTIFY_ENABLED_ENV] ?? '').trim().toLowerCase() !== 'true')
    return { enabled: false, reason: 'disabled' };
  const raw = (env[FINDING_NOTIFY_SINCE_ENV] ?? '').trim();
  if (raw === '') return { enabled: false, reason: 'since-missing' };
  const since = new Date(raw);
  // An ISO time WITH its zone (Z or +hh:mm): without one `new Date` reads it in the server's local zone, and `new Date('2026')`
  // or `new Date('1')` would be accepted as a (wrong) time
  const iso =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
  if (!iso.test(raw) || Number.isNaN(since.getTime()))
    return { enabled: false, reason: 'since-invalid' };
  return { enabled: true, since };
}
