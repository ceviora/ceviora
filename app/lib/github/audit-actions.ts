/**
 * The `audit_logs.action` names of the H2 milestones (ADR-0026 section 8), all under `github.*`. A pure module: the web
 * side and the worker both import it (the worker's own code must not be imported by the web side).
 */
export const GITHUB_AUDIT_ACTIONS = {
  installStart: 'github.install.start',
  installCallback: 'github.install.callback',
  installBind: 'github.install.bind',
  firstSyncSuccess: 'github.sync.first_success',
  inboxFirstView: 'github.inbox.first_view',
} as const;
