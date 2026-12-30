// @vitest-environment node
/** The demo names the secrets only after it has said not to begin with the tokens. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { main } from '../../../cli/lib/replay-cli.mjs';
import { DEMO_INCIDENT } from '../../../cli/lib/replay-demo.mjs';

const run = async (...argv: string[]) => {
  let out = '';
  await main(argv, {}, { stdout: (s: string) => (out += s) } as never);
  return out;
};

it('says to follow the order, and why, before it names a secret', async () => {
  const out = await run('demo');
  const start = out.indexOf('Before you revoke a token, follow the order');
  const answer = out.indexOf('\nAnswer:\n');
  expect(start).toBeGreaterThan(-1);
  expect(answer).toBeGreaterThan(start);
  const warning = out.slice(start, answer).replace(/\n/g, ' ');
  expect(warning).toContain(
    'deletes the home directory when a GitHub token that it stole stops working'
  );
  for (const name of ['NPM_TOKEN', 'DOCS_TOKEN', 'AWS_ACCESS_KEY_ID'])
    expect(out.indexOf(name), name).toBeGreaterThan(answer);
  // The names stand under a label that does not tell anybody to act at once.
  expect(out.slice(answer)).toMatch(/^\nAnswer:\n {2}To be rotated \(/);
  expect(out).not.toMatch(/Replace now|Rotate now/);
});

it('the warning is about the incident of the demo', () => {
  // When this fails, the demo has another incident: correct the first lines of `answer` in cli/lib/replay-demo.mjs too.
  const { variants } = JSON.parse(
    readFileSync(`cli/incidents/${DEMO_INCIDENT}.json`, 'utf8')
  );
  expect(variants.wiper).toBe(true);
});

it('--inputs has no line of the answer', async () => {
  expect(await run('demo', '--inputs')).not.toMatch(
    /^Answer:|To be rotated|Consider too|Already updated/m
  );
});
