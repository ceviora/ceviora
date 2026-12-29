// Text builders for uv.lock and poetry.lock in the shapes the tools write (checked against a real uv.lock; a real
// poetry.lock was not at hand, its shape follows the Poetry documentation). Tests vary one field at a time.

export const PYPI_INDEX = 'https://pypi.org/simple';
export const PYTHONHOSTED = 'https://files.pythonhosted.org';

const q = (value: string) => JSON.stringify(value);

export interface UvPackage {
  name: string;
  version?: string;
  /** The inline table after `source = `, e.g. `{ registry = "https://pypi.org/simple" }` */
  source?: string;
  dependencies?: string[]; // inline tables: `{ name = "x" }`
  optional?: Record<string, string[]>;
  dev?: Record<string, string[]>;
  /** Override the files of a registry package: sdist URL and wheel URLs (default: the files pythonhosted serves) */
  sdistUrl?: string | null;
  wheelUrls?: string[];
  extra?: string;
}

/** `{ name = "x" }` / `{ name = "x", version = "1.0" }` */
export const dep = (name: string, version?: string) =>
  version === undefined
    ? `{ name = ${q(name)} }`
    : `{ name = ${q(name)}, version = ${q(version)} }`;

const underscore = (name: string) => name.replace(/-/g, '_');

export function uvPackage(p: UvPackage): string {
  const version = p.version;
  const lines = ['[[package]]', `name = ${q(p.name)}`];
  if (version !== undefined) lines.push(`version = ${q(version)}`);
  lines.push(`source = ${p.source ?? `{ registry = ${q(PYPI_INDEX)} }`}`);
  const list = (key: string, items: string[]) => [
    `${key} = [`,
    ...items.map(item => `    ${item},`),
    ']',
  ];
  if (p.dependencies) lines.push(...list('dependencies', p.dependencies));
  const registry = (p.source ?? '').includes('registry') || !p.source;
  if (registry && version !== undefined) {
    const sdist =
      p.sdistUrl === undefined
        ? `${PYTHONHOSTED}/packages/aa/bb/cc/${underscore(p.name)}-${version}.tar.gz`
        : p.sdistUrl;
    if (sdist !== null)
      lines.push(
        `sdist = { url = ${q(sdist)}, hash = "sha256:${'d'.repeat(64)}", size = 10, upload-time = "2026-07-28T13:50:58.129Z" }`
      );
    const wheels = p.wheelUrls ?? [
      `${PYTHONHOSTED}/packages/aa/bb/cc/${underscore(p.name)}-${version}-py3-none-any.whl`,
    ];
    lines.push(
      'wheels = [',
      ...wheels.map(
        url =>
          `    { url = ${q(url)}, hash = "sha256:${'e'.repeat(64)}", size = 5, upload-time = "2026-07-28T13:50:57.239Z" },`
      ),
      ']'
    );
  }
  for (const [table, groups] of [
    ['optional-dependencies', p.optional],
    ['dev-dependencies', p.dev],
  ] as const) {
    if (!groups) continue;
    lines.push('', `[package.${table}]`);
    for (const [group, items] of Object.entries(groups))
      lines.push(...list(group, items));
  }
  if (p.extra) lines.push(p.extra);
  return `${lines.join('\n')}\n`;
}

/** A registry package of PyPI with its files */
export const reg = (
  name: string,
  version: string,
  dependencies?: string[],
  more: Partial<UvPackage> = {}
): UvPackage => ({ name, version, dependencies, ...more });

/** The project itself (`virtual = "."`) */
export const root = (more: Partial<UvPackage> = {}): UvPackage => ({
  name: 'app',
  version: '0.1.0',
  source: '{ virtual = "." }',
  ...more,
});

export function uvLock(
  packages: UvPackage[],
  options: { head?: string; manifest?: string } = {}
): string {
  const head =
    options.head ?? 'version = 1\nrevision = 5\nrequires-python = ">=3.12"\n';
  return `${head}${options.manifest ? `\n${options.manifest}\n` : ''}\n${packages.map(uvPackage).join('\n')}`;
}

export interface PoetryPackage {
  name: string;
  version?: string;
  groups?: string[];
  category?: string;
  /** Lines of the `[package.source]` table, without the header; undefined: no table (PyPI) */
  source?: string[];
  dependencies?: string;
}

export function poetryLock(
  packages: PoetryPackage[],
  lockVersion: string | null = '2.1'
): string {
  const parts = packages.map(p => {
    const lines = ['[[package]]', `name = ${q(p.name)}`];
    if (p.version !== undefined) lines.push(`version = ${q(p.version)}`);
    lines.push(
      'description = "A description with \\"quotes\\", é and #hash."',
      'optional = false',
      'python-versions = ">=3.8"'
    );
    if (p.category !== undefined) lines.push(`category = ${q(p.category)}`);
    if (p.groups !== undefined)
      lines.push(`groups = [${p.groups.map(q).join(', ')}]`);
    lines.push(
      'files = [',
      `    {file = ${q(`${underscore(p.name)}-${p.version ?? '0'}-py3-none-any.whl`)}, hash = "sha256:${'f'.repeat(64)}"},`,
      ']'
    );
    if (p.dependencies)
      lines.push('', '[package.dependencies]', p.dependencies);
    if (p.source) lines.push('', '[package.source]', ...p.source);
    return `${lines.join('\n')}\n`;
  });
  const metadata =
    lockVersion === null
      ? '[metadata]\npython-versions = "^3.9"\n'
      : `[metadata]\nlock-version = ${q(lockVersion)}\npython-versions = "^3.9"\ncontent-hash = "${'0'.repeat(64)}"\n`;
  const files =
    lockVersion === '1.1'
      ? `\n[metadata.files]\n${packages
          .map(
            p =>
              `${q(p.name)} = [\n    {file = "x.whl", hash = "sha256:${'f'.repeat(64)}"},\n]`
          )
          .join('\n')}\n`
      : '';
  return `# This file is automatically @generated by Poetry and should not be changed by hand.\n\n${parts.join('\n')}\n${metadata}${files}`;
}
