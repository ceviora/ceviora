// `ceviora-vendors`: guesses which SaaS vendors a repository uses, from its package.json dependencies, well-known
// configuration files and the `uses:` lines of its GitHub workflows. It only prints candidates: nothing is sent to
// the Ceviora server (registering a vendor is done on the Vendors screen), nothing is fetched, and there are no
// dependencies. The table below ships with the CLI and is versioned: a candidate is a hint, not a fact.
//
//   ceviora-vendors [--dir <path>] [--format text|json]
//
// Exit codes: 0 done (also when there are no candidates), 2 wrong usage.

// One line per module (a test reads the imports line by line: no network module, no dependency)
import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import { UNSAFE, logLine } from './unsafe-chars.mjs';

const {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
} = fs;

/** Version of the table (date + counter). Printed with every result. */
export const HINTS_VERSION = '2026-11-12.1';

/**
 * slug: the slug the vendor has in the Ceviora catalog (the catalog decides; a missing one is not an error).
 * npm: package names, `scope/*` for a whole scope. files: paths relative to the repository root.
 * actions: `owner/` (every action of the owner) or `owner/repo` of a `uses:` reference.
 * weak: clues that are common outside the vendor (a file name or an action owner); shown as "weak hint".
 */
export const VENDOR_HINTS = [
  {
    slug: 'github',
    displayName: 'GitHub',
    npm: ['@actions/*', '@octokit/*'],
    files: ['.github/workflows'],
    actions: ['actions/', 'github/'],
  },
  {
    slug: 'gitlab',
    displayName: 'GitLab',
    npm: ['@gitbeaker/*'],
    files: ['.gitlab-ci.yml'],
    actions: [],
  },
  {
    slug: 'circleci',
    displayName: 'CircleCI',
    npm: [],
    files: ['.circleci/config.yml'],
    actions: ['circleci/'],
  },
  {
    slug: 'vercel',
    displayName: 'Vercel',
    npm: ['vercel', '@vercel/*'],
    files: ['vercel.json', '.vercel'],
    actions: ['amondnet/'],
    weak: ['amondnet/'],
  },
  {
    slug: 'netlify',
    displayName: 'Netlify',
    npm: ['netlify-cli', '@netlify/*'],
    files: ['netlify.toml'],
    actions: ['netlify/'],
  },
  {
    slug: 'cloudflare',
    displayName: 'Cloudflare',
    npm: ['wrangler', '@cloudflare/*'],
    files: ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc'],
    actions: ['cloudflare/'],
  },
  {
    slug: 'aws',
    displayName: 'Amazon Web Services',
    npm: ['aws-sdk', 'aws-cdk', '@aws-sdk/*', '@aws-cdk/*'],
    files: ['cdk.json', 'samconfig.toml'],
    actions: ['aws-actions/'],
  },
  {
    slug: 'google-cloud',
    displayName: 'Google Cloud / Firebase',
    npm: ['firebase', 'firebase-tools', 'firebase-admin', '@google-cloud/*'],
    files: ['firebase.json', 'app.yaml'],
    actions: ['google-github-actions/', 'firebase/'],
    weak: ['app.yaml'],
  },
  {
    slug: 'supabase',
    displayName: 'Supabase',
    npm: ['supabase', '@supabase/*'],
    files: ['supabase/config.toml'],
    actions: ['supabase/'],
  },
  {
    slug: 'stripe',
    displayName: 'Stripe',
    npm: ['stripe', '@stripe/*'],
    files: [],
    actions: ['stripe/'],
  },
  {
    slug: 'sentry',
    displayName: 'Sentry',
    npm: ['@sentry/*', '@sentry-internal/*'],
    files: ['sentry.properties', '.sentryclirc'],
    actions: ['getsentry/'],
  },
  {
    slug: 'datadog',
    displayName: 'Datadog',
    npm: ['dd-trace', 'datadog-ci', '@datadog/*'],
    files: [],
    actions: ['datadog/'],
  },
  {
    slug: 'slack',
    displayName: 'Slack',
    npm: ['@slack/*'],
    files: [],
    actions: ['slackapi/'],
  },
  {
    slug: 'twilio',
    displayName: 'Twilio',
    npm: ['twilio', '@twilio/*'],
    files: [],
    actions: ['twilio-labs/'],
  },
  {
    slug: 'docker',
    displayName: 'Docker Hub',
    npm: [],
    files: [],
    actions: ['docker/'],
  },
  {
    slug: 'heroku',
    displayName: 'Heroku',
    npm: ['heroku'],
    files: ['Procfile', 'heroku.yml', 'app.json'],
    actions: ['akhileshns/'],
    weak: ['Procfile', 'app.json'],
  },
];

const MAX_FILE_BYTES = 1_000_000;
const MAX_WORKFLOWS = 200;
const DEP_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

/**
 * Reads a regular file of reasonable size, or returns null. The file is opened with O_NOFOLLOW (a symlink is refused
 * at open, with no gap between a check and the read) and checked with fstat on the opened descriptor.
 */
function readSmallFile(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    return readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** True when `path` exists (a file or a directory, not followed through a symlink). */
function exists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

const matchesNpm = (name, patterns) =>
  patterns.some(p =>
    p.endsWith('/*') ? name.startsWith(p.slice(0, -1)) : name === p
  );

const matchesAction = (uses, patterns) =>
  patterns.some(p =>
    p.endsWith('/')
      ? uses.startsWith(p)
      : uses === p || uses.startsWith(`${p}/`)
  );

/** The `uses:` references of a workflow, without a YAML parser: `owner/repo[/path]@ref` becomes `owner/repo[/path]`. */
export function extractUses(text) {
  const found = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:-\s+)?uses:\s*["']?([^\s"'#]+)/.exec(line);
    if (!match) continue;
    const ref = match[1];
    if (ref.startsWith('./') || ref.startsWith('docker://')) continue;
    found.push(ref.split('@')[0].toLowerCase());
  }
  return found;
}

/** Everything the scan looks at, as plain values: { dependencies: string[], files: string[], uses: string[] }. */
export function collectSignals(dir) {
  const root = resolve(dir);
  const dependencies = [];
  const manifest = readSmallFile(join(root, 'package.json'));
  if (manifest) {
    try {
      const parsed = JSON.parse(manifest);
      for (const field of DEP_FIELDS) {
        const section = parsed?.[field];
        if (section && typeof section === 'object' && !Array.isArray(section))
          dependencies.push(...Object.keys(section));
      }
    } catch {
      // An unreadable package.json gives no dependency hints; the other signals still count
    }
  }
  const files = [];
  for (const hint of VENDOR_HINTS)
    for (const f of hint.files)
      if (!files.includes(f) && exists(join(root, f))) files.push(f);
  const uses = [];
  try {
    // The workflows directory itself must be a real directory, not a link to somewhere else
    if (
      !lstatSync(join(root, '.github')).isDirectory() ||
      !lstatSync(join(root, '.github', 'workflows')).isDirectory()
    )
      throw new Error('not a directory');
    const names = readdirSync(join(root, '.github', 'workflows'))
      .filter(n => /\.ya?ml$/i.test(n))
      .sort()
      .slice(0, MAX_WORKFLOWS);
    for (const name of names) {
      const text = readSmallFile(join(root, '.github', 'workflows', name));
      if (text)
        for (const u of extractUses(text)) if (!uses.includes(u)) uses.push(u);
    }
  } catch {
    // No workflows directory
  }
  return { dependencies, files, uses };
}

/** Candidates from the signals: [{ slug, displayName, evidence: [{ kind, value }] }], in table order. */
export function inferVendors(signals) {
  const candidates = [];
  for (const hint of VENDOR_HINTS) {
    const weak = hint.weak ?? [];
    const isWeak = value =>
      weak.some(w => (w.endsWith('/') ? value.startsWith(w) : value === w));
    const make = kind => value => ({
      kind,
      value,
      ...(isWeak(value) ? { weak: true } : {}),
    });
    const evidence = [
      ...signals.dependencies
        .filter(d => matchesNpm(d, hint.npm))
        .map(make('dependency')),
      ...signals.files.filter(f => hint.files.includes(f)).map(make('file')),
      ...signals.uses
        .filter(u => matchesAction(u, hint.actions))
        .map(make('action')),
    ];
    if (evidence.length > 0)
      candidates.push({
        slug: hint.slug,
        displayName: hint.displayName,
        evidence,
      });
  }
  return candidates;
}

/** One printable line: the characters of unsafe-chars.mjs (control, bidi, zero-width, default-ignorable) become spaces (no ESC, no new line), a runner's `##[` / leading `::` broken (`logLine`, SEC-2), then cut to `max` like `plain` (cutting creates no command; TDA-8). */
export const oneLine = (value, max = 120) =>
  logLine(
    String(value ?? '')
      .replace(UNSAFE, ' ')
      .trim()
  ).slice(0, max);

export function formatText(result) {
  const lines = [
    `ceviora-vendors (table ${result.version}): candidates only, nothing was sent anywhere`,
  ];
  if (result.candidates.length === 0) lines.push('No vendor candidates found.');
  for (const c of result.candidates) {
    lines.push(
      '',
      `${oneLine(c.displayName, 80)} (${oneLine(c.slug, 40)})${c.evidence.every(e => e.weak) ? ' - weak hints only' : ''}`
    );
    for (const e of c.evidence)
      lines.push(
        `  - ${e.kind}: ${oneLine(e.value, 120)}${e.weak ? ' (weak hint)' : ''}`
      );
  }
  if (result.candidates.length > 0)
    lines.push(
      '',
      'Add the vendors you use on the Vendors screen (/dashboard/vendors).'
    );
  return `${lines.join('\n')}\n`;
}

export function parseArgs(argv) {
  const options = { dir: '.', format: 'text', help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--dir' && argv[i + 1] !== undefined)
      options.dir = argv[++i];
    else if (
      arg === '--format' &&
      (argv[i + 1] === 'text' || argv[i + 1] === 'json')
    )
      options.format = argv[++i];
    else return { error: `Unknown or incomplete option: ${arg}` };
  }
  return { options };
}

const USAGE = 'Usage: ceviora-vendors [--dir <path>] [--format text|json]\n';

export async function main(
  argv = process.argv.slice(2),
  io = { out: s => process.stdout.write(s), err: s => process.stderr.write(s) }
) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    io.err(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  if (parsed.options.help) {
    io.out(USAGE);
    return 0;
  }
  let isDir = false;
  try {
    isDir = statSync(parsed.options.dir).isDirectory();
  } catch {
    // Missing or unreadable: reported below
  }
  if (!isDir) {
    io.err(
      `--dir is not a directory: ${oneLine(parsed.options.dir, 200)}\n${USAGE}`
    );
    return 2;
  }
  const result = {
    version: HINTS_VERSION,
    candidates: inferVendors(collectSignals(parsed.options.dir)),
  };
  io.out(
    parsed.options.format === 'json'
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatText(result)
  );
  return 0;
}
