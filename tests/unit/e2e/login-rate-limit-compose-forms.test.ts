// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { COMPOSE_REDIS_PORTS } from '../../../e2e/helpers/login-rate-limit';

const ROOT = join(__dirname, '..', '..', '..');
const REDIS_PORT = 6379;
const COMPOSE_FILE = /^(?:docker-)?compose[^/]*\.ya?ml$/;
const SKIPPED_DIRS = new Set([
  'node_modules',
  'dist',
  'coverage',
  'test-results',
  'playwright-report',
]);

/** A published port of container port 6379, or null when it does not resolve to one integer. */
type Mapping = { port: number | null; raw: string };

/** `${VAR:-default}` and `${VAR-default}` take their default; `${VAR}` without one, `$VAR` and `${VAR:?…}` do not resolve. */
function substitute(text: string): string | null {
  let unresolved = false;
  const out = text.replace(
    /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^}]*))?[^}]*\}|\$[A-Za-z_]/g,
    (whole, _name: string | undefined, op: string | undefined, def = '') => {
      if (whole === '$$') return '$';
      if (op === undefined) {
        unresolved = true;
        return whole;
      }
      return def as string;
    }
  );
  return unresolved ? null : out;
}

function asPort(text: string | null): number | null {
  if (text === null || !/^\d{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port > 0 && port < 65536 ? port : null;
}

/** The host and container parts of a short-form entry (`[ip:][host:]container[/proto]`, IPv6 in brackets). */
function splitShort(
  entry: string
): { host: string | null; container: string } | null {
  const body = entry.replace(/\/(?:tcp|udp|sctp)$/i, '');
  const rest = body.startsWith('[') ? body.slice(body.indexOf(']:') + 2) : body;
  if (body.startsWith('[') && !body.includes(']:')) return null;
  const parts = rest.split(':');
  if (parts.length === 1) return { host: null, container: parts[0] };
  if (parts.length === 2) return { host: parts[0], container: parts[1] };
  if (parts.length === 3 && !body.startsWith('['))
    return { host: parts[1], container: parts[2] };
  return null;
}

/** True when the container side is a plain port other than 6379, whatever the host side holds. */
function otherContainerPort(raw: string): boolean {
  const last =
    raw
      .replace(/\/(?:tcp|udp|sctp)$/i, '')
      .split(':')
      .pop() ?? '';
  return /^\d{1,5}$/.test(last) && Number(last) !== REDIS_PORT;
}

function shortMapping(raw: string): Mapping | undefined {
  if (otherContainerPort(raw)) return undefined;
  const text = substitute(raw);
  const split = text === null ? null : splitShort(text);
  if (split === null) {
    // Unreadable, and the container side may be 6379: fail closed.
    return { port: null, raw };
  }
  const container = split.container;
  if (container.includes('-')) {
    const [lo, hi] = container.split('-').map(Number);
    return lo <= REDIS_PORT && REDIS_PORT <= hi
      ? { port: null, raw }
      : undefined;
  }
  if (Number(container) !== REDIS_PORT) return undefined;
  return { port: asPort(split.host), raw };
}

function longMapping(entry: Record<string, unknown>): Mapping | undefined {
  const raw = JSON.stringify(entry);
  const target = substitute(String(entry['target'] ?? ''));
  if (target === null) return { port: null, raw };
  if (Number(target) !== REDIS_PORT) return undefined;
  const published = entry['published'];
  return {
    port:
      published === undefined ? null : asPort(substitute(String(published))),
    raw,
  };
}

/** Every mapping of container port 6379 in one compose document, short and long forms. */
function redisMappings(text: string): Mapping[] {
  // compose expands YAML merge keys (`<<: *x`); yaml 2 leaves them unexpanded by default.
  const doc = parse(text, { merge: true }) as {
    services?: Record<string, { ports?: unknown }>;
  } | null;
  const found: Mapping[] = [];
  for (const service of Object.values(doc?.services ?? {})) {
    const ports = service?.ports;
    if (ports === undefined) continue;
    if (!Array.isArray(ports)) {
      found.push({ port: null, raw: JSON.stringify(ports) });
      continue;
    }
    for (const entry of ports) {
      const m =
        entry !== null && typeof entry === 'object'
          ? longMapping(entry as Record<string, unknown>)
          : shortMapping(String(entry));
      if (m) found.push(m);
    }
  }
  return found;
}

function composeFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (
        entry.name.startsWith('.') ||
        SKIPPED_DIRS.has(entry.name) ||
        entry.name.startsWith('app.backup.')
      ) {
        continue;
      }
      composeFiles(join(dir, entry.name), out);
    } else if (COMPOSE_FILE.test(entry.name)) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

describe('reading the Redis port mappings of a compose file', () => {
  const ports = (yaml: string) => redisMappings(yaml).map(m => m.port);

  it.each([
    ["- '127.0.0.1:36379:6379'", 36379],
    ['- "46379:6379"', 46379],
    ["- '[::1]:36382:6379'", 36382],
    ["- '127.0.0.1:36379:6379/tcp'", 36379],
    ["- '127.0.0.1:${REDIS_HOST_PORT:-36390}:6379'", 36390],
    ["- '${REDIS_HOST_PORT-36391}:6379'", 36391],
    ['- target: 6379\n        published: 36392', 36392],
    [
      "- target: 6379\n        published: '36393'\n        host_ip: 127.0.0.1",
      36393,
    ],
    ["- target: 6379\n        published: '${P:-36394}'", 36394],
  ])('reads %s as port %i', (entry, port) => {
    expect(ports(`services:\n  r:\n    ports:\n      ${entry}\n`)).toEqual([
      port,
    ]);
  });

  it.each([
    ["- '6379'"],
    ["- '127.0.0.1:${REDIS_HOST_PORT}:6379'"],
    ["- '${REDIS_HOST_PORT:?set it}:6379'"],
    ["- '$REDIS_HOST_PORT:6379'"],
    ["- '36379-36380:6379'"],
    ["- '127.0.0.1:36379:6370-6380'"],
    ['- target: 6379'],
    ["- target: 6379\n        published: '36379-36380'"],
    ["- target: '${T}'\n        published: 36379"],
  ])('does not resolve %s to one port (the test fails closed on it)', entry => {
    expect(ports(`services:\n  r:\n    ports:\n      ${entry}\n`)).toEqual([
      null,
    ]);
  });

  it('ignores mappings of other container ports', () => {
    const yaml =
      "services:\n  w:\n    ports:\n      - '127.0.0.1:33000:3000'\n      - '${WEB_PORT}:3000'\n      - target: 5432\n        published: 35433\n";
    expect(redisMappings(yaml)).toEqual([]);
  });

  it('reads ports brought in by a YAML merge key', () => {
    const yaml =
      "x-r: &r\n  ports:\n    - '127.0.0.1:36395:6379'\nservices:\n  r:\n    <<: *r\n    image: redis\n";
    expect(ports(yaml)).toEqual([36395]);
  });

  it('fails closed on a ports value that is not a list', () => {
    expect(ports('services:\n  r:\n    ports: "${PORTS}"\n')).toEqual([null]);
  });
});

describe('the compose files of the repository and the ports the e2e reset refuses', () => {
  const files = composeFiles(ROOT);
  const mappings = files.flatMap(file =>
    redisMappings(readFileSync(file, 'utf8')).map(m => ({
      ...m,
      file: relative(ROOT, file),
    }))
  );

  it('finds the three compose files with a Redis service', () => {
    expect(new Set(mappings.map(m => m.file)).size).toBeGreaterThanOrEqual(3);
  });

  it('resolves every Redis mapping to one published port', () => {
    expect(mappings.filter(m => m.port === null)).toEqual([]);
  });

  it('denies every published Redis port', () => {
    expect(
      mappings.filter(m => m.port !== null && !COMPOSE_REDIS_PORTS.has(m.port))
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Image-based detection, `network_mode`, dot directories, `include:` and
// `extends` (appended; the readers above are reused unchanged).
// ---------------------------------------------------------------------------
import {
  mkdirSync,
  mkdtempSync,
  rmSync as removeTree,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';

type ComposeService = {
  image?: unknown;
  ports?: unknown;
  network_mode?: unknown;
  extends?: unknown;
};

/** `yes` for a Redis / Valkey image, `no` for another image, `unknown` when the image does not resolve to one string. */
function redisImageKind(image: unknown): 'yes' | 'no' | 'unknown' {
  if (image === undefined) return 'no';
  const text = typeof image === 'string' ? substitute(image) : null;
  if (text === null) return 'unknown';
  const name = text.toLowerCase().split('@')[0].split('/').pop() ?? '';
  const repository = name.split(':')[0];
  // Anything named for Redis or Valkey is read as a server, except the tools known not to be one.
  return /redis|valkey/.test(repository) &&
    !/exporter|insight|commander/.test(repository)
    ? 'yes'
    : 'no';
}

/** The image of a service, taken from the service it extends in the same file when it has none (`extends: base`, `extends: {service: base}`). */
function effectiveImage(
  services: Record<string, ComposeService>,
  service: ComposeService,
  depth = 0
): unknown {
  if (service.image !== undefined || depth > 10) return service.image;
  const ext = service.extends;
  const name =
    typeof ext === 'string'
      ? ext
      : ext !== null &&
          typeof ext === 'object' &&
          (ext as Record<string, unknown>)['file'] === undefined
        ? (ext as Record<string, unknown>)['service']
        : undefined;
  const base = typeof name === 'string' ? services[name] : undefined;
  return base !== undefined && base !== null && typeof base === 'object'
    ? effectiveImage(services, base, depth + 1)
    : undefined;
}

/** True when a service this one extends in the same file (at any depth) sets `ports` or `network_mode`, which this reader does not merge. */
function inheritsPortsOrMode(
  services: Record<string, ComposeService>,
  service: ComposeService
): boolean {
  let current = service;
  for (let depth = 0; depth <= 10; depth++) {
    const ext = current.extends;
    const name =
      typeof ext === 'string'
        ? ext
        : ext !== null &&
            typeof ext === 'object' &&
            (ext as Record<string, unknown>)['file'] === undefined
          ? (ext as Record<string, unknown>)['service']
          : undefined;
    const base = typeof name === 'string' ? services[name] : undefined;
    if (base === undefined || base === null || typeof base !== 'object') {
      return false;
    }
    if (base.ports !== undefined || base.network_mode !== undefined) {
      return true;
    }
    current = base;
  }
  return true; // a chain too deep to follow (or a cycle): fail closed
}

/** Every mapping of a Redis service (every published port, any container port) and of other services' port 6379. */
function redisMappingsByImage(text: string): Mapping[] {
  const doc = parse(text, { merge: true }) as {
    services?: Record<string, ComposeService>;
  } | null;
  const services = doc?.services ?? {};
  const found: Mapping[] = [];
  for (const service of Object.values(services)) {
    if (service === null || typeof service !== 'object') continue;
    const kind = redisImageKind(effectiveImage(services, service));
    if (kind !== 'no' && inheritsPortsOrMode(services, service)) {
      found.push({
        port: null,
        raw: 'ports or network_mode of an extended service',
      });
    }
    if (kind !== 'no' && service.network_mode !== undefined) {
      const mode =
        typeof service.network_mode === 'string'
          ? substitute(service.network_mode)
          : null;
      if (mode === null || /^(?:host|service:|container:)/i.test(mode.trim())) {
        // The container's own port is published as it is, or follows another container: nothing to read.
        found.push({
          port: null,
          raw: `network_mode: ${String(service.network_mode)}`,
        });
      }
    }
    const ports = service.ports;
    if (ports === undefined) continue;
    if (!Array.isArray(ports)) {
      found.push({ port: null, raw: JSON.stringify(ports) });
      continue;
    }
    for (const entry of ports) {
      let m: Mapping | undefined;
      if (kind === 'no') {
        m =
          entry !== null && typeof entry === 'object'
            ? longMapping(entry as Record<string, unknown>)
            : shortMapping(String(entry));
      } else if (kind === 'unknown') {
        m = { port: null, raw: JSON.stringify(entry) };
      } else if (entry !== null && typeof entry === 'object') {
        const long = entry as Record<string, unknown>;
        const published = long['published'];
        m = {
          port:
            published === undefined
              ? null
              : asPort(substitute(String(published))),
          raw: JSON.stringify(long),
        };
      } else {
        const raw = String(entry);
        const text = substitute(raw);
        const split = text === null ? null : splitShort(text);
        m = { port: split === null ? null : asPort(split.host), raw };
      }
      if (m) found.push(m);
    }
  }
  return found;
}

const SKIPPED_DOT_DIRS = new Set(['.git', '.claude']);

function walkComposeFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (
        SKIPPED_DOT_DIRS.has(entry.name) ||
        SKIPPED_DIRS.has(entry.name) ||
        entry.name.startsWith('app.backup.')
      ) {
        continue;
      }
      walkComposeFiles(join(dir, entry.name), out);
    } else if (COMPOSE_FILE.test(entry.name)) {
      out.push(join(dir, entry.name));
    }
  }
}

/**
 * The files a compose document names through `include:` and `extends.file`, resolved against its
 * directory, and the references that cannot be followed (an unresolved variable, a remote source,
 * an empty or malformed entry).
 */
function referencedFiles(
  text: string,
  file: string
): { files: string[]; unreadable: string[] } {
  const result = { files: [] as string[], unreadable: [] as string[] };
  let doc: {
    include?: unknown;
    services?: Record<string, ComposeService>;
  } | null;
  try {
    doc = parse(text, { merge: true }) as typeof doc;
  } catch {
    return result;
  }
  const refs: unknown[] = [];
  const include = doc?.include;
  for (const item of Array.isArray(include)
    ? include
    : include === undefined
      ? []
      : [include]) {
    if (typeof item === 'string') refs.push(item);
    else if (item !== null && typeof item === 'object') {
      const path = (item as Record<string, unknown>)['path'];
      refs.push(...(Array.isArray(path) ? path : [path]));
    } else refs.push(item);
  }
  for (const service of Object.values(doc?.services ?? {})) {
    const ext = service?.extends;
    if (ext !== null && typeof ext === 'object') {
      const target = (ext as Record<string, unknown>)['file'];
      if (target !== undefined) refs.push(target);
    }
  }
  const base = file.slice(0, file.lastIndexOf('/'));
  for (const ref of refs) {
    const resolved = typeof ref === 'string' ? substitute(ref) : null;
    if (resolved === null || resolved === '' || resolved.includes('://')) {
      result.unreadable.push(`${file}: ${JSON.stringify(ref)}`);
      continue;
    }
    result.files.push(
      resolved.startsWith('/') ? resolved : join(base, resolved)
    );
  }
  return result;
}

/** The compose files under `root` by name, plus every file they reach through `include:` and `extends.file`, whatever its name. */
function scanComposeFiles(root: string): {
  files: string[];
  unreadable: string[];
} {
  const queue: string[] = [];
  walkComposeFiles(root, queue);
  const seen = new Set<string>();
  const files: string[] = [];
  const unreadable: string[] = [];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue; // missing or unreadable: dropped
    }
    files.push(file);
    const refs = referencedFiles(text, file);
    queue.push(...refs.files);
    unreadable.push(...refs.unreadable);
  }
  return { files, unreadable };
}

function composeFilesWithIncludes(root: string): string[] {
  return scanComposeFiles(root).files;
}

describe('reading the Redis ports of a service by its image', () => {
  const ports = (yaml: string) => redisMappingsByImage(yaml).map(m => m.port);
  const svc = (image: string, body: string) =>
    `services:\n  r:\n    image: ${image}\n${body}`;
  const listen = "    ports:\n      - '127.0.0.1:36400:6380'\n";

  it.each([
    'redis:7-alpine',
    'docker.io/library/redis',
    'valkey/valkey:8',
    'redis',
    'registry:5000/redis:7',
    'redis:7@sha256:0123456789abcdef',
    'redis@sha256:0123456789abcdef',
    "'${IMAGE:-redis:7}'",
    'redis/redis-stack-server:7',
  ])('reads a port listened on by %s other than 6379', image => {
    expect(ports(svc(image, listen))).toEqual([36400]);
  });

  it.each([
    ['bitnami/redis-cluster:7'],
    ['bitnami/redis-sentinel'],
    ['myorg/redis-custom'],
  ])('reads %s as a Redis server', image => {
    expect(ports(svc(image, listen))).toEqual([36400]);
  });

  it.each([
    ['oliver006/redis_exporter:v1'],
    ['redislabs/redisinsight:2'],
    ['rediscommander/redis-commander'],
  ])('does not treat %s as a Redis server', image => {
    expect(ports(svc(image, listen))).toEqual([]);
  });

  it.each([["'${IMAGE}'"], ["'${IMAGE:?set it}'"], ['[a, b]']])(
    'fails closed on the published ports of a service whose image is %s',
    image => {
      expect(
        ports(
          svc(image, "    ports:\n      - '36400:3000'\n      - '36401:80'\n")
        )
      ).toEqual([null, null]);
    }
  );

  it('reads every published port of a Redis image, short and long forms', () => {
    const yaml = svc(
      'redis:7',
      "    ports:\n      - '36401:6379'\n      - target: 6380\n        published: 36402\n      - '127.0.0.1:36403:7000/tcp'\n"
    );
    expect(ports(yaml)).toEqual([36401, 36402, 36403]);
  });

  it.each([
    ["- '6380'"],
    ["- '36400-36401:6380'"],
    ["- '${P}:6380'"],
    ['- target: 6380'],
  ])('fails closed on %s for a Redis image', entry => {
    expect(ports(svc('redis:7', `    ports:\n      ${entry}\n`))).toEqual([
      null,
    ]);
  });

  it.each([
    ['host'],
    ['HOST'],
    ["'service:other'"],
    ["'container:abc'"],
    ["'${MODE}'"],
    ['[host]'],
  ])('fails closed on network_mode %s of a Redis image', mode => {
    expect(
      ports(svc('valkey/valkey:8', `    network_mode: ${mode}\n`))
    ).toEqual([null]);
  });

  it.each([['bridge'], ['none'], ["'${MODE:-bridge}'"]])(
    'does not stop on network_mode %s of a Redis image',
    mode => {
      expect(ports(svc('redis:7', `    network_mode: ${mode}\n`))).toEqual([]);
    }
  );

  it('keeps reading port 6379 only for services that are not Redis images', () => {
    const yaml =
      "services:\n  w:\n    image: nginx\n    ports:\n      - '33000:3000'\n      - '36404:6379'\n";
    expect(ports(yaml)).toEqual([36404]);
  });

  it.each([['extends: base'], ['extends:\n      service: base']])(
    'takes the image of a service extended in the same file (%s)',
    ext => {
      const yaml = `services:\n  base:\n    image: redis:7\n  r:\n    ${ext}\n    ports:\n      - '127.0.0.1:36405:6380'\n`;
      expect(ports(yaml)).toEqual([36405]);
    }
  );
});

describe('a Redis service that extends a service with ports or network_mode', () => {
  const ports = (yaml: string) => redisMappingsByImage(yaml).map(m => m.port);

  it.each([["ports: ['127.0.0.1:36400:6380']"], ['network_mode: host']])(
    'fails closed when the extended service sets %s',
    body => {
      const yaml = `services:\n  base:\n    ${body}\n  r:\n    extends: base\n    image: redis:7\n    command: redis-server --port 6380\n`;
      expect(ports(yaml)).toContain(null);
    }
  );

  it('follows the chain, and does not stop a Redis service whose bases set neither', () => {
    const deep = `services:\n  a:\n    ports: ['36400:6380']\n  b:\n    extends: a\n  r:\n    extends: b\n    image: redis:7\n`;
    expect(ports(deep)).toContain(null);
    const plain = `services:\n  base:\n    command: x\n  r:\n    extends: base\n    image: redis:7\n`;
    expect(ports(plain)).toEqual([]);
  });
});

describe('finding compose files through dot directories, include and extends', () => {
  function tree(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'compose-reader-'));
    for (const [name, text] of Object.entries(files)) {
      const full = join(root, name);
      mkdirSync(full.slice(0, full.lastIndexOf('/')), { recursive: true });
      writeFileSync(full, text);
    }
    return root;
  }
  const names = (root: string) =>
    composeFilesWithIncludes(root)
      .map(f => relative(root, f))
      .sort();

  it('reads dot directories other than .git and .claude', () => {
    const root = tree({
      '.devcontainer/compose.yml': 'services: {}\n',
      '.git/compose.yml': 'services: {}\n',
      '.claude/compose.yml': 'services: {}\n',
      'node_modules/compose.yml': 'services: {}\n',
    });
    try {
      expect(names(root)).toEqual(['.devcontainer/compose.yml']);
    } finally {
      removeTree(root, { recursive: true, force: true });
    }
  });

  it('follows include (string, path:, list) and extends.file whatever the name', () => {
    const root = tree({
      'compose.yml':
        'include:\n  - redis.yml\n  - path: ./sub/other.txt\n  - path: [a/b.yaml]\nservices:\n  x:\n    extends:\n      file: base/svc.yml\n      service: s\n',
      'redis.yml': 'services: {}\n',
      'sub/other.txt': 'services: {}\n',
      'a/b.yaml': 'services: {}\n',
      'base/svc.yml': 'services: {}\n',
    });
    try {
      expect(names(root)).toEqual([
        'a/b.yaml',
        'base/svc.yml',
        'compose.yml',
        'redis.yml',
        'sub/other.txt',
      ]);
      expect(scanComposeFiles(root).unreadable).toEqual([]);
    } finally {
      removeTree(root, { recursive: true, force: true });
    }
  });

  it('drops a missing reference and a directory, and survives a cycle', () => {
    const root = tree({
      'compose.yml': 'include:\n  - missing.yml\n  - sub\n  - compose.yml\n',
      'sub/keep.txt': 'x\n',
    });
    try {
      expect(names(root)).toEqual(['compose.yml']);
      expect(scanComposeFiles(root).unreadable).toEqual([]);
    } finally {
      removeTree(root, { recursive: true, force: true });
    }
  });

  it('reports an unresolved variable, a remote source and an empty entry as unreadable', () => {
    const root = tree({
      'compose.yml':
        "include:\n  - ${DIR}/x.yml\n  - oci://example.com/c:1\n  - https://example.com/c.yml\n  - ''\n  - path: ${P}\nservices:\n  x:\n    extends:\n      file: ${F}\n      service: s\n",
    });
    try {
      expect(names(root)).toEqual(['compose.yml']);
      expect(scanComposeFiles(root).unreadable).toHaveLength(6);
    } finally {
      removeTree(root, { recursive: true, force: true });
    }
  });
});

describe('the compose files of the repository, read by image, with include and dot directories', () => {
  const scan = scanComposeFiles(ROOT);
  const mappings = scan.files.flatMap(file =>
    redisMappingsByImage(readFileSync(file, 'utf8')).map(m => ({
      ...m,
      file: relative(ROOT, file),
    }))
  );

  it('finds the compose files with a Redis service', () => {
    expect(new Set(mappings.map(m => m.file)).size).toBeGreaterThanOrEqual(3);
  });

  it('reads every reference of include and extends.file', () => {
    expect(scan.unreadable).toEqual([]);
  });

  it('resolves every Redis mapping to one published port', () => {
    expect(mappings.filter(m => m.port === null)).toEqual([]);
  });

  it('denies every published Redis port', () => {
    expect(
      mappings.filter(m => m.port !== null && !COMPOSE_REDIS_PORTS.has(m.port))
    ).toEqual([]);
  });
});
