/**
 * The cookie that ties an install's return to the browser that started it (ADR-0026 §2). In production it is a
 * `__Host-` cookie (Secure, Path=/, no Domain, so no sibling subdomain can set or shadow it); outside production
 * (plain http) the prefix is not allowed by browsers, so the plain name and a narrow path are used. One definition
 * of the attributes for the start (set) and the callback (clear).
 */
import {
  hostPrefixedName,
  isProduction,
} from '@/app/api/_lib/auth/session-cookie';

export const STATE_COOKIE_MAX_AGE_SECONDS = 10 * 60;

export function stateCookieName(env: NodeJS.ProcessEnv = process.env): string {
  return hostPrefixedName('ceviora_gh_install_state', env);
}

export function stateCookieOptions(
  maxAge: number,
  env: NodeJS.ProcessEnv = process.env
): {
  httpOnly: true;
  secure: boolean;
  sameSite: 'lax';
  path: string;
  maxAge: number;
} {
  const production = isProduction(env);
  return {
    httpOnly: true,
    secure: production,
    sameSite: 'lax',
    path: production ? '/' : '/api/github/install',
    maxAge,
  };
}
