// @vitest-environment node
/** `ceviora-replay demo`: made-up data, no token, no network, no file, and the same card as the one in the README. */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../../cli/lib/replay-cli.mjs';

/** Not a token. */
const UNUSED = 'unused';

const run = async (argv: string[], env: Record<string, string> = {}) => {
  let out = '';
  let err = '';
  const fetchImpl = vi.fn();
  const writeFile = vi.fn();
  const code = await main(argv, env, {
    stdout: (s: string) => (out += s),
    stderr: (s: string) => (err += s),
    fetchImpl,
    writeFile,
  });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(writeFile).not.toHaveBeenCalled();
  return { code, out, err };
};

describe('ceviora-replay demo', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('answers without a token, a request or a file', async () => {
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);
    const { code, out, err } = await run(['demo']);
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(globalFetch).not.toHaveBeenCalled();
    expect(out).toMatch(/^DEMO, made-up data: example\/shop does not exist/);
    expect(out).toContain('not updated since): NPM_TOKEN\n');
    expect(out).toContain('upper bound, not updated since): DOCS_TOKEN\n');
    expect(out).toContain(
      'Already updated after the incident: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY\n'
    );
  });

  it('says that it proves no leak and revokes nothing', async () => {
    const { out } = await run(['demo']);
    expect(out).toContain('not that a secret leaked');
    expect(out).toContain('It revokes and rotates nothing');
    expect(out).toContain('not mean that the old value was revoked');
  });

  it('does not read the environment', async () => {
    const env = new Proxy({} as Record<string, string>, {
      get: (_target, name) => {
        throw new Error(`read ${String(name)}`);
      },
      has: (_target, name) => {
        throw new Error(`looked for ${String(name)}`);
      },
    });
    for (const argv of [['demo'], ['demo', '--inputs']])
      expect((await run(argv, env)).code).toBe(0);
  });

  it('gives the same premises with the inputs and with the answer', async () => {
    for (const argv of [['demo'], ['demo', '--inputs']]) {
      const { out } = await run(argv);
      for (const premise of [
        'every version tag of the action, v45 too, is reported to have pointed to the malicious code',
        'read the memory of the runner',
        'as an upper bound',
        'only when it was updated after the end of the period',
      ])
        expect(out, argv.join(' ')).toContain(premise);
    }
  });

  it('is the same in CI and whatever token is set', async () => {
    const { out } = await run(['demo']);
    const other = await run(['demo'], {
      CI: 'true',
      GITHUB_TOKEN: UNUSED,
      GITHUB_REPOSITORY: 'real/repo',
    });
    expect(other.out).toBe(out);
  });

  it.each(['README.md', 'README.ja.md'])('is the card in %s', async file => {
    const shown = readFileSync(file, 'utf8').match(
      /```text\n(Runs: [\s\S]*?)```/
    )?.[1];
    expect(shown).toBeDefined();
    const { out } = await run(['demo']);
    const lines = new Set(out.split('\n'));
    for (const line of shown!.split('\n')) expect(lines, line).toContain(line);
  });

  it('shows the inputs without the answer', async () => {
    const { code, out } = await run(['demo', '--inputs']);
    expect(code).toBe(0);
    for (const text of [
      'run 1001',
      'run 1002',
      'run 1003',
      'NPM_TOKEN  2024-11-02',
    ])
      expect(out).toContain(text);
    expect(out).not.toMatch(/\[affected\]|Replace now|NOT rotated/);
  });

  it.each([
    [['demo', '--repo', 'a/b']],
    [['demo', '--incident', 'x']],
    [['demo', '--stdout']],
    [['card', '--inputs', '--incident', 'x', '--collection', 'y']],
  ])('refuses %j', async argv => {
    const { code, out, err } = await run(argv);
    expect(code).toBe(2);
    expect(out).toBe('');
    expect(err).toContain('ceviora-replay: ');
  });
});
