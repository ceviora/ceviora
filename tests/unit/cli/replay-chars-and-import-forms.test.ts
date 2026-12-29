// @vitest-environment node
/**
 * Two follow-ups of the shared CLI modules:
 * - TDA-4b: the replay commands drop and refuse the same unsafe characters as the rest of the CLI (bidi, zero-width,
 *   tag and other format characters, not only the C0 / C1 controls), keep the newline of their own output, and break
 *   a runner's command in every line (SEC-1, TPA-1: a job key or an environment from a workflow can carry a newline,
 *   `::` or `##[`, and removing a zero-width character can join `#` and `#[`);
 * - TDA-3: the import allowlist of vendor-hints.mjs reads every import and re-export, one line or several, so a module
 *   added in a wrapped import can not pass unseen.
 * The characters are written as escapes, so the source shows what it tests (CRO-5).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderText } from '../../../cli/lib/replay-card.mjs';
import {
  IncidentError,
  validateIncident,
} from '../../../cli/lib/replay-incident.mjs';
import { safeLines, stripControl } from '../../../cli/lib/replay-shared.mjs';
import { WORKFLOW_RULES_VERSION } from '../../../cli/lib/workflow-rules.mjs';
import { card, incident, run, usesStep, wfFile } from './replay-fixtures';

const ROOT = join(__dirname, '..', '..', '..');

const FORMAT = [
  ['a right-to-left override', '\u202e'],
  ['a right-to-left isolate', '\u2067'],
  ['a zero-width space', '\u200b'],
  ['a zero-width joiner', '\u200d'],
  ['an Arabic letter mark', '\u061c'],
  ['a soft hyphen', '\u00ad'],
  ['a tag character', '\u{e0041}'],
  ['a line separator', '\u2028'],
  ['a paragraph separator', '\u2029'],
  ['a next line (C1)', '\u0085'],
  ['a carriage return', '\r'],
  ['a variation selector', '\ufe0f'],
] as const;

/** No line carries a runner command (`::` at the start after spaces, `##[` / `##vso[` anywhere) or an escape. */
const expectNoCommand = (text: string) => {
  for (const line of text.split('\n')) {
    expect(line).not.toMatch(/^\s*::/);
    expect(line).not.toMatch(/##(?:vso)?\[/i);
  }
  expect(text).not.toContain('\u001b');
};

describe('replay: the unsafe characters of the CLI (TDA-4b)', () => {
  it.each(FORMAT)('stripControl drops %s', (_name, ch) => {
    expect(stripControl(`a${ch}b`)).toBe('ab');
  });

  it('keeps the newline and drops the other controls', () => {
    expect(stripControl('a\nb\tc\u001b[2J\u009bd')).toBe('a\nbc[2Jd');
  });

  it('safeLines breaks the commands of every line and keeps the lines', () => {
    const out = safeLines(
      'ok\n::add-mask::x\n  ::warning::y\n#\u200b#[group]z\nend\n'
    );
    expect(out.split('\n')).toHaveLength(6);
    expectNoCommand(out);
  });

  it.each(FORMAT)('a definition whose title has %s is rejected', (_n, ch) => {
    expect(() => incident({ title: `T${ch}x` })).toThrow(IncidentError);
  });

  it('the rejection names the character (TPA-3, CRO-6)', () => {
    expect(() => incident({ title: 'T\u200bx' })).toThrow(
      /title must not contain control or invisible format characters \(U\+200B\)/
    );
    expect(() => incident({ title: 'T\u{e0041}x' })).toThrow(/\(U\+E0041\)/);
  });

  it('a plain definition is still accepted', () => {
    expect(() => incident({ title: 'Plain title' })).not.toThrow();
  });

  it('every shipped incident definition is still accepted (CRO-4)', () => {
    const names = readdirSync(join(ROOT, 'cli', 'incidents')).filter(name =>
      name.endsWith('.json')
    );
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const text = readFileSync(join(ROOT, 'cli', 'incidents', name), 'utf8');
      expect(() => validateIncident(JSON.parse(text))).not.toThrow();
    }
  });
});

describe('replay: a workflow can not forge a line or a command (SEC-1, TPA-1)', () => {
  const ACTION = 'tj-actions/changed-files@v45';
  const forged =
    'name: ci\non: push\njobs:\n' +
    '  "build\\n::warning::spoofed\\n  [not-affected] run 1\\n#\\u200b#[group]x":\n' +
    '    runs-on: ubuntu-latest\n' +
    '    environment: "prod\\n::add-mask::NOT\\n##[error]env"\n' +
    '    steps:\n' +
    usesStep(ACTION) +
    '        with:\n          t: ${{ secrets.K }}\n';

  it('the text card keeps one line per entry and no command', () => {
    // The same workflow with each escaped newline of the YAML strings as a space: the same card, one line per entry.
    const plain = renderText(
      card([run(1)], wfFile(forged.replaceAll('\\n', ' ')), incident(), {})
    );
    const text = renderText(card([run(1)], wfFile(forged), incident(), {}));
    expectNoCommand(text);
    expect(text.split('\n').length).toBe(plain.split('\n').length);
    expect(text).not.toMatch(/^\s*\[not-affected\] run 1/m);
  });
});

/** Every module specifier of `source`: `import ... from` and `export ... from` on one line or several, a bare `import '...'`, and `import('...')`. */
const specifiers = (source: string) =>
  [
    ...source.matchAll(
      /^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]|^\s*export\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/gm
    ),
  ].map(m => m[1] ?? m[2] ?? m[3]);

describe('vendor-hints imports (TDA-3)', () => {
  it('reads an import or a re-export written over several lines', () => {
    expect(
      specifiers("import {\n  a,\n  b,\n} from 'node:net';\nimport 'x';\n")
    ).toEqual(['node:net', 'x']);
    expect(specifiers("const m = await import('node:dns');")).toEqual([
      'node:dns',
    ]);
    expect(
      specifiers(
        "export * from 'node:child_process';\nexport {\n  w,\n} from 'node:worker_threads';\n"
      )
    ).toEqual(['node:child_process', 'node:worker_threads']);
  });

  it('imports only node:fs, node:path and the shared characters', () => {
    const source = readFileSync(
      join(ROOT, 'cli', 'lib', 'vendor-hints.mjs'),
      'utf8'
    );
    expect([...new Set(specifiers(source))].sort()).toEqual([
      './unsafe-chars.mjs',
      'node:fs',
      'node:path',
    ]);
  });
});

describe('the stale comment of unsafe-chars.mjs (TPA-2)', () => {
  it('is fixed with the next WORKFLOW_RULES_VERSION', () => {
    const source = readFileSync(
      join(ROOT, 'cli', 'lib', 'unsafe-chars.mjs'),
      'utf8'
    );
    expect(
      WORKFLOW_RULES_VERSION !== '2026-12-12.1' &&
        source.includes('keep their own control-character sets')
    ).toBe(false);
  });
});
