import { timingSafeEqual } from 'node:crypto';

/** Constant-time string comparison; strings of different length are different (checked first, timingSafeEqual needs equal lengths). */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Shortest accepted value of a shared secret (`openssl rand -hex 32` is 64 characters). A shorter one is treated as unset. */
export const MIN_SHARED_SECRET_LENGTH = 32;

/** A shared secret from the environment: trimmed, and '' (unset) when shorter than MIN_SHARED_SECRET_LENGTH. */
export function normalizeSharedSecret(value: string | undefined): string {
  const v = (value ?? '').trim();
  return v.length >= MIN_SHARED_SECRET_LENGTH ? v : '';
}
