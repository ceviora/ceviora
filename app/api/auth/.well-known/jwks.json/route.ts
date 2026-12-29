import { NextResponse } from 'next/server';
import { publicJwks } from '@/app/api/_lib/auth/jwt-keys';

/**
 * GET /api/auth/.well-known/jwks.json — the public keys that verify Ceviora's RS256 tokens (the current signing key
 * and the retired keys still accepted; app/api/_lib/auth/jwt-keys.ts). Public by definition: only kty / n / e / kid /
 * alg / use. Empty `keys` while tokens are signed with HS256 (a shared secret is never published).
 */
// @public
export function GET() {
  return NextResponse.json(publicJwks(), {
    headers: { 'Cache-Control': 'public, max-age=300' },
  });
}
