/**
 * A refresh token of the older shape (sub / email / role, no `sid` / `jti`), as signRefreshToken produced before
 * ADR-0027. The server no longer issues these; tests that need "a token that is a refresh token and nothing else"
 * (it must not pass as an access or websocket token, and the refresh route must refuse it) sign one here.
 * The key is read at call time, so a test that stubs JWT_SECRET after import still gets a matching token.
 */
import { signJwt } from '@/app/api/_lib/auth/jwt-keys';
import {
  ACCESS_TOKEN_ISSUER,
  REFRESH_TOKEN_AUDIENCE,
} from '@/app/api/_lib/auth/token-claims';

export function signLegacyRefreshToken(payload: {
  sub: string;
  email: string;
  role?: string;
}): string {
  return signJwt(
    { ...payload, type: 'refresh' },
    {
      expiresIn: '30d',
      issuer: ACCESS_TOKEN_ISSUER,
      audience: REFRESH_TOKEN_AUDIENCE,
      hmacSecret:
        process.env['JWT_REFRESH_SECRET'] || process.env['JWT_SECRET'],
    }
  );
}
