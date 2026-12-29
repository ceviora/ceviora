// @vitest-environment node
/**
 * A reusable workflow runs under the event of its caller, so an outsider's text (an issue title, a commit message, a wiki
 * page name) that ANY caller passes in `with:` is an outsider's text in the callee, whatever the caller's trigger
 * (cli/lib/workflow-graph.mjs `reachable().outsider`). Only text is followed from a caller that is not privileged: the
 * pull request head (`ref`) and unknown values stay with the privileged callers.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';

const SHA = 'a'.repeat(40);
const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Finding = { rule: string; file: string; severity: string };
function audit(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-outsider-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(wf, name), text);
  return auditDirectory(wf, { public: false });
}
/** The script-injection findings of a file: `[severity]`. */
const injections = (r: { findings: Finding[] }, file: string) =>
  r.findings
    .filter(f => f.rule === 'script-injection' && f.file.endsWith(file))
    .map(f => f.severity);

const callee = ({
  run = 'echo "${{ inputs.t }}"',
  dflt = '',
  env = '',
}: { run?: string; dflt?: string; env?: string } = {}) => `on:
  workflow_call:
    inputs:
      t:
        type: string
${dflt ? `        default: ${JSON.stringify(dflt)}\n` : ''}permissions: {}
jobs:
  j:
    runs-on: ubuntu-latest
${env ? `    env:\n      T: ${env}\n` : ''}    steps:
      - run: ${JSON.stringify(run)}
`;
const call = (on: string, value: string | null, target = 'callee.yml') =>
  `on: ${on}
permissions: {}
jobs:
  c:
    uses: ./.github/workflows/${target}
${value === null ? '' : `    with:\n      t: ${JSON.stringify(value)}\n`}`;

const TITLE = '${{ github.event.issue.title }}';

describe('an outsider text passed by a caller that is not privileged', () => {
  it.each([
    ['issues', TITLE],
    ['push', '${{ github.event.head_commit.message }}'],
    ['gollum', '${{ github.event.pages[0].page_name }}'],
  ])('reaches the run of the callee as high (on: %s)', (on, value) => {
    const r = audit({
      'caller.yml': call(on, value),
      'callee.yml': callee(),
    });
    expect(injections(r, 'callee.yml')).toEqual(['high']);
    expect(injections(r, 'caller.yml')).toEqual([]);
  });

  it('is high when a privileged caller passes something safe and another caller passes the title', () => {
    const r = audit({
      'p.yml': call('pull_request_target', 'safe'),
      'caller.yml': call('issues', TITLE),
      'callee.yml': callee(),
    });
    expect(injections(r, 'callee.yml')).toEqual(['high']);
  });

  it('follows the input through an env of the callee to a run', () => {
    const r = audit({
      'caller.yml': call('issues', TITLE),
      'callee.yml': callee({
        run: 'echo "${{ env.T }}"',
        env: '${{ inputs.t }}',
      }),
    });
    expect(injections(r, 'callee.yml')).toEqual(['high']);
  });

  it('follows it through two calls', () => {
    const mid = `on:
  workflow_call:
    inputs:
      m:
        type: string
permissions: {}
jobs:
  c:
    uses: ./.github/workflows/callee.yml
    with:
      t: \${{ inputs.m }}
`;
    const r = audit({
      'caller.yml': call('issues', TITLE, 'mid.yml').replace('t:', 'm:'),
      'mid.yml': mid,
      'callee.yml': callee(),
    });
    expect(injections(r, 'callee.yml')).toEqual(['high']);
  });

  it('follows it through format()', () => {
    const r = audit({
      'caller.yml': call('issues', TITLE),
      'callee.yml': callee({ run: 'echo "${{ format(\'{0}\', inputs.t) }}"' }),
    });
    expect(injections(r, 'callee.yml')).toEqual(['high']);
  });

  it('reads toJSON(inputs) as the whole of them', () => {
    const r = audit({
      'caller.yml': call('issues', TITLE),
      'callee.yml': callee({ run: 'echo "${{ toJSON(inputs) }}"' }),
    });
    expect(injections(r, 'callee.yml')).toEqual(['high']);
  });

  it('follows a default that is an outsider text when the caller passes nothing', () => {
    const r = audit({
      'caller.yml': call('issues', null),
      'callee.yml': callee({ dflt: TITLE }),
    });
    expect(injections(r, 'callee.yml')).toEqual(['high']);
  });

  it('does not flag an input that names another input than the tainted one', () => {
    const r = audit({
      'caller.yml': call('issues', TITLE),
      'callee.yml': callee({ run: 'echo "${{ inputs.other }}"' }),
    });
    expect(injections(r, 'callee.yml')).toEqual([]);
  });
});

describe('what does not change', () => {
  it('a matrix value from a caller that is not privileged stays quiet', () => {
    const r = audit({
      'caller.yml': call('issues', '${{ matrix.x }}'),
      'callee.yml': callee(),
    });
    expect(injections(r, 'callee.yml')).toEqual([]);
  });

  it('a literal stays quiet', () => {
    const r = audit({
      'caller.yml': call('issues', 'hello'),
      'callee.yml': callee(),
    });
    expect(injections(r, 'callee.yml')).toEqual([]);
  });

  it('a privileged caller that passes an unknown value is still medium', () => {
    const r = audit({
      'caller.yml': call('pull_request_target', '${{ matrix.x }}'),
      'callee.yml': callee(),
    });
    expect(injections(r, 'callee.yml')).toEqual(['medium']);
  });

  it('a privileged caller that passes the title is still high', () => {
    const r = audit({
      'caller.yml': call('issue_comment', TITLE),
      'callee.yml': callee(),
    });
    expect(injections(r, 'callee.yml')).toEqual(['high']);
  });

  it('the head ref passed by a caller that is not privileged is not a finding of the callee checkout', () => {
    const checkout = `on:
  workflow_call:
    inputs:
      t:
        type: string
permissions: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA}
        with:
          ref: \${{ inputs.t }}
          persist-credentials: false
`;
    const r = audit({
      'caller.yml': call('issues', '${{ github.event.pull_request.head.sha }}'),
      'callee.yml': checkout,
    });
    expect(r.findings.filter((f: Finding) => f.rule === 'pwn-request')).toEqual(
      []
    );
    expect(r.errors).toEqual([]);
  });
});

describe('cost', () => {
  it('many callers that are not privileged stay cheap (CPU time)', () => {
    const files: Record<string, string> = { 'callee.yml': callee() };
    for (let i = 0; i < 300; i++)
      files[`c${i}.yml`] = call(
        i % 2 ? 'issues' : 'push',
        i % 3 ? TITLE : '${{ matrix.x }}'
      );
    const before = process.threadCpuUsage();
    const r = audit(files);
    const used = process.threadCpuUsage(before);
    expect(injections(r, 'callee.yml')).toEqual(['high']);
    expect((used.user + used.system) / 1000).toBeLessThan(5000);
  });
});

describe('the defaults of a reusable workflow that no workflow here calls', () => {
  // a reusable workflow is called from other repositories, and its defaults are read with the caller's event
  it.each([[TITLE], ['${{ github.head_ref }}']])(
    'a default of %s is an outsider text in its own script',
    dflt => {
      expect(
        injections(audit({ 'callee.yml': callee({ dflt }) }), 'callee.yml')
      ).toEqual(['high']);
    }
  );

  it('a default of a middle workflow that no workflow calls reaches the callee it calls', () => {
    const mid = `on:
  workflow_call:
    inputs:
      m:
        type: string
        default: ${JSON.stringify(TITLE)}
permissions: {}
jobs:
  c:
    uses: ./.github/workflows/callee.yml
    with:
      t: \${{ inputs.m }}
`;
    expect(
      injections(
        audit({ 'mid.yml': mid, 'callee.yml': callee() }),
        'callee.yml'
      )
    ).toEqual(['high']);
  });

  it.each([['main'], ['${{ vars.BRANCH }}']])(
    'a default of %s is not an outsider text',
    dflt => {
      expect(
        injections(audit({ 'callee.yml': callee({ dflt }) }), 'callee.yml')
      ).toEqual([]);
    }
  );
});
