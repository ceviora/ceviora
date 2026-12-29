/**
 * Every port the compose files publish is bound to loopback (127.0.0.1), or to an address that an operator sets and that
 * is loopback by default (`${NAME:-127.0.0.1}`). Docker's published ports do not pass through ufw, so a port published on
 * every interface is reachable from the network whatever the host firewall says; the dev server also shows stack traces.
 *
 * The files are found by name as compose-extends-guard.test.ts finds them (any `compose*.yml` / `docker-compose*.yml` in
 * the tree). Unlike that guard this check does not follow `include:`: a compose file that uses it fails here (a file it
 * pulls in may have any name, so its ports would go unread). Merge keys (`<<: *anchor`) are applied before the ports are
 * read, and a merge key left after parsing fails.
 * A service on the host network publishes every port it listens on without `ports:`: only the pilot Prometheus may, and
 * its loopback listen address is pinned by tests/unit/scripts/pilot-prometheus-listen.test.ts. A `network_mode` with a
 * variable in it counts as the host network (it may expand to `host`).
 * So do `network_mode: container:<name>` (the container may be on the host network) and a service that joins a
 * top-level network named `host` (by `name`, or by its key when it is external), including the `default` network a
 * service without `networks` joins (SEC-7 of #435, decision 01a24cfd).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = join(__dirname, '..', '..', '..');
const COMPOSE_FILE = /^(?:docker-)?compose[^/]*\.ya?ml$/;
const SKIPPED_DIRS = new Set([
  'node_modules',
  'dist',
  'coverage',
  'test-results',
  'playwright-report',
  '.git',
  '.claude',
]);
const LOOPBACK =
  /^(?:127\.0\.0\.1|\$\{[A-Z][A-Z0-9_]*:-127\.0\.0\.1\}):\d+:\d+(?:\/(?:tcp|udp))?$/;
const HOST_NETWORK_ALLOWED = ['docker-compose.pilot.yml prometheus-pilot'];

type Service = {
  ports?: Array<string | { host_ip?: string; published?: unknown }>;
  network_mode?: string;
  networks?: string[] | Record<string, unknown>;
};
type Network = { name?: unknown; external?: unknown } | null;

/**
 * The top-level networks that are the host network: effective name (`name`, the old `external: { name }`, or the key
 * when it is `external` without a name) `host` or with a variable in it.
 */
function hostLikeNetworks(
  networks: Record<string, Network> | undefined
): Set<string> {
  return new Set(
    Object.entries(networks ?? {})
      .filter(([key, network]) => {
        const external = network?.external;
        const name =
          network?.name ??
          (external !== null && typeof external === 'object'
            ? (external as { name?: unknown }).name
            : undefined) ??
          (external ? key : undefined);
        return (
          name !== undefined &&
          (String(name) === 'host' || String(name).includes('$'))
        );
      })
      .map(([key]) => key)
  );
}

/**
 * Whether a service joins a network that is the host network (see `hostLikeNetworks`), or a network named by a
 * variable. A service with neither `networks` nor `network_mode` joins `default`.
 */
function joinsHostNetwork(
  service: Service,
  networks: Record<string, Network> | undefined
): boolean {
  const hostLike = hostLikeNetworks(networks);
  const joined =
    service.networks === undefined
      ? service.network_mode === undefined
        ? ['default']
        : []
      : Array.isArray(service.networks)
        ? service.networks.map(String)
        : Object.keys(service.networks);
  return joined.some(key => hostLike.has(key) || key.includes('$'));
}

function composeFiles(dir = ROOT, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('app.backup.'))
        continue;
      composeFiles(join(dir, entry.name), out);
    } else if (COMPOSE_FILE.test(entry.name)) {
      out.push(relative(ROOT, join(dir, entry.name)));
    }
  }
  return out.sort();
}

/** [where, port] of every published port, and [where] of every host-network service, of one compose text. */
function scan(
  file: string,
  text: string
): { ports: Array<[string, string]>; hostNetwork: string[] } {
  const doc = parse(text, { merge: true }) as {
    include?: unknown;
    networks?: Record<string, Network>;
    services?: Record<string, Service & Record<string, unknown>>;
  };
  const ports: Array<[string, string]> = [];
  const hostNetwork: string[] = [];
  // (the files an include pulls in are not read here: fail rather than pass them unread)
  if (doc.include !== undefined) ports.push([file, 'include not followed']);
  for (const [name, service] of Object.entries(doc.services ?? {})) {
    const where = `${file} ${name}`;
    // (a merge key that is still a key was not applied: fail rather than read the service without it)
    if ('<<' in service) ports.push([where, 'merge key left unapplied']);
    if (
      service.network_mode === 'host' ||
      String(service.network_mode ?? '').includes('$') ||
      String(service.network_mode ?? '').startsWith('container:') ||
      joinsHostNetwork(service, doc.networks)
    )
      hostNetwork.push(where);
    for (const port of service.ports ?? [])
      ports.push([
        where,
        typeof port === 'string'
          ? port
          : `long form host_ip=${port.host_ip ?? '(none)'}`,
      ]);
  }
  // A host network defined in a file without services (an override) is caught by the definition itself
  for (const key of hostLikeNetworks(doc.networks))
    hostNetwork.push(`${file} networks.${key}`);
  // A service sharing the network of another (`service:<name>`) is on the host network unless this file shows that the
  // other is not: it is a service of this file (an own key, not a prototype name), it sets `network_mode` or
  // `networks` itself (not left to a merge with another file, as a stub in an override would), and it is not counted
  // as the host network. Repeated until nothing is added, so a chain in any order is followed (fail-closed otherwise)
  const services = doc.services ?? {};
  const provablyNotHost = (other: string) =>
    Object.hasOwn(services, other) &&
    (services[other]!.network_mode !== undefined ||
      services[other]!.networks !== undefined) &&
    !hostNetwork.includes(`${file} ${other}`);
  for (let added = true; added;) {
    added = false;
    for (const [name, service] of Object.entries(services)) {
      const shared = /^service:(.+)$/.exec(
        String(service.network_mode ?? '')
      )?.[1];
      if (
        shared !== undefined &&
        !provablyNotHost(shared) &&
        !hostNetwork.includes(`${file} ${name}`)
      ) {
        hostNetwork.push(`${file} ${name}`);
        added = true;
      }
    }
  }
  return { ports, hostNetwork };
}

const scanFile = (file: string) =>
  scan(file, readFileSync(join(ROOT, file), 'utf8'));

describe('compose ports', () => {
  it('finds the compose files and their published ports', () => {
    expect(composeFiles()).toEqual(
      expect.arrayContaining([
        'docker-compose.dev.yml',
        'docker-compose.pilot.yml',
        'docker-compose.yml',
      ])
    );
    expect(
      composeFiles().flatMap(file => scanFile(file).ports).length
    ).toBeGreaterThanOrEqual(8);
  });

  it('binds every published port to loopback, or to an address that is loopback by default', () => {
    const open = composeFiles()
      .flatMap(file => scanFile(file).ports)
      .filter(([, port]) => !LOOPBACK.test(port));
    expect(open).toEqual([]);
  });

  it('puts no service on the host network but the allowed one', () => {
    expect(composeFiles().flatMap(file => scanFile(file).hostNetwork)).toEqual(
      HOST_NETWORK_ALLOWED
    );
  });

  it('tells a loopback binding from an open one', () => {
    for (const port of [
      '127.0.0.1:35433:5432',
      '${APP_PUBLISH_ADDRESS:-127.0.0.1}:33000:33000',
      '127.0.0.1:53:53/udp',
    ])
      expect(LOOPBACK.test(port), port).toBe(true);
    for (const port of [
      '33000:33000',
      '0.0.0.0:33000:33000',
      '${APP_PUBLISH_ADDRESS}:33000:33000',
      '${APP_PUBLISH_ADDRESS:-0.0.0.0}:33000:33000',
      '33000',
      'long form host_ip=(none)',
      'merge key left unapplied',
      'include not followed',
    ])
      expect(LOOPBACK.test(port), port).toBe(false);
  });

  it('reads the ports a service takes through a merge key, and a host network that way too', () => {
    const shown = scan(
      'x.yml',
      [
        'x-open: &open',
        '  ports:',
        "    - '0.0.0.0:4444:4444'",
        'x-host: &host',
        '  network_mode: host',
        'services:',
        '  a:',
        '    <<: *open',
        '    image: x',
        '  b:',
        '    <<: *host',
        '    image: x',
      ].join('\n')
    );
    expect(shown.ports).toEqual([['x.yml a', '0.0.0.0:4444:4444']]);
    expect(shown.hostNetwork).toEqual(['x.yml b']);
  });

  it('finds a compose file by the names docker compose reads, in a subdirectory too', () => {
    for (const name of [
      'compose.yaml',
      'compose.yml',
      'docker-compose.yml',
      'docker-compose.dev.local.yml',
      'compose.override.yaml',
    ])
      expect(COMPOSE_FILE.test(name), name).toBe(true);
    expect(COMPOSE_FILE.test('my-compose.yml')).toBe(false);
  });

  it('fails a merge key that parsing left as a key (a quoted <<), and an include', () => {
    expect(
      scan(
        'x.yml',
        "x: &o\n  ports: ['0.0.0.0:1:1']\nservices:\n  a:\n    '<<': *o\n    image: x\n"
      ).ports
    ).toEqual([['x.yml a', 'merge key left unapplied']]);
    expect(
      scan('x.yml', 'include:\n  - infra/obs.yml\nservices: {}\n').ports
    ).toEqual([['x.yml', 'include not followed']]);
  });

  it('counts a network_mode that a variable may turn into host as the host network', () => {
    expect(
      scan(
        'x.yml',
        [
          'services:',
          '  a:',
          '    image: x',
          '    network_mode: ${NET:-host}',
          '  b:',
          '    image: x',
          '    network_mode: ${NET}',
          '  c:',
          '    image: x',
          '    network_mode: bridge',
        ].join('\n')
      ).hostNetwork
    ).toEqual(['x.yml a', 'x.yml b']);
  });

  it('counts the other ways onto the host network (SEC-7 of #435), and not service: or a plain network', () => {
    const shown = scan(
      'x.yml',
      [
        'networks:',
        '  hn:',
        '    external: true',
        '    name: host',
        '  host:',
        '    external: true',
        '  varnet:',
        '    name: ${NET:-bridge}',
        '  plain:',
        '    name: backend',
        '  local: {}',
        'services:',
        '  list:',
        '    image: x',
        '    networks: [hn]',
        '  map:',
        '    image: x',
        '    networks:',
        '      hn: {}',
        '  bykey:',
        '    image: x',
        '    networks: [host]',
        '  byvar:',
        '    image: x',
        '    networks: [varnet]',
        '  container:',
        '    image: x',
        '    network_mode: container:other',
        '  shared:',
        '    image: x',
        '    network_mode: service:plainnet',
        '  plainnet:',
        '    image: x',
        '    networks: [plain, local]',
        '  nothing:',
        '    image: x',
      ].join('\n')
    );
    expect(shown.hostNetwork).toEqual([
      'x.yml list',
      'x.yml map',
      'x.yml bykey',
      'x.yml byvar',
      'x.yml container',
      'x.yml networks.hn',
      'x.yml networks.host',
      'x.yml networks.varnet',
    ]);
  });

  it('counts a service without networks when the default network is the host network', () => {
    const shown = scan(
      'x.yml',
      [
        'networks:',
        '  default:',
        '    external: true',
        '    name: host',
        'services:',
        '  a:',
        '    image: x',
        '  b:',
        '    image: x',
        '    network_mode: bridge',
      ].join('\n')
    );
    expect(shown.hostNetwork).toEqual(['x.yml a', 'x.yml networks.default']);
  });

  it('reads the old external name, a host network defined without services, a network named by a variable, and a service: sidecar of a host-network service (SEC-1 and SEC-2 of this PR)', () => {
    expect(
      scan(
        'x.yml',
        [
          'networks:',
          '  hn:',
          '    external:',
          '      name: host',
          'services:',
          '  a:',
          '    image: x',
          '    networks: [hn]',
          '  b:',
          '    image: x',
          '    networks: ["${NET:-hn}"]',
        ].join('\n')
      ).hostNetwork
    ).toEqual(['x.yml a', 'x.yml b', 'x.yml networks.hn']);
    expect(
      scan(
        'override.yml',
        [
          'networks:',
          '  default:',
          '    name: host',
          '    external: true',
        ].join('\n')
      ).hostNetwork
    ).toEqual(['override.yml networks.default']);
    expect(
      scan(
        'x.yml',
        [
          'services:',
          '  prom:',
          '    image: x',
          '    network_mode: host',
          '  side:',
          '    image: x',
          '    network_mode: service:prom',
          '  web:',
          '    image: x',
          '    networks: [backend]',
          '  peer:',
          '    image: x',
          '    network_mode: service:web',
        ].join('\n')
      ).hostNetwork
    ).toEqual(['x.yml prom', 'x.yml side']);
  });

  it('follows a service: chain written in any order, and fails a service: it cannot follow (SEC-4 of this PR)', () => {
    expect(
      scan(
        'x.yml',
        [
          'services:',
          '  s2:',
          '    image: x',
          '    network_mode: service:s1',
          '  s1:',
          '    image: x',
          '    network_mode: service:prom',
          '  prom:',
          '    image: x',
          '    network_mode: host',
        ].join('\n')
      ).hostNetwork
    ).toEqual(['x.yml prom', 'x.yml s1', 'x.yml s2']);
    expect(
      scan(
        'override.yml',
        [
          'services:',
          '  side:',
          '    image: x',
          '    network_mode: service:prometheus-pilot',
        ].join('\n')
      ).hostNetwork
    ).toEqual(['override.yml side']);
  });

  it('counts a service: sidecar unless this file shows its target is not on the host network (SEC-5 of this PR)', () => {
    const shown = scan(
      'o.yml',
      [
        'services:',
        '  prometheus-pilot:',
        '    image: x',
        '  side:',
        '    image: x',
        '    network_mode: service:prometheus-pilot',
        '  proto:',
        '    image: x',
        '    network_mode: service:toString',
        '  bridged:',
        '    image: x',
        '    network_mode: bridge',
        '  ok:',
        '    image: x',
        '    network_mode: service:bridged',
      ].join('\n')
    ).hostNetwork;
    expect(shown).toEqual(['o.yml side', 'o.yml proto']);
  });
});

/**
 * The `service:` sidecars that one file proves off the host network but another file, stacked with `-f`, puts there: a
 * later file may redeclare the target with `network_mode: host`, and docker compose merges the two. `scan()` reads one
 * file at a time, so this takes the union of the host-network services of all the files (SEC-6 of #437, decision
 * 01a24d83). A sidecar found is added to the union and the files are read again until nothing is added, so a chain of
 * `service:` across the files is followed as `scan()` follows one within a file.
 */
function crossFileSidecars(files: Array<[string, string]>): string[] {
  const hostServices = new Set<string>();
  // Every service: sidecar of every file, read once, with whether scan() already counts it in its own file
  const candidates = files.flatMap(([file, text]) => {
    const { hostNetwork } = scan(file, text);
    for (const where of hostNetwork) {
      const name = where.slice(where.lastIndexOf(' ') + 1);
      if (!name.startsWith('networks.')) hostServices.add(name);
    }
    const doc = parse(text, { merge: true }) as {
      services?: Record<string, Service>;
    };
    return Object.entries(doc.services ?? {}).flatMap(([name, service]) => {
      const shared = /^service:(.+)$/.exec(
        String(service.network_mode ?? '')
      )?.[1];
      const where = `${file} ${name}`;
      return shared === undefined || hostNetwork.includes(where)
        ? []
        : [{ where, name, shared }];
    });
  });
  const found: string[] = [];
  for (;;) {
    const next = candidates.filter(
      c => hostServices.has(c.shared) && !found.includes(c.where)
    );
    if (next.length === 0) return found;
    for (const c of next) {
      found.push(c.where);
      hostServices.add(c.name);
    }
  }
}

describe('compose files stacked with -f (SEC-6 of #437)', () => {
  it('puts no service: sidecar of the real files on a host network another file declares', () => {
    expect(
      crossFileSidecars(
        composeFiles().map(file => [
          file,
          readFileSync(join(ROOT, file), 'utf8'),
        ])
      )
    ).toEqual([]);
  });

  it('counts a sidecar whose target this file bridges but a stacked file puts on the host network', () => {
    const bridged = [
      'services:',
      '  prometheus-pilot:',
      '    image: x',
      '    network_mode: bridge',
      '  side:',
      '    image: x',
      '    network_mode: service:prometheus-pilot',
    ].join('\n');
    const host = [
      'services:',
      '  prometheus-pilot:',
      '    image: x',
      '    network_mode: host',
    ].join('\n');
    expect(
      crossFileSidecars([
        ['a.yml', bridged],
        ['p.yml', host],
      ])
    ).toEqual(['a.yml side']);
  });

  it('counts nothing when no file puts the target on the host network', () => {
    const bridged = [
      'services:',
      '  prometheus-pilot:',
      '    image: x',
      '    network_mode: bridge',
      '  side:',
      '    image: x',
      '    network_mode: service:prometheus-pilot',
    ].join('\n');
    const plain = ['services:', '  prometheus-pilot:', '    image: x'].join(
      '\n'
    );
    expect(
      crossFileSidecars([
        ['a.yml', bridged],
        ['p.yml', plain],
      ])
    ).toEqual([]);
  });

  it('follows a service: chain across the files (TDA-1 of this PR)', () => {
    const chain = [
      'services:',
      '  target:',
      '    image: x',
      '    network_mode: bridge',
      '  side:',
      '    image: x',
      '    network_mode: service:mid',
      '  mid:',
      '    image: x',
      '    network_mode: service:target',
    ].join('\n');
    const host = [
      'services:',
      '  target:',
      '    image: x',
      '    network_mode: host',
    ].join('\n');
    expect(
      crossFileSidecars([
        ['a.yml', chain],
        ['b.yml', host],
      ]).sort()
    ).toEqual(['a.yml mid', 'a.yml side']);
  });
});

describe('compose services inheriting with extends (SEC-1 of this PR)', () => {
  it('uses no extends in the real files (scan() does not read a network_mode a service inherits that way)', () => {
    const inheriting = composeFiles().flatMap(file => {
      const doc = parse(readFileSync(join(ROOT, file), 'utf8'), {
        merge: true,
      }) as { services?: Record<string, Record<string, unknown>> };
      return Object.entries(doc.services ?? {})
        .filter(([, service]) => Object.hasOwn(service, 'extends'))
        .map(([name]) => `${file} ${name}`);
    });
    expect(inheriting).toEqual([]);
  });
});
