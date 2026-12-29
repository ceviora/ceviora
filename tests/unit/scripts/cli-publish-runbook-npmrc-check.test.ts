/**
 * docs/runbooks/cli-publish.md tells the release owner to count the token and key lines of a committed .npmrc before
 * deleting it, so that a leaked token is revoked first. The command is taken from the runbook as written and run, so a
 * formatter or an edit that breaks it (spaces around "|", an escaped "\|") fails here.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const runbook = readFileSync(
  join(__dirname, '..', '..', '..', 'docs', 'runbooks', 'cli-publish.md'),
  'utf8'
);
const blocks = [...runbook.matchAll(/```sh\n([\s\S]*?)```/g)].map(m =>
  m[1].trim()
);
const command = blocks.find(b => b.includes('.npmrc') && b.startsWith('grep '));

describe('cli-publish runbook: the .npmrc secret check', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'npmrc-check-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const count = (npmrc: string) => {
    writeFileSync(join(dir, '.npmrc'), npmrc);
    const r = spawnSync('sh', ['-c', command as string], {
      cwd: dir,
      encoding: 'utf8',
    });
    return r.stdout.trim();
  };

  it('is a single grep command in a sh block, outside any table', () => {
    expect(command).toBeDefined();
    expect(command?.split('\n')).toHaveLength(1);
  });

  it('counts every token and key line (made-up values)', () => {
    expect(
      count(
        [
          '//registry.npmjs.org/:_authToken=made-up',
          '_auth=bWFkZS11cA==',
          '//registry.npmjs.org/:_password=bWFkZS11cA==',
          'key=-----BEGIN MADE UP-----',
          'cert=-----BEGIN MADE UP-----',
          '  key = -----BEGIN MADE UP-----',
          'cert = -----BEGIN MADE UP-----',
        ].join('\n') + '\n'
      )
    ).toBe('7');
  });

  it('does not count keys whose names only start or end like key / cert, nor comments', () => {
    expect(
      count(
        'keyfile=/tmp/made-up.key\ncertfile=/tmp/made-up.pem\nmonkey=1\n; note: cert\n# key\n'
      )
    ).toBe('0');
  });

  it('counts nothing in a .npmrc without secrets', () => {
    expect(
      count(
        'registry=https://registry.npmjs.org/\n@ceviora:registry=https://registry.npmjs.org/\nalways-auth=true\nstrict-ssl=true\n'
      )
    ).toBe('0');
  });
});
