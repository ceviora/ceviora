// @vitest-environment node
/**
 * The CLI's shared text filter and body reader (PR-4a TDA-1, TDA-6, SEC-9, CRO-9) and the key module of the workflow
 * fingerprint (TDA-4):
 * - every place that puts untrusted text on one line removes the invisible characters SEC-9 listed;
 * - a finding name that starts with `::` (also after spaces) is not a workflow command in the CI log;
 * - the verdict is read with a size limit, and a larger answer fails even with `--on-error warn`;
 * - a body refused by its declared length is cancelled;
 * - the modules the workflow check imports are all in the fingerprint, and the dependency findings are not.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main, report, serverError } from '../../../cli/ceviora-check.mjs';
import { findingsFromVerdict } from '../../../cli/lib/findings.mjs';
import { sanitizeText } from '../../../cli/lib/github-issues.mjs';
import {
  BodyTooLargeError,
  readCapped,
} from '../../../cli/lib/read-capped.mjs';
import { oneLine } from '../../../cli/lib/vendor-hints.mjs';
import { plain } from '../../../cli/lib/workflow-audit.mjs';

const ROOT = join(__dirname, '..', '..', '..');

// Built at run time: not a credential, and keeps the pre-commit secret check quiet
const FAKE_TOKEN = ['cvr', 'test', 'x'].join('_');

// SEC-9: the invisible characters the earlier sets missed, and the ones they had (one of each kind)
const INVISIBLE = [
  0x00ad, // soft hyphen
  0x034f, // combining grapheme joiner
  0x061c, // Arabic letter mark
  0x180e, // Mongolian vowel separator
  0x200b, // zero-width space
  0x200e, // left-to-right mark
  0x2028, // line separator
  0x2029, // paragraph separator
  0x202e, // right-to-left override
  0x2065, // unassigned, default-ignorable
  0x2066, // left-to-right isolate
  0x206a, // inhibit symmetric swapping
  0x206f, // nominal digit shapes
  0x3164, // Hangul filler
  0xfe0f, // variation selector 16
  0xfeff, // zero-width no-break space
  0xfff9, // interlinear annotation anchor
  0xfffb, // interlinear annotation terminator
  0xe0001, // language tag
  0xe0041, // tag latin capital A
  0xe007f, // cancel tag
  0x1b, // escape
  0x85, // next line (C1)
];

const finding = (over: Record<string, unknown> = {}) => ({
  advisoryId: 'MAL-2026-1',
  isMalicious: true,
  summary: null,
  aliases: [],
  ecosystem: 'npm',
  name: 'keyv',
  version: '5.5.1',
  direct: true,
  dev: false,
  reason: 'listed-version',
  ...over,
});

const verdict = (over: Record<string, unknown> = {}) => ({
  contractVersion: 1,
  status: 'compromised',
  fail: true,
  malicious: 1,
  vulnerable: 0,
  unknown: 0,
  syncId: 'run-1',
  dataSyncedAt: '2026-12-12T00:00:00.000Z',
  remediation: [],
  findings: [finding()],
  ...over,
});

const reportLines = (v: unknown) => {
  const lines: string[] = [];
  report(v, { components: [], skipped: {} }, (line: string) =>
    lines.push(line)
  );
  return lines;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('one definition of the unsafe characters (SEC-9)', () => {
  it.each(INVISIBLE.map(cp => [cp.toString(16).padStart(4, '0'), cp]))(
    'U+%s leaves every one-line text of the CLI',
    async (_hex, cp) => {
      const ch = String.fromCodePoint(cp as number);
      const text = `a${ch}b`;
      const has = (out: string) => out.includes(ch);

      expect(has(oneLine(text))).toBe(false);
      expect(has(plain(text))).toBe(false);
      expect(has(sanitizeText(text))).toBe(false);

      const [built] = findingsFromVerdict(
        verdict({ findings: [finding({ name: text, summary: text })] })
      );
      expect(has(built.title)).toBe(false);
      expect(has(built.body)).toBe(false);

      const lines = reportLines(
        verdict({ findings: [finding({ name: text })] })
      );
      expect(lines.some(has)).toBe(false);

      const said = await serverError(
        new Response(JSON.stringify({ error: text }), { status: 422 })
      );
      expect(has(said)).toBe(false);
    }
  );

  it('keeps the line breaks and tabs of a GitHub body', () => {
    expect(sanitizeText('a\nb\tc\r\nd')).toBe('a\nb\tc\nd');
  });
});

describe('a finding name that starts with a workflow command (CRO-9)', () => {
  it.each(['::add-mask::x', '  ::warning::x', '​::error::x'])(
    'is not a command in the CI log: %j',
    name => {
      const lines = reportLines(verdict({ findings: [finding({ name })] }));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(line).not.toMatch(/^\s*::/);
      expect(lines.join('\n')).toContain(': :');
    }
  );
});

describe('the size limit of the answers the CLI reads (TDA-1)', () => {
  const lock = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      keyv:
        specifier: ^5.5.0
        version: 5.5.1

packages:

  keyv@5.5.1:
    resolution: {integrity: sha512-x}
`;
  const env = {
    CEVIORA_URL: 'https://ceviora.example',
    CEVIORA_TOKEN: FAKE_TOKEN,
    GITHUB_REF_NAME: 'main',
  };
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-cli-size-'));
    writeFileSync(join(dir, 'pnpm-lock.yaml'), lock);
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    return { dir, stderr };
  };
  const MIB = 1024 * 1024;

  it('fails a verdict past 32 MiB even with --on-error warn, reading no more than the limit', async () => {
    const { dir, stderr } = setup();
    let pulled = 0;
    const huge = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 64) return controller.close();
        controller.enqueue(new Uint8Array(MIB).fill(0x20));
      },
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(huge, { status: 200 }));
    const code = await main(
      ['--lockfile', join(dir, 'pnpm-lock.yaml'), '--on-error', 'warn'],
      env,
      fetchImpl
    );
    expect(code).toBe(2);
    expect(pulled).toBeLessThanOrEqual(34);
    expect(stderr.mock.calls.join('')).toMatch(/larger than 33554432 bytes/);
  });

  it('fails a verdict that declares more than 32 MiB, before reading it', async () => {
    const { dir } = setup();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('{}'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(body, {
        status: 200,
        headers: { 'content-length': String(33 * MIB) },
      })
    );
    const code = await main(
      ['--lockfile', join(dir, 'pnpm-lock.yaml'), '--on-error', 'warn'],
      env,
      fetchImpl
    );
    expect(code).toBe(2);
    expect(cancelled).toBe(true);
  });

  it('still reads a verdict under the limit as before', async () => {
    const { dir } = setup();
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify(verdict()), { status: 200 })
      );
    const code = await main(
      ['--lockfile', join(dir, 'pnpm-lock.yaml')],
      env,
      fetchImpl
    );
    expect(code).toBe(1);
  });

  it('cancels a body refused by its declared length', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      readCapped(
        new Response(body, { headers: { 'content-length': '5000' } }),
        4096
      )
    ).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(cancelled).toBe(true);
  });

  it('says nothing about a refusal whose body declares more than 4 KiB', async () => {
    const said = await serverError(
      new Response(JSON.stringify({ error: 'x' }), {
        status: 422,
        headers: { 'content-length': '5000' },
      })
    );
    expect(said).toBe('');
  });
});

describe('the modules of the workflow fingerprint (TDA-4)', () => {
  const fingerprint = JSON.parse(
    readFileSync(
      join(ROOT, 'app/lib/github-app/workflow-rules-fingerprint.json'),
      'utf8'
    )
  ) as { files: Record<string, string> };
  // vendor-hints.mjs has its own version (HINTS_VERSION) and is read by the scan for `uses:` only
  const OWN_VERSION = new Set(['cli/lib/vendor-hints.mjs']);

  const closure = () => {
    const seen = new Set<string>();
    const queue = Object.keys(fingerprint.files);
    while (queue.length > 0) {
      const file = queue.shift()!;
      if (seen.has(file) || OWN_VERSION.has(file)) continue;
      seen.add(file);
      const source = readFileSync(join(ROOT, file), 'utf8');
      for (const [, spec] of source.matchAll(/from '(\.{1,2}\/[^']+)'/g))
        queue.push(relative(ROOT, normalize(join(ROOT, dirname(file), spec))));
    }
    return seen;
  };

  it('lists every module the workflow check imports', () => {
    for (const file of closure())
      expect(Object.keys(fingerprint.files)).toContain(file);
  });

  it('does not reach the dependency findings, so their changes keep the version', () => {
    expect(closure().has('cli/lib/findings.mjs')).toBe(false);
    expect(closure().has('cli/lib/finding-key.mjs')).toBe(true);
  });
});
