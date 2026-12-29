/** Small pieces both /api/admin/news-feeds routes share: who may write, and the 409 answers. */
import { hasRequiredRole } from '@/app/api/_lib/auth/roles';
import { json } from '@/app/lib/supply-chain/management-http';

/** Registering, changing and unregistering a feed: a global SUPER_ADMIN (reading is ADMIN and above). */
export const canWriteNewsFeeds = (role: string | null | undefined): boolean =>
  hasRequiredRole(role, ['SUPER_ADMIN']);

const CONFLICTS = {
  NAME_TAKEN: 'Name already in use',
  URL_TAKEN: 'URL already registered',
  LIMIT_REACHED: 'Too many feeds',
  CONTACT_URL_REQUIRED: 'Operator contact URL is not configured',
} as const;

/** 409 with a closed code and its fixed sentence. */
export const conflict = (code: keyof typeof CONFLICTS) =>
  json({ error: CONFLICTS[code], code }, 409);
