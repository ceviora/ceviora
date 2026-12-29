import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Screens draw on two themes (paper and ink; app/globals.css switches the semantic tokens with
// prefers-color-scheme). A numbered step or a raw palette color is right in only one of them: text-danger-400 is
// 4.7:1 on the dark canvas but 2.6:1 on paper. Screens use the tokens that change with the theme (text-danger,
// bg-danger-subtle, text-link, bg-primary, canvas / panel / raised / line / fg / fg-muted, ...).
const UTILITY =
  '(?:bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|from|to|via|fill|stroke|divide|outline|placeholder|shadow|decoration|accent|caret)';
const PALETTE =
  'indigo|purple|violet|blue|cyan|sky|teal|gray|neutral|slate|zinc|stone|red|rose|pink|fuchsia|green|lime|emerald|amber|yellow|orange';
const NUMBERED_OR_RAW = new RegExp(
  `(?<![\\w-])${UTILITY}-(?:(?:primary|brand|success|warning|danger|surface|accent)-\\d{2,3}|(?:${PALETTE})-\\d{2,3}|white|black|\\[#[0-9a-fA-F]{3,8}\\])(?![\\w-])`
);

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (
      entry === 'node_modules' ||
      entry.startsWith('.') ||
      entry === '__tests__'
    )
      continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (entry.endsWith('.tsx') || entry.endsWith('.ts')) out.push(path);
  }
  return out;
}

describe('colors on screens', () => {
  it('uses the semantic tokens, not numbered steps or raw palette colors', () => {
    const offending = sources('app').flatMap(file =>
      readFileSync(file, 'utf8')
        .split('\n')
        .map((line, i) => ({
          file,
          n: i + 1,
          hit: NUMBERED_OR_RAW.exec(line),
        }))
        .filter(x => x.hit)
        .map(x => `${x.file}:${x.n} ${x.hit![0]}`)
    );

    expect(offending).toEqual([]);
  });
});

// The class names above only stay readable while the token values do. These read the two themes from globals.css
// and check WCAG 2.2 AA: 4.5:1 for text (1.4.3), 3:1 for input borders and the focus ring (1.4.11).
const css = readFileSync('app/globals.css', 'utf8');
const block = (start: RegExp) => {
  const from = css.search(start);
  return css.slice(from, css.indexOf('\n}', from));
};
const tokensOf = (text: string) =>
  Object.fromEntries(
    [...text.matchAll(/--color-([\w-]+):\s*([^;]+);/g)].map(m => [
      m[1],
      m[2].trim(),
    ])
  );
const light = tokensOf(block(/@theme \{/));
const dark = {
  ...light,
  ...tokensOf(block(/@media \(prefers-color-scheme: dark\)/)),
};

function luminance(tokens: Record<string, string>, name: string): number {
  let value = tokens[name];
  for (let i = 0; value?.startsWith('var('); i++) {
    if (i > 5) throw new Error(`${name} does not resolve`);
    value = tokens[value.slice('var(--color-'.length, -1)];
  }
  const m = /^oklch\(([\d.]+)%\s+([\d.]+)\s+([\d.]+)\)$/.exec(value ?? '');
  if (!m) throw new Error(`${name} is not an opaque oklch() color: ${value}`);
  const [L, C, H] = [
    Number(m[1]) / 100,
    Number(m[2]),
    (Number(m[3]) * Math.PI) / 180,
  ];
  const a = C * Math.cos(H);
  const b = C * Math.sin(H);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb = [
    4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s,
  ].map(v => Math.min(1, Math.max(0, v))); // linear sRGB, clipped to the gamut the screen can show
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}
const contrast = (tokens: Record<string, string>, fg: string, bg: string) => {
  const [x, y] = [luminance(tokens, fg), luminance(tokens, bg)].sort(
    (p, q) => q - p
  );
  return (x + 0.05) / (y + 0.05);
};

const SURFACES = ['canvas', 'panel', 'raised'];
const TEXT = [
  'fg',
  'fg-muted',
  'link',
  'success',
  'warning',
  'danger',
  'sev-critical',
  'sev-high',
  'sev-medium',
  'sev-low',
  'sev-info',
];
const PAIRS: [string, string, number][] = [
  ...TEXT.flatMap(fg =>
    SURFACES.map(bg => [fg, bg, 4.5] as [string, string, number])
  ),
  ['success', 'success-subtle', 4.5],
  ['warning', 'warning-subtle', 4.5],
  ['danger', 'danger-subtle', 4.5],
  ['on-primary', 'primary', 4.5],
  ['on-primary', 'primary-hover', 4.5],
  ['danger-on', 'danger-solid', 4.5],
  ...['line-strong', 'focus'].flatMap(fg =>
    SURFACES.map(bg => [fg, bg, 3] as [string, string, number])
  ),
];

describe.each([
  ['light', light],
  ['dark', dark],
])('token contrast in the %s theme', (_theme, tokens) => {
  it.each(PAIRS)('%s on %s is at least %s:1', (fg, bg, min) => {
    expect(contrast(tokens, fg, bg)).toBeGreaterThanOrEqual(min);
  });
});
