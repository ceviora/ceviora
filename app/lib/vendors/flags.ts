/**
 * ADR-0024 pillar 2: the two switches of the vendor incident job, decided in one place. Each is on only when the value
 * is exactly `true`.
 * - VENDOR_INCIDENT_JOB_ENABLED: the job runs (news matching, notice creation, delivery). Off by default.
 * - VENDOR_INCIDENT_FETCH_ENABLED: the job may also read the vendors' feeds from the network. Off by default (DNS rebinding is
 *   pinned by safeOutboundFetch; the switch waits for each vendor's terms, ADR-0024). It has no effect while the job is off.
 */
export interface VendorIncidentFlags {
  job: boolean;
  fetch: boolean;
}

export function vendorIncidentFlags(
  env: NodeJS.ProcessEnv = process.env
): VendorIncidentFlags {
  const job = env['VENDOR_INCIDENT_JOB_ENABLED'] === 'true';
  return { job, fetch: job && env['VENDOR_INCIDENT_FETCH_ENABLED'] === 'true' };
}
