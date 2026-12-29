/**
 * PR-4a's audit (SEC-1, SEC-2, CRO-2, TPA-1): what the CLI prints from the server goes to CI logs. No C1 control
 * characters, line separators or bidi overrides, no workflow commands anywhere in the line (`##[`, `##vso[`), never the
 * token, and a multi-byte character split across two chunks is read whole. The report names what a limited match left
 * out, by value.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  leftOut,
  main,
  redactToken,
  report,
  serverError,
} from '../../../cli/ceviora-check.mjs';

// Built at run time: not a credential, and keeps the pre-commit secret check quiet
const TOKEN = ['cvr', 'live', 'Abc123_secret'].join('_');
const OTHER_TOKEN = ['cvr', 'other', 'Zz9'].join('_');

const reply = (body: BodyInit | null, status = 422) =>
  new Response(body, { status });

const UNSAFE = /[\u0080-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

describe('the server reason in a CI log', () => {
  it('removes C1 control characters, line separators and bidi overrides', async () => {
    const said = await serverError(
      reply(
        JSON.stringify({
          error:
            'a\u009b31mred \u0085next \u2028line \u2029para \u202eevil \u2066iso\u2069 \u202aemb',
        })
      )
    );
    expect(said.startsWith(': a')).toBe(true);
    expect(said).not.toMatch(UNSAFE);
    expect(said).toContain('evil');
  });

  it('breaks the workflow commands that act anywhere in a line', async () => {
    const said = await serverError(
      reply(
        JSON.stringify({
          error:
            'x ##vso[task.setvariable variable=X]1 ##[add-mask]y ##VSO[task.complete]',
        })
      )
    );
    expect(said).not.toMatch(/##(?:vso)?\[/i);
    expect(said).toContain('task.setvariable');
  });

  it('never prints the token, whether it is the one sent or only shaped like one', async () => {
    const said = await serverError(
      reply(
        JSON.stringify({
          error: `invalid token ${TOKEN}, also ${OTHER_TOKEN}`,
        }),
        401
      ),
      TOKEN
    );
    expect(said).not.toContain(TOKEN);
    expect(said).not.toContain(OTHER_TOKEN);
    expect(said).not.toContain('cvr_');
    expect(said).toContain('[redacted]');
    // A token that is not shaped like a Ceviora token is still hidden by its value
    const odd = 'not-a-cvr-shaped-secret';
    expect(
      await serverError(reply(JSON.stringify({ error: `got ${odd}` })), odd)
    ).toBe(': got [redacted]');
  });

  it('reads a multi-byte character split across two chunks whole', async () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ error: 'あいう reason' })
    );
    // `{"error":"` is 10 bytes; cut inside the 3 bytes of あ
    const cut = 11;
    const split = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, cut));
        controller.enqueue(bytes.slice(cut));
        controller.close();
      },
    });
    expect(await serverError(reply(split))).toBe(': あいう reason');
  });
});

describe('the report of a limited match', () => {
  const limited = (notEvaluated: string, limit = 'findings') => {
    const lines: string[] = [];
    report(
      {
        contractVersion: 1,
        status: 'compromised',
        fail: true,
        malicious: 0,
        vulnerable: 0,
        unknown: 0,
        findings: [],
        limit,
        notEvaluated,
      },
      { components: [], skipped: {} },
      (line: string) => lines.push(line)
    );
    return lines.join('\n');
  };

  it('says by value what was left out, and that no Issue is touched', () => {
    const vulnerable = limited('vulnerable', 'evaluations');
    expect(vulnerable).toContain('(evaluations)');
    expect(vulnerable).toContain('known vulnerabilities were not evaluated');
    expect(vulnerable).toContain('every compromised version found is listed');
    expect(vulnerable).toContain('no Issue is opened, updated or closed');
    const all = limited('all');
    expect(all).toContain('compromised versions only in part');
    expect(all).not.toContain('every compromised version found is listed');
  });

  it('prints a value it does not know as is, never a property of an object', () => {
    for (const value of ['toString', 'constructor', '__proto__', 'later'])
      expect(limited(value)).toContain(`not evaluated: ${value}`);
    expect(limited('x\u202e##[y')).not.toMatch(/\u202e|##\[/);
  });
});

describe('the token in a refusal printed by main', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hides the token sent, even when it is not shaped like a Ceviora token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-cli-log-'));
    writeFileSync(
      join(dir, 'pnpm-lock.yaml'),
      "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      keyv:\n        specifier: ^5.5.0\n        version: 5.5.1\n\npackages:\n\n  keyv@5.5.1:\n    resolution: {integrity: sha512-x}\n"
    );
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const secret = ['plain', 'secret', 'value'].join('-');
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: `bad token ${secret}` }), {
        status: 401,
      })
    );
    const code = await main(
      ['--lockfile', join(dir, 'pnpm-lock.yaml')],
      {
        CEVIORA_URL: 'https://ceviora.example',
        CEVIORA_TOKEN: secret,
        GITHUB_REF_NAME: 'main',
      },
      fetchImpl
    );
    expect(code).toBe(2);
    const said = stderr.mock.calls.map(c => String(c[0])).join('');
    expect(said).toContain('the server answered 401: bad token [redacted]');
    expect(said).not.toContain(secret);
  });
});

describe('the second round of PR-4a audit (SEC-3, SEC-4, TDA-5, TDA-6)', () => {
  it('hides a token set with a new line, which fetch sends trimmed', async () => {
    const set = 'odd-secret-value\n';
    const said = await serverError(
      reply(JSON.stringify({ error: 'echo Bearer odd-secret-value' }), 401),
      set
    );
    expect(said).toBe(': echo Bearer [redacted]');
    expect(redactToken('x  padded  y', '  padded  ')).toBe('x[redacted]y');
  });

  it('removes the weak bidi marks and the zero-width and invisible characters too', async () => {
    const marks = '؜​‌‍‎‏⁠⁡⁢⁣⁤﻿';
    const said = await serverError(
      reply(JSON.stringify({ error: `a${marks}b` }))
    );
    expect(said).toBe(`: a${' '.repeat(marks.length)}b`);
  });

  it('reads only a string as a known value of notEvaluated', () => {
    expect(leftOut('vulnerable')).toContain(
      'every compromised version found is listed'
    );
    expect(leftOut(['vulnerable'])).toBe('not evaluated: vulnerable');
    expect(leftOut(undefined)).toBe('not evaluated: ');
  });
});
