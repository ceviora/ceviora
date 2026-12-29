import { logger } from '../../app/lib/monitoring/logger';

/**
 * One reader for the whole-number settings of the environment.
 *
 * The rule is the same for every setting: the value is trimmed, unset and empty are the fallback (compose passes an
 * unset variable as an empty string), only digits count as a number (`10s`, `1e3`, `+5`, `2.5` and `0x10` are
 * not), a number outside [min, max] is not accepted, and anything not accepted is the fallback. Nothing is rounded to
 * the nearest limit and nothing throws: whether a bad value stops the start is for the caller to decide.
 *
 * The value that was given is never written to a log or into a problem text (a variable that holds a number may have
 * been given something else by mistake). Only the name, the limits of the spec and the value in force are.
 *
 * This file has no Next.js import, so server.ts (bundled by scripts/build-server.mjs) and route handlers can use it.
 * The logger is imported by a relative path for the same reason as in lib/prisma-client.ts: this file is read where
 * the `@/` alias does not resolve.
 */

export interface IntEnvSpec {
  /** The variable's name. Write it as a string literal where the spec is defined. */
  readonly name: string;
  /** The smallest value accepted (inclusive). */
  readonly min: number;
  /** The largest value accepted (inclusive). Without it, any safe integer. */
  readonly max?: number;
  /** The value for unset, empty and unusable. */
  readonly fallback: number;
}

export interface IntEnvReading {
  readonly value: number;
  /** One line when the variable is set but unusable; null when unset, empty or valid. */
  readonly problem: string | null;
}

/** A pure function: it does not log. */
export function readIntEnv(
  spec: IntEnvSpec,
  env: NodeJS.ProcessEnv = process.env
): IntEnvReading {
  const raw = env[spec.name]?.trim();
  if (!raw) return { value: spec.fallback, problem: null };
  const max = spec.max ?? Number.MAX_SAFE_INTEGER;
  if (/^\d+$/.test(raw)) {
    const number = Number(raw);
    if (Number.isSafeInteger(number) && number >= spec.min && number <= max)
      return { value: number, problem: null };
  }
  const range =
    spec.max === undefined
      ? `of ${spec.min} or more`
      : `from ${spec.min} to ${spec.max}`;
  return {
    value: spec.fallback,
    problem: `${spec.name} must be a whole number ${range} (got an invalid value; ${spec.fallback} is used)`,
  };
}

// On globalThis: route bundles are separate module instances, and one warning per name must cover them all
const WARNED_KEY = Symbol.for('ceviora.intEnvProblems');
function warned(): Set<string> {
  const holder = globalThis as Record<symbol, unknown>;
  return (holder[WARNED_KEY] ??= new Set<string>()) as Set<string>;
}

/** The value of `readIntEnv`; an unusable value is warned about once per name in this process. */
export function intEnv(
  spec: IntEnvSpec,
  env: NodeJS.ProcessEnv = process.env
): number {
  const { value, problem } = readIntEnv(spec, env);
  if (problem !== null) {
    const seen = warned();
    if (!seen.has(spec.name)) {
      seen.add(spec.name);
      logger.warn(`[int-env] ${problem}`, {
        event: 'config.int_env',
        name: spec.name,
      });
    }
  }
  return value;
}
