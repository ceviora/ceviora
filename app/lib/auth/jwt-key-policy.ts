/**
 * JWT_SECRET の強度の検査（HS256 の署名鍵）。署名・検証するすべての経路と、本番の起動時の検査がこれを使う。
 * 経路ごとに基準が違うと、弱い鍵や既知の鍵（`dev-secret` など）が一部の経路だけで通ってしまう（SEC-1）。
 */
export const MIN_JWT_SECRET_LENGTH = 32;

const KNOWN_WEAK_SECRETS = new Set(['dev-secret', 'secret', 'changeme', 'change-me']);

/** 問題があれば理由を返す。問題が無ければ null。値そのものはメッセージに含めない。 */
export function jwtSecretProblem(secret: string | undefined): string | null {
  if (!secret) return 'JWT_SECRET is not set';
  if (KNOWN_WEAK_SECRETS.has(secret) || /change-?me|change-in-production/i.test(secret)) {
    return 'JWT_SECRET is a placeholder value';
  }
  if (secret.length < MIN_JWT_SECRET_LENGTH) {
    return `JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters long`;
  }
  return null;
}

/** 環境変数の JWT_SECRET を検査して返す。不適切なら throw する（fail closed）。 */
export function requireStrongJwtSecret(): string {
  const secret = process.env['JWT_SECRET'];
  const problem = jwtSecretProblem(secret);
  if (problem) throw new Error(problem);
  return secret as string;
}
