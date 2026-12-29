/**
 * The bounds of the vendor catalog and of a manual incident. No imports (not even `node:` modules): the admin screens
 * (client components) and the server-side schemas read the same numbers.
 */
export const MAX_DOMAINS = 20;
export const DOMAIN_MAX = 253;
export const MAX_SOURCES = 5;
export const MAX_PLAYBOOK_STEPS = 20;
export const PLAYBOOK_TEXT_MAX = 500;
export const URL_MAX = 2048;
export const MAX_ALIASES = 20;
export const ALIAS_MIN = 2;
export const ALIAS_MAX = 120;
export const DISPLAY_NAME_MAX = 120;
export const SLUG_MAX = 64;
export const INCIDENT_TITLE_MAX = 300;

/** How many vendors one request adds at most (the body stays under the size limit of a management request). */
export const ADD_VENDORS_MAX = 100;
