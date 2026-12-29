import { NextResponse } from 'next/server';

/**
 * JWT keys are not rotated over HTTP, so every method answers 501.
 *
 * Keys come from the deployment (app/api/_lib/auth/jwt-keys.ts, docs/adr/0022-jwt-rs256-signing.md): to rotate,
 * install a new JWT_PRIVATE_KEY_FILE, add the old public key to JWT_PREVIOUS_JWKS_FILE, and restart. An HTTP route
 * that changed the key of one process would leave the other processes signing and verifying with the old one.
 */
const notImplemented = () =>
  NextResponse.json(
    {
      error: 'Not Implemented',
      message:
        'JWT keys are rotated through the deployment (JWT_PRIVATE_KEY_FILE and JWT_PREVIOUS_JWKS_FILE), not over HTTP.',
    },
    { status: 501 }
  );

export const GET = notImplemented;
export const POST = notImplemented;
export const DELETE = notImplemented;
