// @vitest-environment node
/** The install steps of the CLI's README, run as they are pasted, with a stand-in for npm: a wrong integrity stops them. */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const BYTES = 'the tarball';
const RIGHT = `sha512-${createHash('sha512').update(BYTES).digest('base64')}`;

describe.each(['cli/README.md'])('the install steps of %s', file => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ceviora-readme-'));
    writeFileSync(
      join(dir, 'npm'),
      `#!/bin/sh
echo "npm $1" >> "$LOG"
if [ "$1" = pack ]; then [ -z "$PACK_FAILS" ] || exit 1; printf '%s' '${BYTES}' > ceviora-cli.tgz; fi
if [ "$1" = install ]; then mkdir -p "$3/node_modules/.bin"; printf '#!/bin/sh\necho ran >> "$LOG"\n' > "$3/node_modules/.bin/ceviora-workflows"; chmod +x "$3/node_modules/.bin/ceviora-workflows"; fi
`,
      { mode: 0o755 }
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const paste = (integrity: string, more: Record<string, string> = {}) => {
    const block = readFileSync(file, 'utf8')
      .match(/## Install\n[\s\S]*?```sh\n([\s\S]*?)```/)![1]!
      .replace(/sha512-<[^>]*>/, integrity);
    expect(block).toContain(integrity);
    const log = join(dir, 'log');
    writeFileSync(log, '');
    const r = spawnSync('bash', ['--norc', '-c', `${block}\necho "RC=$?"`], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env['PATH']}`,
        TMPDIR: dir,
        LOG: log,
        ...more,
      },
    });
    return { ...r, log: readFileSync(log, 'utf8').trim().split('\n') };
  };

  it('installs and runs when the integrity is the recorded one', () => {
    const r = paste(RIGHT);
    expect(r.log).toEqual(['npm pack', 'npm install', 'ran']);
    expect(r.stdout).toMatch(/^installed in \S+$/m);
    expect(r.stdout).toContain('RC=0');
  });

  it('installs nothing when it differs, says so, and leaves the shell open', () => {
    const r = paste('sha512-other');
    expect(r.log).toEqual(['npm pack']);
    expect(r.stderr).toContain('integrity mismatch');
    expect(r.stdout).toContain('RC=1');
  });

  it('installs nothing when the download fails', () => {
    const r = paste(RIGHT, { PACK_FAILS: '1' });
    expect(r.log).toEqual(['npm pack']);
    expect(r.stdout).toContain('RC=1');
  });
});
