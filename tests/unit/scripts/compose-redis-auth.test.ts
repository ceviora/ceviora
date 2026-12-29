import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');
const read = (f: string) => readFileSync(join(ROOT, f), 'utf8');

type Service = {
  command?: string | string[];
  environment?: Record<string, unknown>;
  healthcheck?: { test?: string[] };
};
type Compose = {
  services: Record<string, Service>;
  volumes?: Record<string, unknown>;
};
const load = (f: string) => parse(read(f), { merge: true }) as Compose;
const PW = '${REDIS_PASSWORD:?REDIS_PASSWORD is required}';
const PONG = ['CMD-SHELL', 'redis-cli --raw ping | grep -q PONG'];

/** Every reference to the variable, with or without braces, in the raw text. */
function countRefs(text: string, name: string) {
  const all = text.match(new RegExp(`\\$\\{?${name}\\b`, 'g')) ?? [];
  const required =
    text.match(new RegExp(`\\$\\{${name}:\\?[^}]+\\}`, 'g')) ?? [];
  return { all: all.length, required: required.length };
}

/** The element after `--requirepass` in an exec-form command (or the word after it in a string). */
function requirepassArg(command: string | string[] | undefined) {
  if (Array.isArray(command)) {
    const i = command.indexOf('--requirepass');
    return i >= 0 ? command[i + 1] : undefined;
  }
  return /--requirepass\s+("[^"]*"|\S+)/.exec(command ?? '')?.[1];
}

describe('docker-compose.yml: Redis password', () => {
  const text = read('docker-compose.yml');
  const compose = load('docker-compose.yml');
  const redis = compose.services.redis;

  it('every REDIS_PASSWORD reference (braced or not) uses the ":?" form', () => {
    const { all, required } = countRefs(text, 'REDIS_PASSWORD');
    // x-runtime-env REDIS_PASSWORD, --requirepass, REDISCLI_AUTH
    expect(all).toBe(3);
    expect(required).toBe(all);
  });

  it('keeps the password out of REDIS_URL and passes REDIS_PASSWORD to app and worker', () => {
    expect(text).not.toMatch(/redis:\/\/[^\s]*\$\{/);
    for (const name of ['app', 'worker']) {
      const env = compose.services[name].environment;
      expect(env?.REDIS_URL).toBe('redis://redis:6379');
      expect(env?.REDIS_PASSWORD).toBe(PW);
    }
  });

  it('passes --requirepass as one required, quoted argument', () => {
    const arg = requirepassArg(redis.command);
    expect(arg).toBeDefined();
    if (Array.isArray(redis.command)) {
      expect(arg).toBe('${REDIS_PASSWORD:?REDIS_PASSWORD is required}');
    } else {
      expect(arg).toMatch(/^"\$\{REDIS_PASSWORD:\?[^}]+\}"$/);
    }
  });

  it('gives the redis service REDISCLI_AUTH so the healthcheck authenticates', () => {
    expect(redis.environment?.REDISCLI_AUTH).toBe(
      '${REDIS_PASSWORD:?REDIS_PASSWORD is required}'
    );
    expect(redis.healthcheck?.test).toEqual(PONG);
  });
});

describe('docker-compose.dev.yml: Single Master Redis', () => {
  const compose = load('docker-compose.dev.yml');
  const dev = read('docker-compose.dev.yml');

  it('has no sentinel / replica service, volume or app variable', () => {
    const names = [
      ...Object.keys(compose.services),
      ...Object.keys(compose.volumes ?? {}),
      ...Object.keys(compose.services.app.environment ?? {}),
    ];
    expect(names.filter(n => /sentinel|replica|CLUSTER_MODE/i.test(n))).toEqual(
      []
    );
    for (const svc of Object.values(compose.services)) {
      expect(JSON.stringify(svc.command ?? '')).not.toMatch(
        /sentinel|replicaof/i
      );
    }
  });

  it('keeps the redis service with a required, quoted password', () => {
    expect(compose.services.redis).toBeDefined();
    expect(requirepassArg(compose.services.redis.command)).toMatch(
      /^"\$\{REDIS_PASSWORD:\?[^}]+\}"$/
    );
    const { all, required } = countRefs(dev, 'REDIS_PASSWORD');
    expect(required).toBe(all);
  });

  it('authenticates the healthcheck with REDISCLI_AUTH and checks for PONG', () => {
    const redis = compose.services.redis;
    expect(redis.environment?.REDISCLI_AUTH).toBe(PW);
    expect(redis.healthcheck?.test).toEqual(PONG);
  });
});

describe('docker-compose.pilot.yml: Redis password', () => {
  const text = read('docker-compose.pilot.yml');
  const compose = load('docker-compose.pilot.yml');
  const redis = compose.services['redis-pilot'];
  const app = compose.services['app-pilot'];

  it('every PILOT_REDIS_PASSWORD reference uses the ":?" form', () => {
    const { all, required } = countRefs(text, 'PILOT_REDIS_PASSWORD');
    // --requirepass, REDISCLI_AUTH, app-pilot REDIS_PASSWORD
    expect(all).toBe(3);
    expect(required).toBe(all);
  });

  it('redis-pilot requires a password and its healthcheck authenticates', () => {
    expect(requirepassArg(redis.command)).toBe(
      '${PILOT_REDIS_PASSWORD:?PILOT_REDIS_PASSWORD is required}'
    );
    expect(redis.environment?.REDISCLI_AUTH).toBe(
      '${PILOT_REDIS_PASSWORD:?PILOT_REDIS_PASSWORD is required}'
    );
    expect(redis.healthcheck?.test).toEqual(PONG);
  });

  it('app-pilot gets the password in REDIS_PASSWORD, not in REDIS_URL', () => {
    expect(app.environment?.REDIS_URL).toBe('redis://redis-pilot:6379/0');
    expect(app.environment?.REDIS_PASSWORD).toBe(
      '${PILOT_REDIS_PASSWORD:?PILOT_REDIS_PASSWORD is required}'
    );
  });
});
