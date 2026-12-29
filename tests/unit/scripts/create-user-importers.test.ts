// @vitest-environment node
/** Making the first SUPER_ADMIN is for the operator's command only: nothing the server runs imports it (role-admin too). */
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('importers of scripts/lib/create-user', () => {
  it('are the command only, among the files that are not tests', () => {
    const files = execFileSync(
      'git',
      [
        'grep',
        '-lE',
        'lib/create-user[\'"]',
        '--',
        '*.ts',
        '*.tsx',
        '*.mjs',
        ':!tests',
      ],
      { encoding: 'utf8' }
    )
      .trim()
      .split('\n');
    expect(files).toEqual(['scripts/user-create.ts']);
  });

  it('nor is the command itself imported by anything but its tests', () => {
    const importing = spawnSync(
      'git',
      [
        'grep',
        '-lE',
        '(from|import)[ (]*[\'"][^\'"]*user-create[\'"]',
        '--',
        '*.ts',
        '*.tsx',
        '*.mjs',
        ':!tests',
      ],
      { encoding: 'utf8' }
    );
    // git grep: 1 is "no match"
    expect([importing.status, importing.stdout]).toEqual([1, '']);
  });
});
