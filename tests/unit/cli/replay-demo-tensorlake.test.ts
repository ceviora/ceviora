// @vitest-environment node
/** What the demo has to say because its incident is a real one whose malware deletes files when it is revoked. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { main } from '../../../cli/lib/replay-cli.mjs';

const run = async (...argv: string[]) => {
  let out = '';
  await main(argv, {}, { stdout: (s: string) => (out += s) } as never);
  return out;
};
const definition = JSON.parse(
  readFileSync('cli/incidents/tensorlake-2026-10.json', 'utf8')
);

it.each([[['demo']], [['demo', '--inputs']]])(
  '%j says what is real, and what to do before the tokens',
  async argv => {
    const out = await run(...argv);
    expect(out).toMatch(
      /^DEMO, made-up data: .*\nThe incident is real\. The repository, its runs and its secrets are made up\.\n/
    );
    expect(out).toContain('gh-token-monitor, that deletes the home directory');
    expect(out).toContain('Do not start with the tokens');
    expect(out).toContain('01:12 to 02:54 UTC on October 8, 2026');
  }
);

it('--inputs shows the version each run installed', async () => {
  const out = await run('demo', '--inputs');
  for (const [id, version] of [
    [1001, '0.5.144'],
    [1002, '0.5.144'],
    [1003, '0.5.143'],
  ])
    expect(out).toMatch(
      new RegExp(
        `--- run ${id}, .*\\npackage-lock\\.json: tensorlake ${version}\\n`
      )
    );
});

it('the premises of the demo are still those of the definition', () => {
  // When one of these goes, correct PREMISES in cli/lib/replay-demo.mjs too.
  const notes = definition.unverified.join('\n');
  expect(notes).toContain('variants.readsRunnerMemory is true as a precaution');
  expect(notes).toContain('01:12 to 02:54 UTC on October 8, 2026');
});

it('the definition says where the program that deletes files is', () => {
  const step = definition.steps[1].text;
  for (const place of [
    'gh-token-monitor.service',
    '~/.local/bin/gh-token-monitor.sh',
    '~/Library/LaunchAgents/com.user.gh-token-monitor.plist',
    '%LOCALAPPDATA%\\gh-token-monitor',
  ])
    expect(step).toContain(place);
});
