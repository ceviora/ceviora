// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  LOCKFILE_THREAD_ENTRY,
  MAX_LINE_CHARS,
  PARSE_HEAP_MB,
  LockfileParseError,
  parseLockfile,
  parseLockfileIsolated,
} from '@/app/lib/github-app/lockfile';
import { errorKind, isTransient } from '@/app/lib/github-app/error-kind';

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const fixture = (name: string) => join(__dirname, 'fixtures', name);
const unsupported = (detail?: string) =>
  expect.objectContaining({
    ok: false,
    reason: 'unsupported',
    ...(detail && { detail }),
  });
const failed = (reason: string) =>
  expect.objectContaining({ ok: false, reason });

const packageLock = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { name: 'x', version: '1.0.0', dependencies: { keyv: '^5.5.0' } },
    'node_modules/keyv': {
      version: '5.5.1',
      resolved: 'https://registry.npmjs.org/keyv/-/keyv-5.5.1.tgz',
      integrity: 'sha512-x',
    },
  },
});
const pnpm = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      keyv:
        specifier: ^5.5.0
        version: 5.5.1

packages:

  keyv@5.5.1:
    resolution: {integrity: sha512-x}

snapshots:

  keyv@5.5.1: {}
`;

describe('parseLockfileIsolated', () => {
  it.each([
    ['package-lock', packageLock],
    ['pnpm-lock', pnpm],
  ] as const)(
    '%s: the same result as the in-process parse',
    async (kind, content) => {
      const inline = parseLockfile(kind, content);
      expect(inline.ok).toBe(true);
      expect(await parseLockfileIsolated(kind, content)).toEqual(inline);
    }
  );

  it('a format that is not understood is unsupported, as in-process', async () => {
    expect(await parseLockfileIsolated('package-lock', 'not json')).toEqual(
      unsupported('format')
    );
    expect(
      await parseLockfileIsolated('pnpm-lock', "lockfileVersion: '3.0'\n")
    ).toEqual(unsupported('format'));
    expect(parseLockfile('package-lock', 'not json')).toEqual(
      unsupported('format')
    );
  });

  it('the line limit still applies (without a thread)', async () => {
    const content = `lockfileVersion: '9.0'\n# ${'a'.repeat(MAX_LINE_CHARS)}\n`;
    expect(
      await parseLockfileIsolated('pnpm-lock', content, {
        script: fixture('thread-hang.mjs'),
        timeoutMs: 5000,
      })
    ).toEqual(unsupported('long-line'));
  });

  it('a parse that does not end is terminated at the timeout: reason timeout (not the input)', async () => {
    const started = Date.now();
    const result = await parseLockfileIsolated('package-lock', packageLock, {
      script: fixture('thread-hang.mjs'),
      timeoutMs: 300,
    });
    expect(result).toEqual(failed('timeout'));
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('the event loop of the caller keeps running while the thread is stuck', async () => {
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 20);
    await parseLockfileIsolated('package-lock', packageLock, {
      script: fixture('thread-hang.mjs'),
      timeoutMs: 400,
    });
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(5);
  });

  it('a thread that throws does not throw here (the process stays up): reason thread-failed', async () => {
    await expect(
      parseLockfileIsolated('package-lock', packageLock, {
        script: fixture('thread-throw.mjs'),
      })
    ).resolves.toEqual(failed('thread-failed'));
  });

  it('a script that is not there is thread-failed too', async () => {
    await expect(
      parseLockfileIsolated('package-lock', packageLock, {
        script: join(__dirname, 'fixtures', 'does-not-exist.mjs'),
      })
    ).resolves.toEqual(failed('thread-failed'));
  });

  it('a thread that runs out of heap is terminated: unsupported (the input)', async () => {
    await expect(
      parseLockfileIsolated('package-lock', packageLock, {
        script: fixture('thread-oom.mjs'),
        heapMb: 32,
        timeoutMs: 20_000,
      })
    ).resolves.toEqual(unsupported('heap'));
  });

  it('a message that is not a result is unsupported (bad-message)', async () => {
    await expect(
      parseLockfileIsolated('package-lock', packageLock, {
        script: fixture('thread-bad-message.mjs'),
      })
    ).resolves.toEqual(unsupported('bad-message'));
  });

  it('{ ok: true } without components and skipped is unsupported, and the process stays up (CRO-1)', async () => {
    await expect(
      parseLockfileIsolated('package-lock', packageLock, {
        script: fixture('thread-ok-only.mjs'),
      })
    ).resolves.toEqual(unsupported('bad-message'));
  });

  it('the thread gets no environment', async () => {
    vi.stubEnv('LOCKFILE_TEST_SECRET', 'do-not-leak');
    try {
      const result = await parseLockfileIsolated('package-lock', packageLock, {
        script: fixture('thread-env.mjs'),
      });
      expect(result).toMatchObject({ ok: true, skipped: { envKeys: 0 } });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('an abort ends the thread and rejects with the reason; an aborted signal does not start one', async () => {
    const controller = new AbortController();
    const pending = parseLockfileIsolated('package-lock', packageLock, {
      script: fixture('thread-hang.mjs'),
      timeoutMs: 20_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('deadline')), 100);
    await expect(pending).rejects.toThrow('deadline');
    await expect(
      parseLockfileIsolated('package-lock', packageLock, {
        signal: AbortSignal.abort(new Error('early')),
      })
    ).rejects.toThrow('early');
  });

  it.each(['package-lock', 'pnpm-lock'] as const)(
    'a %s of the byte cap (10 MiB) parses within the default heap',
    async kind => {
      const content = bigLockfile(kind, 10 * 1024 * 1024 - 200_000);
      expect(content.length).toBeLessThanOrEqual(10 * 1024 * 1024);
      expect(PARSE_HEAP_MB).toBe(192);
      const result = await parseLockfileIsolated(kind, content);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.components.length).toBeGreaterThan(10_000);
    },
    30_000
  );
});

describe('the thread script and the build', () => {
  it('the entry name is the one scripts/build-server.mjs builds, from the file the source points to', () => {
    const build = readFileSync('scripts/build-server.mjs', 'utf8');
    expect(build).toContain(
      `'${LOCKFILE_THREAD_ENTRY}': 'app/lib/github-app/lockfile-thread.mjs'`
    );
  });
});

describe('a failure that is not the input', () => {
  it('LockfileParseError is retried and its kind is a fixed code', () => {
    const error = new LockfileParseError('timeout');
    expect(isTransient(error)).toBe(true);
    expect(errorKind(error)).toBe('lockfile-parse:timeout');
    expect(errorKind(new LockfileParseError('thread-failed'))).toBe(
      'lockfile-parse:thread-failed'
    );
  });
});

function bigLockfile(kind: 'package-lock' | 'pnpm-lock', bytes: number) {
  if (kind === 'package-lock') {
    const packages: Record<string, unknown> = {
      '': { name: 'x', version: '1.0.0' },
    };
    for (
      let i = 0;
      packages && JSON.stringify(packages).length < bytes;
      i += 500
    ) {
      for (let j = i; j < i + 500; j++)
        packages[`node_modules/pkg-${j}`] = {
          version: `1.0.${j}`,
          resolved: `https://registry.npmjs.org/pkg-${j}/-/pkg-${j}-1.0.${j}.tgz`,
          integrity: 'sha512-' + 'a'.repeat(86),
        };
    }
    return JSON.stringify({ lockfileVersion: 3, packages });
  }
  const lines = [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    '      pkg-0:',
    '        specifier: ^1.0.0',
    '        version: 1.0.0',
    '',
    'packages:',
    '',
  ];
  let size = lines.join('\n').length;
  const snapshots = ['', 'snapshots:', ''];
  for (let i = 0; size < bytes; i++) {
    const entry = `  pkg-${i}@1.0.${i}:\n    resolution: {integrity: sha512-${'a'.repeat(86)}}\n`;
    lines.push(entry);
    size += entry.length + 1;
    snapshots.push(`  pkg-${i}@1.0.${i}: {}\n`);
    size += snapshots[snapshots.length - 1]!.length + 1;
  }
  return [...lines, ...snapshots].join('\n');
}
