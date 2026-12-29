import { readIntEnv, type IntEnvSpec } from './int-env';

/**
 * The Socket.IO limits that the environment sets. A pure function of the environment (server.ts runs on import, so
 * the reading lives here to be testable). The rule is the one of `lib/config/int-env.ts`: the value is trimmed,
 * unset and empty are the default, only digits count as a number, and a value outside its range falls back to the
 * default. `problems` names the setting and the value in force, never the value that was given.
 */

type LimitSpec = Required<IntEnvSpec>;

const WINDOW: LimitSpec = {
  name: 'WS_RATE_LIMIT_WINDOW',
  min: 1000,
  max: 3_600_000,
  fallback: 60_000,
};
const MAX_REQUESTS: LimitSpec = {
  name: 'WS_RATE_LIMIT_MAX_REQUESTS',
  min: 1,
  max: 100_000,
  fallback: 100,
};
const MAX_CONNECTIONS: LimitSpec = {
  name: 'MAX_WS_CONNECTIONS_PER_USER',
  min: 1,
  max: 1000,
  fallback: 5,
};

function read(
  spec: LimitSpec,
  env: NodeJS.ProcessEnv,
  problems: string[]
): number {
  const { value, problem } = readIntEnv(spec, env);
  if (problem !== null) problems.push(problem);
  return value;
}

export interface SocketLimits {
  windowMs: number;
  maxRequests: number;
  maxConnectionsPerUser: number;
  problems: string[];
}

export function socketLimits(
  env: NodeJS.ProcessEnv = process.env
): SocketLimits {
  const problems: string[] = [];
  return {
    windowMs: read(WINDOW, env, problems),
    maxRequests: read(MAX_REQUESTS, env, problems),
    maxConnectionsPerUser: read(MAX_CONNECTIONS, env, problems),
    problems,
  };
}
