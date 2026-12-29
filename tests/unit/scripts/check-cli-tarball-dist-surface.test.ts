// @vitest-environment node
/**
 * scripts/check-cli-tarball.mjs scans dist/*.mjs (the bundles that npm publishes, third-party code included) for what
 * cli/README.md says the CLI never does: no child process, no socket module, no WebSocket / XMLHttpRequest, and one
 * fetch (the replay's own).
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FORBIDDEN_MODULES,
  checkDistSurface,
  distSurface,
} from '../../../scripts/check-cli-tarball.mjs';
import { buildCli } from '../../../scripts/build-cli.mjs';

describe('checkDistSurface', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'dist-surface-'));
    mkdirSync(join(root, 'dist'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const dist = (name: string, source: string) =>
    writeFileSync(join(root, 'dist', name), source);
  /** The shape of the real bundles: node:fs, node:path, and one globalThis.fetch in the replay. */
  const clean = () => {
    dist(
      'ceviora-workflows.mjs',
      'import fs from "node:fs";\nvar x = __require("buffer");\nvar y = __require("process");\n'
    );
    dist(
      'ceviora-replay.mjs',
      'import p from "node:path";\nconst f = globalThis.fetch;\n'
    );
  };

  it('passes the present shape', () => {
    clean();
    expect(checkDistSurface(root)).toEqual([]);
  });

  it('passes a tarball without dist', () => {
    rmSync(join(root, 'dist'), { recursive: true });
    expect(checkDistSurface(root)).toEqual([]);
  });

  it.each([
    ['child_process', 'import c from "node:child_process";'],
    ['child_process (bare)', 'const c = require("child_process");'],
    ['net', 'import n from "node:net";'],
    ['tls', 'import t from "tls";'],
    ['dgram', 'const d = await import("node:dgram");'],
    ['http', 'import h from "node:http";'],
    ['https', 'const h = require("https");'],
    ['http2', 'import h from "http2";'],
    ['dns', 'import d from "node:dns";'],
    ['undici', 'import { request } from "undici";'],
    ['__require', 'const c = __require("child_process");'],
    ['__toESM(__require)', 'var h = __toESM(__require("node:https"));'],
    ['require2', 'var h = require2("https");'],
    ['__require2', 'var h = __require2("node:net");'],
    ['a dns subpath', 'import d from "node:dns/promises";'],
    ['a bare dns subpath', 'const d = __require("dns/promises");'],
    ['an undici subpath', 'import u from "undici/lib/x";'],
    [
      'getBuiltinModule',
      'const c = process.getBuiltinModule("node:child_process");',
    ],
    [
      'getBuiltinModule?.(',
      'const c = process.getBuiltinModule?.("node:child_process");',
    ],
    ['WebSocket', 'new WebSocket("wss://x");'],
    ['XMLHttpRequest', 'new XMLHttpRequest();'],
  ])('fails on %s, with the path and the count', (_name, source) => {
    clean();
    dist('ceviora-workflows.mjs', `${source}\n${source}\n`);
    const problems = checkDistSurface(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^dist\/ceviora-workflows\.mjs: /);
    expect(problems[0]).toMatch(/2 time/);
  });

  it('fails on a fetch outside the replay (a call, and globalThis.fetch)', () => {
    clean();
    dist('ceviora-workflows.mjs', 'await fetch("https://x");\n');
    expect(checkDistSurface(root)[0]).toMatch(
      /^dist\/ceviora-workflows\.mjs: .*fetch.* 1 time/
    );
    dist('ceviora-workflows.mjs', 'const f = globalThis.fetch;\n');
    expect(checkDistSurface(root)).toHaveLength(1);
  });

  it('fails when the replay has two fetches, and passes with one or none (the exact count is pinned on the real bundle)', () => {
    clean();
    dist('ceviora-replay.mjs', 'globalThis.fetch;\nawait fetch("x");\n');
    expect(checkDistSurface(root)[0]).toMatch(
      /^dist\/ceviora-replay\.mjs: fetch appears 2 time.*at most 1/
    );
    dist('ceviora-replay.mjs', 'const f = 1;\n');
    expect(checkDistSurface(root)).toEqual([]);
  });

  it.each([
    ['global.fetch', 'const f = global.fetch;'],
    ['self.fetch', 'const f = self.fetch;'],
    ['globalThis["fetch"]', 'const f = globalThis["fetch"];'],
    ["globalThis['fetch']", "const f = globalThis[ 'fetch' ];"],
    ['globalThis, optional chain', 'const f = globalThis' + '?.fetch;'],
    ['self["fetch"]', 'const f = self["fetch"];'],
    ['typeof fetch', 'const f = typeof fetch === "function" ? fetch : null;'],
  ])('counts %s as a fetch (not allowed outside the replay)', (_n, source) => {
    clean();
    dist('ceviora-workflows.mjs', `${source}\n`);
    expect(checkDistSurface(root)[0]).toMatch(
      /^dist\/ceviora-workflows\.mjs: fetch appears 1 time/
    );
  });

  it('does not take what is only like a module reference for one', () => {
    clean();
    dist(
      'ceviora-workflows.mjs',
      'var a = __require("process"); var b = __require("buffer"); var c = require2("node:fs"); var d = __require("httpx"); var e = __require("network");\n'
    );
    expect(checkDistSurface(root)).toEqual([]);
  });

  it('does not take a method or a longer name for a fetch call', () => {
    clean();
    dist(
      'ceviora-workflows.mjs',
      'api.fetch(x); prefetch(y); const fetchAll = 1; netsh("net");\n'
    );
    expect(checkDistSurface(root)).toEqual([]);
  });

  it('ignores files that are not dist/*.mjs', () => {
    clean();
    dist('LICENSE.yaml', 'child_process');
    expect(checkDistSurface(root)).toEqual([]);
  });
});

describe('the real bundles', () => {
  it('have exactly one fetch (the replay) and nothing forbidden, as cli/README.md says', async () => {
    const out = mkdtempSync(join(tmpdir(), 'dist-real-'));
    try {
      const files = await buildCli({ outdir: join(out, 'dist') });
      const replay = distSurface(readFileSync(files['ceviora-replay'], 'utf8'));
      const workflows = distSurface(
        readFileSync(files['ceviora-workflows'], 'utf8')
      );
      expect(replay).toEqual({ forbidden: [], fetches: 1 });
      expect(workflows).toEqual({ forbidden: [], fetches: 0 });
      expect(checkDistSurface(out)).toEqual([]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('the forbidden modules of the scan are those of the CLI source test', () => {
  it('are the same set as tests/unit/cli/network-surface.test.ts', () => {
    const text = readFileSync(
      join(__dirname, '..', 'cli', 'network-surface.test.ts'),
      'utf8'
    );
    const names = new Set<string>();
    // `(node:)?(http|https|...)`: the group of module names of the socket / HTTP rule
    const group = /\(node:\)\?\(([a-z0-9|_]+)\)/.exec(text);
    expect(group).not.toBeNull();
    for (const name of group![1]!.split('|')) names.add(name);
    expect(text).toMatch(/undici/);
    names.add('undici');
    expect(text).toMatch(/\(node:\)\?child_process/);
    names.add('child_process');
    expect(new Set(FORBIDDEN_MODULES.split('|'))).toEqual(names);
  });
});

describe('checkDistSurface: indirect references to fetch', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'dist-fetch-'));
    mkdirSync(join(root, 'dist'));
    writeFileSync(
      join(root, 'dist', 'ceviora-replay.mjs'),
      'const f = globalThis.fetch;\n'
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const workflows = (source: string) =>
    writeFileSync(join(root, 'dist', 'ceviora-workflows.mjs'), `${source}\n`);

  it.each([
    ['fetch.bind', 'const f = fetch.bind(globalThis);'],
    ['fetch.call', 'fetch.call(globalThis, url);'],
    ['fetch.apply', 'fetch.apply(globalThis, [url]);'],
    ['a destructuring of globalThis', 'const { fetch: f } = globalThis;'],
    ['globalThis?.["fetch"]', 'const f = globalThis' + '?.["fetch"];'],
    ['globalThis ["fetch"]', 'const f = globalThis ["fetch"];'],
  ])('finds %s in a bundle that must not fetch', (_name, source) => {
    workflows(source);
    const problems = checkDistSurface(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^dist\/ceviora-workflows\.mjs: fetch appears \d+ time/
    );
  });

  it.each([
    ['a method named fetch', 'client.fetch.bind(c); a.b.fetch.call(x);'],
    [
      'a destructured name that only contains fetch',
      'const { prefetch } = globalThis;',
    ],
    ['a longer name', 'refetch.bind(x); fetchAll.call(y);'],
  ])('does not take %s for a fetch', (_name, source) => {
    workflows(source);
    expect(checkDistSurface(root)).toEqual([]);
  });
});
