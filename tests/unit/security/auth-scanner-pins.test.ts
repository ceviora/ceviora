// @vitest-environment node
/**
 * The files that define what the auth scanners accept are pinned by content. A line appended to one of them (a push
 * into KNOWN_GUARDS, a new entry in GUARD_KINDS, a getter that redefines an allow-list value) changes no existing
 * line of any test, so a diff check for edited tests does not see it. Each digest below is the first 12 hex digits of
 * the sha256 of the file with CRLF read as LF; changing one of these files means changing its line here.
 *
 * What this catches: an appended line in a definition file, and a shadow of one (a file of the same name with another
 * extension). Known limit: a value changed at run time from another test file is not seen, because each test file runs
 * in an isolated module registry; neither are replaced built-ins.
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { FLOW_ALLOWLIST } from './route-guard-flow-allowlist';

const digestOf = (file: string): string =>
  createHash('sha256')
    .update(
      readFileSync(path.join(__dirname, file), 'utf8').replace(/\r\n/g, '\n')
    )
    .digest('hex')
    .slice(0, 12);

describe('the scanner definition files are pinned by content', () => {
  it('route-guard-flow-allowlist.ts', () => {
    expect(digestOf('route-guard-flow-allowlist.ts')).toBe('168ade4dd22a');
  });

  it('route-auth-scan.ts', () => {
    expect(digestOf('route-auth-scan.ts')).toBe('3d97329228af');
  });

  it('route-guard-flow.ts', () => {
    expect(digestOf('route-guard-flow.ts')).toBe('151805593afe');
  });
});

describe('the pinned definition files have no shadow', () => {
  const PINNED = [
    'route-guard-flow-allowlist',
    'route-auth-scan',
    'route-guard-flow',
  ];

  it('has no file of the same name with an extension other than .ts', () => {
    const shadows = readdirSync(__dirname).filter(name =>
      PINNED.some(
        base =>
          name.startsWith(`${base}.`) &&
          name !== `${base}.ts` &&
          /^\.(mjs|js|mts|cts|cjs|json)$/.test(name.slice(base.length))
      )
    );
    expect(shadows).toEqual([]);
  });
});

describe('the flow allow-list holds data properties only', () => {
  const isData = (holder: object, key: string | symbol): boolean => {
    const d = Object.getOwnPropertyDescriptor(holder, key);
    return d !== undefined && 'value' in d && !d.get && !d.set;
  };

  const everyOwnIsData = (holder: object): boolean =>
    Reflect.ownKeys(holder).every(k => isData(holder, k));

  it('has no accessor in an entry, kinds, before or then', () => {
    expect(Reflect.ownKeys(FLOW_ALLOWLIST).length).toBeGreaterThan(0);
    expect(everyOwnIsData(FLOW_ALLOWLIST)).toBe(true);
    for (const entry of Object.values(FLOW_ALLOWLIST)) {
      expect(everyOwnIsData(entry)).toBe(true);
      expect(everyOwnIsData(entry.kinds)).toBe(true);
      expect(everyOwnIsData(entry.before)).toBe(true);
      if (entry.then !== undefined)
        expect(everyOwnIsData(entry.then)).toBe(true);
    }
  });
});
