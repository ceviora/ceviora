/**
 * The seed scripts create development users. They run only in an environment that says it is local:
 * NODE_ENV unset, development or test (case and surrounding whitespace ignored). Anything else, production,
 * staging or a typo, is refused. Call this before the first database access (before createPrismaClient()).
 * The message carries no secret.
 */
const ALLOWED_NODE_ENV = new Set(['', 'development', 'test']);

export function assertNotProduction(scriptName: string): void {
  const nodeEnv = (process.env.NODE_ENV ?? '').trim().toLowerCase();
  if (!ALLOWED_NODE_ENV.has(nodeEnv)) {
    console.error(
      `${scriptName}: refusing to run unless NODE_ENV is unset, development or test (the seed scripts create development users)`
    );
    process.exit(1);
  }
}
