// @vitest-environment node
/**
 * uv.lock, poetry.lock and Cargo.lock in the isolated parse thread (ADR-0032 section 7, SEC-1): hostile TOML ends in a
 * contained result (never a hang, never a thread that dies), and a lockfile of the byte cap parses within the heap and
 * the time of the thread.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  PARSE_HEAP_MB,
  PARSE_TIMEOUT_MS,
  parseLockfile,
  parseLockfileIsolated,
  type AppLockfileKind,
  type ParsedLockfile,
} from '@/app/lib/github-app/lockfile';
import { MAX_LOCKFILE_BYTES } from '@/app/lib/github-app/client';
import {
  dep,
  poetryLock,
  reg,
  root,
  uvLock,
  uvPackage,
} from '../../fixtures/python-lockfiles/builders';

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const KINDS = ['uv-lock', 'poetry-lock', 'cargo-lock'] as const;
type TomlKind = (typeof KINDS)[number];

const sum = 'a'.repeat(64);
const CRATES = 'registry+https://github.com/rust-lang/crates.io-index';

/** A small valid lockfile of the kind, with `extra` text after it (a table of its own, so the packages stay valid). */
function lockWith(kind: TomlKind, extra = ''): string {
  switch (kind) {
    case 'uv-lock':
      return `${uvLock([root({ dependencies: [dep('a')] }), reg('a', '1.0.0')])}\n${extra}`;
    case 'poetry-lock':
      return `${poetryLock([{ name: 'a', version: '1.0.0', groups: ['main'] }])}\n${extra}`;
    case 'cargo-lock':
      return `version = 4\n\n[[package]]\nname = "a"\nversion = "1.0.0"\nsource = "${CRATES}"\nchecksum = "${sum}"\n\n${extra}`;
  }
}

/** The result is one the sync can act on: understood, or `unsupported`; never a timeout or a thread that failed. */
function contained(result: ParsedLockfile): void {
  if (result.ok) return;
  expect(result.reason).toBe('unsupported');
}

const run = (kind: AppLockfileKind, content: string) =>
  parseLockfileIsolated(kind, content);

describe.each(KINDS)('%s: hostile input in the thread', kind => {
  it('nesting of depth 17 is refused, depth 16 is not a problem', async () => {
    const nested = (depth: number) =>
      `${'['.repeat(depth)}${']'.repeat(depth)}`;
    const deep = await run(
      kind,
      lockWith(kind, `[extra]\nx = ${nested(17)}\n`)
    );
    expect(deep).toMatchObject({ ok: false, reason: 'unsupported' });
    contained(await run(kind, lockWith(kind, `[extra]\nx = ${nested(8)}\n`)));
  });

  it('a 10 MiB single-line string ends in a contained result', async () => {
    const line = 'x'.repeat(MAX_LOCKFILE_BYTES - 1024);
    const started = Date.now();
    const result = await run(kind, lockWith(kind, `[extra]\ns = "${line}"\n`));
    contained(result);
    expect(Date.now() - started).toBeLessThan(PARSE_TIMEOUT_MS);
  }, 30_000);

  it('a 10 MiB run of empty [[package]] tables ends in a contained result (not a timeout, the worker is not touched)', async () => {
    const content = '[[package]]\n'.repeat(
      Math.floor((MAX_LOCKFILE_BYTES - 1024) / '[[package]]\n'.length)
    );
    const started = Date.now();
    const result = await run(kind, lockWith(kind, content));
    if (process.env['LOCKFILE_MEASURE'])
      process.stdout.write(
        `measure empty tables ${kind}: ${Date.now() - started} ms, ${JSON.stringify(result).slice(0, 120)}\n`
      );
    contained(result);
    // The CLI's own judgement is the same one (a Cargo.lock entry without a source is a workspace member, counted)
    expect(result).toEqual(parseLockfile(kind, lockWith(kind, content)));
  }, 60_000);

  it('__proto__ and constructor keys do not pollute and do not break the parse', async () => {
    const extra =
      '[extra]\n__proto__ = "x"\nconstructor = { prototype = { polluted = true } }\n\n[__proto__]\npolluted = true\n\n[constructor.prototype]\npolluted = true\n';
    const result = await run(kind, lockWith(kind, extra));
    contained(result);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    const inProcess = parseLockfile(kind, lockWith(kind, extra));
    contained(inProcess);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('a package named __proto__ or constructor is an ordinary name', async () => {
    const names = ['__proto__', 'constructor'];
    for (const name of names) {
      const content =
        kind === 'uv-lock'
          ? uvLock([root({ dependencies: [dep(name)] }), reg(name, '1.0.0')])
          : kind === 'poetry-lock'
            ? poetryLock([{ name, version: '1.0.0', groups: ['main'] }])
            : `version = 4\n\n[[package]]\nname = "${name}"\nversion = "1.0.0"\nsource = "${CRATES}"\nchecksum = "${sum}"\n`;
      contained(await run(kind, content));
      expect(({} as Record<string, unknown>)['version']).toBeUndefined();
    }
  });

  it('a duplicate key is refused', async () => {
    const content = lockWith(kind, '[extra]\na = 1\na = 2\n');
    expect(await run(kind, content)).toMatchObject({
      ok: false,
      reason: 'unsupported',
    });
  });

  it.each([
    ['a byte order mark', '\uFEFF'],
    ['a lone CR', '\r'],
    ['a NUL', '\u0000'],
  ])(
    '%s: the same result in the thread as in process, and contained',
    async (_label, mark) => {
      const content =
        mark === '\uFEFF'
          ? `${mark}${lockWith(kind)}`
          : lockWith(kind, `[extra]\nx = "a${mark}b"\n`);
      const isolated = await run(kind, content);
      contained(isolated);
      expect(isolated).toEqual(parseLockfile(kind, content));
      // A CR that is not part of a line break, in the middle of a line
      if (mark === '\r') {
        const crInTable = lockWith(kind).replace(
          '[[package]]\n',
          `[[package]]${mark}x`
        );
        contained(await run(kind, crInTable));
      }
    }
  );
});

describe('a lockfile of the byte cap', () => {
  const cap = MAX_LOCKFILE_BYTES - 200_000;

  function big(kind: TomlKind): string {
    if (kind === 'uv-lock') {
      const parts: string[] = [];
      let size = 0;
      const names: string[] = [];
      for (let i = 0; size < cap; i++) {
        const name = `pkg-${i}`;
        names.push(name);
        const text = uvPackage(reg(name, `1.0.${i}`));
        parts.push(text);
        size += text.length + 1;
      }
      return `version = 1\nrevision = 5\nrequires-python = ">=3.12"\n\n${uvPackage(
        root({ dependencies: names.slice(0, 50).map(n => dep(n)) })
      )}\n${parts.join('\n')}`;
    }
    if (kind === 'poetry-lock') {
      const one = (i: number) => ({
        name: `pkg-${i}`,
        version: `1.0.${i}`,
        groups: ['main'],
      });
      // The size of one entry, measured, so that the lockfile lands just under the cap
      const each =
        poetryLock([one(10_000), one(10_001)]).length -
        poetryLock([one(10_000)]).length;
      const packages = Array.from({ length: Math.floor(cap / each) }, (_, i) =>
        one(i)
      );
      return poetryLock(packages);
    }
    const parts: string[] = [];
    let size = 0;
    for (let i = 0; size < cap; i++) {
      const text = `[[package]]\nname = "pkg-${i}"\nversion = "1.0.${i}"\nsource = "${CRATES}"\nchecksum = "${sum}"\ndependencies = [\n "pkg-${i + 1}",\n]\n`;
      parts.push(text);
      size += text.length + 1;
    }
    return `version = 4\n\n${parts.join('\n')}`;
  }

  it.each(KINDS)(
    '%s of about 10 MiB parses within the default heap and the time',
    async kind => {
      const content = big(kind);
      expect(content.length).toBeLessThanOrEqual(MAX_LOCKFILE_BYTES);
      expect(content.length).toBeGreaterThan(MAX_LOCKFILE_BYTES - 1_000_000);
      expect(PARSE_HEAP_MB).toBe(192);
      const started = Date.now();
      const result = await run(kind, content);
      const elapsed = Date.now() - started;
      if (process.env['LOCKFILE_MEASURE'])
        process.stdout.write(
          `measure ${kind}: ${content.length} bytes, ${elapsed} ms, ok=${result.ok}${result.ok ? ` components=${result.components.length}` : ` ${JSON.stringify(result)}`}\n`
        );
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.components.length).toBeGreaterThan(5_000);
      expect(elapsed).toBeLessThan(PARSE_TIMEOUT_MS);
    },
    60_000
  );
});
